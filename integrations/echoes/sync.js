/**
 * Echoes Notes Nostr Sync & Hub-and-Spoke E2EE Sharing Service.
 *
 * Implements exact upstream `echoes` protocol:
 * - Self-encrypted note: kind: 30078, `d: <note.id>` (raw UUID, no prefix),
 *   NIP-44 v2 self-encrypted Note JSON, `created_at = note.updatedAt`.
 * - Opt-in sync rule: background sync NEVER uploads a note with `nostrEventId == null && sharedWith.length === 0`.
 * - Timestamp validation: rejects remote events with `created_at > now + 10m`
 *   or `|parsed.updatedAt - event.created_at| > 2s`.
 * - Hub-and-spoke sharing:
 *   - Owner -> Recipient: kind: 30078, `d: sha256("echoes-share:v1:<recipient>:<noteId>")`, `p: recipient`, `toShareJson()`.
 *   - Recipient -> Owner edit proposal: kind: 30078, `d: sha256("echoes-share-edit:v1:<owner>:<noteId>")`, `p: owner`, `toShareJson()`.
 *   - Recipient -> Owner leave control: `{"_echoesControl":"leave","id":noteId}` under editDTag.
 *   - Owner revocation: kind: 5 `['a', '30078:<owner>:<shareDTag>']`.
 * - Active draft protection: never clobbers an actively edited note; calls `onConflict(local, remote)`.
 */

import {
  getDTag,
  groupCandidatesByCoordinate,
  looksLikeNip44Payload,
  newestAuthenticEvents,
} from '../../packages/echoes_nostr/event.js';
import { PullIndex } from '../../packages/echoes_storage/pull_index.js';
import {
  NOTE_EVENT_KIND,
  NOTE_DELETION_KIND,
  CONTROL_TYPE_KEY,
  CONTROL_LEAVE,
  MAX_NOTE_EVENT_CONTENT_CHARS,
  TIMESTAMP_MATCH_TOLERANCE_MS,
  MAX_FUTURE_SKEW_SEC,
  attachmentWithoutLocalPath,
  computeShareDTag,
  computeShareEditDTag,
  noteFromJson,
  noteToShareJson,
} from './model.js';

const PULL_INDEX_KEY = 'notes_pull_index';
const MAX_OWN_NOTES = 5000;
// Anyone can address events to the user, so inbound shares stay tightly bounded
const MAX_INBOUND_SHARES = 500;
const MAX_NOTES_AGGREGATE_CHARS = 48 * 1024 * 1024;
const FOREIGN_DTAG_PREFIXES = ['epochs:', 'astraea-invite:', 'checkmarks:'];
const SHARE_DTAG_RE = /^[0-9a-f]{64}$/;

/**
 * `localPath` names a blob on the device that wrote the note. Trusting a received one would
 * let a collaborator make this device upload, and share with them, any attachment it holds.
 */
function noteFromRemoteJson(raw) {
  const note = noteFromJson(raw);
  return { ...note, attachments: note.attachments.map(attachmentWithoutLocalPath) };
}

export class NotesSyncService {
  constructor({ storage, relayPool, signerManager, attachmentService, logger, isNoteBeingEdited = () => false, onConflict = null }) {
    this.storage = storage;
    this.relayPool = relayPool;
    this.signerManager = signerManager;
    this.attachmentService = attachmentService;
    this.logger = logger;
    this.isNoteBeingEdited = isNoteBeingEdited;
    this.onConflict = onConflict;
  }

  async publishNote(note, relays, { uploadProvider = null, explicitSync = false } = {}) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) throw new Error('No signer connected');

    // Recipient editing a shared-with-me note publishes an edit proposal to owner
    if (note.ownerPubkey && note.ownerPubkey !== pubkey) {
      return this._publishRecipientEditProposal(note, relays, pubkey);
    }

    // Opt-in sync invariant: never silently upload local-only notes unless explicitly synced or shared
    if (!explicitSync && !note.nostrEventId && (!note.sharedWith || note.sharedWith.length === 0)) {
      return { done: true, skippedLocalOnly: true };
    }

    // Upload any local-only attachments first (encrypted AES-256-GCM)
    let prepared = note;
    if (this.attachmentService && (note.attachments || []).some((a) => !a.url && a.localPath)) {
      const uploaded = [];
      for (const att of note.attachments) {
        if (!att.url && att.localPath) {
          uploaded.push(await this.attachmentService.encryptAndUpload(att, uploadProvider || undefined));
        } else {
          uploaded.push(att);
        }
      }
      prepared = { ...note, attachments: uploaded };
      await this.storage.putRecord(prepared.id, prepared);
    }

    const updatedSec = Math.floor(Date.parse(prepared.updatedAt) / 1000);
    const syncedPayload = { ...prepared, synced: true };
    const ct = await this.signerManager.nip44Encrypt(pubkey, JSON.stringify(syncedPayload));
    const signed = await this.signerManager.signEvent({
      kind: NOTE_EVENT_KIND,
      created_at: updatedSec,
      tags: [['d', prepared.id]],
      content: ct,
    });
    const pubRes = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
    if (!pubRes.ok) {
      return { done: false, error: 'No relay accepted note event' };
    }

    // Publish per-recipient copies for sharedWith
    const shareFailures = [];
    for (const recipientHex of prepared.sharedWith || []) {
      try {
        const shareDTag = await computeShareDTag(recipientHex, prepared.id);
        const shareCt = await this.signerManager.nip44Encrypt(recipientHex, JSON.stringify(noteToShareJson(prepared)));
        const shareSigned = await this.signerManager.signEvent({
          kind: NOTE_EVENT_KIND,
          created_at: updatedSec,
          tags: [['d', shareDTag], ['p', recipientHex]],
          content: shareCt,
        });
        const sRes = await this.relayPool.publishEvent(relays, shareSigned, { mode: 'any' });
        if (!sRes.ok) shareFailures.push(recipientHex);
      } catch {
        shareFailures.push(recipientHex);
      }
    }

    const cur = await this.storage.getRecord(prepared.id);
    if (cur && cur.updatedAt === prepared.updatedAt) {
      await this.storage.putRecord(prepared.id, {
        ...cur,
        attachments: prepared.attachments,
        synced: true,
        nostrEventId: signed.id,
      });
    }

    return {
      done: true,
      eventId: signed.id,
      accepted: pubRes.accepted.length,
      total: pubRes.total,
      shareFailures,
    };
  }

  async _publishRecipientEditProposal(note, relays, myPubkey) {
    const ownerHex = note.ownerPubkey;
    const editDTag = await computeShareEditDTag(ownerHex, note.id);
    const updatedSec = Math.floor(Date.parse(note.updatedAt) / 1000);
    const ct = await this.signerManager.nip44Encrypt(ownerHex, JSON.stringify(noteToShareJson(note)));
    const signed = await this.signerManager.signEvent({
      kind: NOTE_EVENT_KIND,
      created_at: updatedSec,
      tags: [['d', editDTag], ['p', ownerHex]],
      content: ct,
    });
    const res = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
    if (!res.ok) return { done: false, error: 'Failed to send edit proposal to owner' };
    const cur = await this.storage.getRecord(note.id);
    if (cur && cur.updatedAt === note.updatedAt) {
      await this.storage.putRecord(note.id, { ...cur, synced: true, nostrEventId: signed.id });
    }
    return { done: true, eventId: signed.id };
  }

  async deleteRemoteNote(note, relays) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) throw new Error('No signer connected');

    // Track local deletion tombstone to prevent stale relay resurrection in browser
    const deletedIds = new Set((await this.storage.getKv('deleted_note_ids', [])) || []);
    deletedIds.add(note.id);
    await this.storage.setKv('deleted_note_ids', [...deletedIds]);

    // If recipient is leaving a shared note, send leave control + record abandoned_shares
    if (note.ownerPubkey && note.ownerPubkey !== pubkey) {
      const abandoned = new Set((await this.storage.getKv('abandoned_shares', [])) || []);
      abandoned.add(note.id);
      await this.storage.setKv('abandoned_shares', [...abandoned]);
      const editDTag = await computeShareEditDTag(note.ownerPubkey, note.id);
      const ct = await this.signerManager.nip44Encrypt(
        note.ownerPubkey,
        JSON.stringify({ [CONTROL_TYPE_KEY]: CONTROL_LEAVE, id: note.id })
      );
      const signed = await this.signerManager.signEvent({
        kind: NOTE_EVENT_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['d', editDTag], ['p', note.ownerPubkey]],
        content: ct,
      });
      const res = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
      return res.ok ? { done: true } : { done: false, error: 'No relay accepted leaving the shared note' };
    }

    // Revoke all shared copies + send NIP-09 for own note
    let accepted = true;
    for (const recipientHex of note.sharedWith || []) {
      if (!(await this.revokeShare(note.id, recipientHex, relays)).done) accepted = false;
    }

    if (note.nostrEventId) {
      const signed = await this.signerManager.signEvent({
        kind: NOTE_DELETION_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['e', note.nostrEventId],
          ['a', `${NOTE_EVENT_KIND}:${pubkey}:${note.id}`],
        ],
        content: '',
      });
      if (!(await this.relayPool.publishEvent(relays, signed, { mode: 'any' })).ok) accepted = false;
    }
    return accepted ? { done: true } : { done: false, error: 'No relay accepted the note deletion' };
  }

  async revokeShare(noteId, recipientHex, relays) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) throw new Error('No signer connected');
    const shareDTag = await computeShareDTag(recipientHex, noteId);
    const signed = await this.signerManager.signEvent({
      kind: NOTE_DELETION_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['a', `${NOTE_EVENT_KIND}:${pubkey}:${shareDTag}`]],
      content: '',
    });
    const res = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
    return res.ok ? { done: true } : { done: false, error: 'No relay accepted the share revocation' };
  }

  /** `onProgress()` is called after every merged note. */
  async pullRemote(relays, { onProgress = null } = {}) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) return { mergedCount: 0 };

    const deletedIds = new Set((await this.storage.getKv('deleted_note_ids', [])) || []);
    const abandonedShares = new Set((await this.storage.getKv('abandoned_shares', [])) || []);

    const [ownRes, shareRes] = await Promise.all([
      this.relayPool.fetchAllEvents(
        relays,
        { kinds: [NOTE_EVENT_KIND], authors: [pubkey] },
        {
          timeoutMs: 12_000,
          // Several relays may each hold a different version of the same note
          maxEvents: MAX_OWN_NOTES * 2,
          maxAggregateChars: MAX_NOTES_AGGREGATE_CHARS,
          keep: (ev) => {
            const d = getDTag(ev);
            return d != null && !FOREIGN_DTAG_PREFIXES.some((prefix) => d.startsWith(prefix));
          },
        }
      ),
      this.relayPool.fetchAllEvents(
        relays,
        { kinds: [NOTE_EVENT_KIND], '#p': [pubkey] },
        {
          timeoutMs: 12_000,
          maxEvents: MAX_INBOUND_SHARES * 4,
          maxRawEventsPerRelay: 5000,
          keep: (ev) =>
            ev.pubkey !== pubkey &&
            SHARE_DTAG_RE.test(getDTag(ev) || '') &&
            ev.tags.some((t) => t[0] === 'p' && t[1] === pubkey),
        }
      ),
    ]);
    const truncated = ownRes.truncated || shareRes.truncated;
    const incompleteRelays = [...new Set([...ownRes.incompleteRelays, ...shareRes.incompleteRelays])];
    if (truncated || incompleteRelays.length > 0) {
      this.logger?.warn('notes-sync', 'Partial remote history', { truncated, incompleteRelays: incompleteRelays.length });
    }

    const pullIndex = await PullIndex.load(this.storage, PULL_INDEX_KEY);
    let mergedCount = 0;

    // 1. Own self-encrypted notes (`d` tag is NOT epochs: and NOT astraea-invite: and NOT a 64-hex share hash)
    const ownEvents = Object.values(ownRes.eventsByRelay).map((events) =>
      events.filter(
        (ev) =>
          !ev.tags.some((t) => t[0] === 'p') && // Skip outbound share copies authored by self
          !deletedIds.has(getDTag(ev)) &&
          looksLikeNip44Payload(ev.content)
      )
    );
    const ownNotes = newestAuthenticEvents(
      groupCandidatesByCoordinate(ownEvents, { maxCoordinates: MAX_OWN_NOTES * 2 }),
      {
        expectedPubkey: pubkey,
        expectedKind: NOTE_EVENT_KIND,
        maxContentChars: MAX_NOTE_EVENT_CONTENT_CHARS,
        maxFutureSkewSec: MAX_FUTURE_SKEW_SEC,
      },
      { findKnown: (ev) => pullIndex.findUnchanged(`own:${getDTag(ev)}`, ev.id) }
    );

    for await (const { ev, known } of ownNotes) {
      if (known) continue;
      const d = getDTag(ev);
      try {
        const plain = await this.signerManager.nip44Decrypt(pubkey, ev.content);
        const incoming = noteFromRemoteJson(JSON.parse(plain));
        if (incoming.id !== d) continue;

        const diffMs = Math.abs(Date.parse(incoming.updatedAt) - ev.created_at * 1000);
        if (diffMs > TIMESTAMP_MATCH_TOLERANCE_MS) continue;

        incoming.synced = true;
        incoming.nostrEventId = ev.id;

        const existing = await this.storage.getRecord(incoming.id);
        if (!existing || Date.parse(incoming.updatedAt) > Date.parse(existing.updatedAt)) {
          if (existing && this.isNoteBeingEdited(incoming.id)) {
            this.onConflict?.(existing, incoming);
            continue;
          }
          await this.storage.putRecord(incoming.id, incoming);
          mergedCount++;
          onProgress?.({ mergedCount });
        }
        await pullIndex.remember(`own:${d}`, ev.id, incoming);
      } catch {
        // Ignore non-Echoes kind-30078 events or undecryptable entries
      }
    }

    // 2. Incoming shared notes & recipient edit proposals/leave controls (`#p: [pubkey]`)
    const shareKeyOf = (ev) => `share:${ev.pubkey}:${getDTag(ev)}`;
    const shares = newestAuthenticEvents(
      groupCandidatesByCoordinate(Object.values(shareRes.eventsByRelay), { maxCoordinates: MAX_INBOUND_SHARES }),
      {
        expectedKind: NOTE_EVENT_KIND,
        maxContentChars: MAX_NOTE_EVENT_CONTENT_CHARS,
        maxFutureSkewSec: MAX_FUTURE_SKEW_SEC,
      },
      { findKnown: (ev) => pullIndex.findUnchanged(shareKeyOf(ev), ev.id) }
    );

    for await (const { ev, known } of shares) {
      if (known) continue;
      const shareKey = shareKeyOf(ev);
      const d = getDTag(ev) || '';
      try {
        const plain = await this.signerManager.nip44Decrypt(ev.pubkey, ev.content);
        const obj = JSON.parse(plain);

        // Check leave control message from a recipient
        if (obj && obj[CONTROL_TYPE_KEY] === CONTROL_LEAVE && typeof obj.id === 'string') {
          const expectedEditD = await computeShareEditDTag(pubkey, obj.id);
          if (d !== expectedEditD) continue;
          const owned = await this.storage.getRecord(obj.id);
          if (owned && !owned.ownerPubkey && (owned.sharedWith || []).includes(ev.pubkey)) {
            await this.storage.putRecord(owned.id, {
              ...owned,
              sharedWith: owned.sharedWith.filter((p) => p !== ev.pubkey),
              synced: false,
            });
            mergedCount++;
            onProgress?.({ mergedCount });
          }
          continue;
        }

        const incoming = noteFromRemoteJson(obj);
        const diffMs = Math.abs(Date.parse(incoming.updatedAt) - ev.created_at * 1000);
        if (diffMs > TIMESTAMP_MATCH_TOLERANCE_MS) continue;

        const expectedShareD = await computeShareDTag(pubkey, incoming.id);
        const expectedEditD = await computeShareEditDTag(pubkey, incoming.id);

        if (d === expectedShareD) {
          // Owner -> Me (shared-with-me note)
          if (abandonedShares.has(incoming.id)) continue;
          const existing = await this.storage.getRecord(incoming.id);
          // Only its owner may update a shared note: other recipients know its id too
          if (existing && existing.ownerPubkey !== ev.pubkey) continue;
          if (!existing || Date.parse(incoming.updatedAt) > Date.parse(existing.updatedAt)) {
            const stored = { ...incoming, ownerPubkey: ev.pubkey, synced: true, nostrEventId: ev.id };
            if (existing && this.isNoteBeingEdited(incoming.id)) {
              this.onConflict?.(existing, stored);
              continue;
            }
            await this.storage.putRecord(stored.id, stored);
            mergedCount++;
            onProgress?.({ mergedCount });
          }
          await pullIndex.remember(shareKey, ev.id, incoming);
        } else if (d === expectedEditD) {
          // Recipient -> Me (edit proposal on a note I own)
          const owned = await this.storage.getRecord(incoming.id);
          if (!owned || owned.ownerPubkey || !(owned.sharedWith || []).includes(ev.pubkey)) continue;
          if (Date.parse(incoming.updatedAt) > Date.parse(owned.updatedAt)) {
            const merged = {
              ...owned,
              title: incoming.title,
              body: incoming.body,
              items: incoming.items,
              isChecklist: incoming.isChecklist,
              attachments: incoming.attachments,
              color: incoming.color,
              updatedAt: incoming.updatedAt,
              synced: false, // Republish canonical copy to self + all recipients next cycle
            };
            if (this.isNoteBeingEdited(owned.id)) {
              this.onConflict?.(owned, merged);
              continue;
            }
            await this.storage.putRecord(merged.id, merged);
            mergedCount++;
            onProgress?.({ mergedCount });
          }
          await pullIndex.remember(shareKey, ev.id, incoming);
        }
      } catch {
        // Skip undecryptable or foreign #p events
      }
    }
    await pullIndex.save();

    return { mergedCount, truncated, incompleteRelays };
  }
}
