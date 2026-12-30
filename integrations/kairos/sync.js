/**
 * Echoes Tasks (Kairos) Nostr Sync + Astraea Calendar Mirror Service.
 *
 * Implements exact upstream Kairos protocol:
 * - Native task events: kind: 30789, d: `checkmarks:<task.id>`, NIP-44 self-encrypted `toSyncJson()`, strict every-relay ACK.
 * - Deletion: kind: 30789 tombstone (`deleted: true`, bumped `updatedAt`) + NIP-09 kind: 5 `["e", prevNostrEventId]`.
 * - Pin to localOnly (retract): NIP-09 kind: 5 `["e", prevNostrEventId]`, clears `nostrEventId` upon ACK, retries offline.
 * - Kairos -> Astraea mirror: kind: 30078, d: `epochs:<task.id>`, NIP-44 self-encrypted Astraea Event JSON,
 *   plus tombstone + NIP-09 retraction whenever mirroring ends or the task is deleted/un-dated/pinned localOnly.
 */

import {
  getDTag,
  groupCandidatesByCoordinate,
  newestAuthenticEvents,
} from '../../packages/echoes_nostr/event.js';
import { PullIndex } from '../../packages/echoes_storage/pull_index.js';
import {
  TASK_EVENT_KIND,
  TASK_DELETION_KIND,
  TASK_DTAG_PREFIX,
  ASTRAEA_MIRROR_KIND,
  taskDTag,
  mirrorCalendarDTag,
  taskFromJson,
  taskToSyncJson,
  shouldMirrorToCalendar,
  buildAstraeaMirrorEventJson,
} from './model.js';

const PULL_INDEX_KEY = 'tasks_pull_index';
const MAX_TASKS = 5000;

export class TasksSyncService {
  constructor({ storage, relayPool, signerManager, logger }) {
    this.storage = storage;
    this.relayPool = relayPool;
    this.signerManager = signerManager;
    this.logger = logger;
  }

  async processTaskOperation(task, relays) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) throw new Error('No signer connected');
    if (task.syncOwnerPubkey && task.syncOwnerPubkey !== pubkey) {
      return { done: true, skippedForeign: true };
    }

    const publications = []; // For the relays that did not accept, see SyncEngine

    // Case 1: Pinned localOnly — retract prior Nostr task event + calendar mirror if present
    if (task.localOnly) {
      if (task.nostrEventId) {
        const delSigned = await this.signerManager.signEvent({
          kind: TASK_DELETION_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['e', task.nostrEventId]],
          content: '',
        });
        const res = await this.relayPool.publishEvent(relays, delSigned, { mode: 'any' });
        if (!res.ok) return { done: false, error: 'Failed to retract local-only task from relays' };
        publications.push(res);
      }
      if (task.calendarNostrEventId || task.calendarMirrorRetractionPending) {
        await this._retractCalendarMirror(task, relays, pubkey, publications);
      }
      const cur = await this.storage.getRecord(task.id);
      if (cur && cur.updatedAt === task.updatedAt) {
        await this.storage.putRecord(task.id, {
          ...cur,
          synced: false,
          nostrEventId: null,
          calendarNostrEventId: null,
          calendarMirrorRetractionPending: false,
        });
      }
      return { done: true, publications };
    }

    // Case 2: Publish task (or encrypted tombstone when deleted === true)
    const previousEventId = task.nostrEventId;
    const syncPayload = taskToSyncJson(task);
    const ciphertext = await this.signerManager.nip44Encrypt(pubkey, JSON.stringify(syncPayload));
    const signed = await this.signerManager.signEvent({
      kind: TASK_EVENT_KIND,
      created_at: Math.floor(Date.parse(task.updatedAt) / 1000),
      tags: [['d', taskDTag(task.id)]],
      content: ciphertext,
    });
    const pubRes = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
    if (!pubRes.ok) return { done: false, error: 'No relay accepted the task' };
    publications.push(pubRes);

    // Send NIP-09 `['e', prevId]` on deletion (never deleting the coordinate `a` tag)
    if (task.deleted && previousEventId && previousEventId !== signed.id) {
      try {
        const delSigned = await this.signerManager.signEvent({
          kind: TASK_DELETION_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['e', previousEventId]],
          content: '',
        });
        await this.relayPool.publishEvent(relays, delSigned, { mode: 'any' });
      } catch (err) {
        this.logger?.warn('tasks-sync', 'Best-effort NIP-09 deletion failed', { error: err?.message });
      }
    }

    // Sync or retract Astraea Calendar Mirror
    let calendarEventId = task.calendarNostrEventId;
    let mirrorRetractionPending = task.calendarMirrorRetractionPending;
    if (shouldMirrorToCalendar(task)) {
      const mId = await this._publishCalendarMirror(task, relays, pubkey, publications);
      if (mId) {
        calendarEventId = mId;
        mirrorRetractionPending = false;
      }
    } else if (task.calendarNostrEventId || task.calendarMirrorRetractionPending) {
      const retracted = await this._retractCalendarMirror(task, relays, pubkey, publications);
      if (retracted) {
        calendarEventId = null;
        mirrorRetractionPending = false;
      }
    }

    // Revision-guarded local acknowledgement
    const cur = await this.storage.getRecord(task.id);
    if (cur && cur.updatedAt === task.updatedAt) {
      await this.storage.putRecord(task.id, {
        ...cur,
        synced: true,
        nostrEventId: signed.id,
        syncOwnerPubkey: pubkey,
        deletionRequestPending: false,
        calendarNostrEventId: calendarEventId,
        calendarMirrorRetractionPending: mirrorRetractionPending,
      });
    }

    return { done: true, eventId: signed.id, calendarEventId, publications };
  }

  async _publishCalendarMirror(task, relays, pubkey, publications) {
    try {
      const mirrorJson = buildAstraeaMirrorEventJson(task, { deleted: false });
      const ct = await this.signerManager.nip44Encrypt(pubkey, JSON.stringify(mirrorJson));
      const signed = await this.signerManager.signEvent({
        kind: ASTRAEA_MIRROR_KIND,
        created_at: Math.floor(Date.parse(task.updatedAt) / 1000),
        tags: [['d', mirrorCalendarDTag(task.id)]],
        content: ct,
      });
      const res = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
      publications.push(res);
      return res.ok ? signed.id : null;
    } catch (err) {
      this.logger?.warn('tasks-sync', 'Astraea calendar mirror publish failed', { error: err?.message });
      return null;
    }
  }

  async _retractCalendarMirror(task, relays, pubkey, publications) {
    try {
      const prevMirrorId = task.calendarNostrEventId;
      const tombstoneJson = buildAstraeaMirrorEventJson(task, { deleted: true });
      const ct = await this.signerManager.nip44Encrypt(pubkey, JSON.stringify(tombstoneJson));
      const signed = await this.signerManager.signEvent({
        kind: ASTRAEA_MIRROR_KIND,
        created_at: Math.floor(Date.parse(task.updatedAt) / 1000),
        tags: [['d', mirrorCalendarDTag(task.id)]],
        content: ct,
      });
      const res = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
      publications.push(res);
      if (prevMirrorId && prevMirrorId !== signed.id) {
        const delSigned = await this.signerManager.signEvent({
          kind: TASK_DELETION_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['e', prevMirrorId]],
          content: '',
        });
        await this.relayPool.publishEvent(relays, delSigned, { mode: 'any' }).catch(() => {});
      }
      return res.ok;
    } catch (err) {
      this.logger?.warn('tasks-sync', 'Astraea calendar mirror retraction failed', { error: err?.message });
      return false;
    }
  }

  /** `onProgress()` is called after every merged task. */
  async pullRemote(relays, { onProgress = null } = {}) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) return { mergedCount: 0 };

    const { eventsByRelay, truncated, incompleteRelays } = await this.relayPool.fetchAllEvents(
      relays,
      { kinds: [TASK_EVENT_KIND], authors: [pubkey] },
      {
        timeoutMs: 10_000,
        // Several relays may each hold a different version of the same task
        maxEvents: MAX_TASKS * 2,
        keep: (ev) => Boolean(getDTag(ev)?.startsWith(TASK_DTAG_PREFIX)),
      }
    );
    if (truncated || incompleteRelays.length > 0) {
      this.logger?.warn('tasks-sync', 'Partial remote history', { truncated, incompleteRelays: incompleteRelays.length });
    }

    const pullIndex = await PullIndex.load(this.storage, PULL_INDEX_KEY);
    const tasks = newestAuthenticEvents(
      groupCandidatesByCoordinate(Object.values(eventsByRelay), {
        dPrefix: TASK_DTAG_PREFIX,
        maxCoordinates: MAX_TASKS * 2,
      }),
      { expectedPubkey: pubkey, expectedKind: TASK_EVENT_KIND, maxContentChars: 90_000 },
      { findKnown: (ev) => pullIndex.findUnchanged(getDTag(ev), ev.id) }
    );
    let mergedCount = 0;
    for await (const { ev, known } of tasks) {
      if (known) continue;
      const rawDTag = getDTag(ev);
      try {
        const plain = await this.signerManager.nip44Decrypt(pubkey, ev.content);
        const incoming = taskFromJson(JSON.parse(plain));
        if (taskDTag(incoming.id) !== rawDTag) continue;

        const existing = await this.storage.getRecord(incoming.id);
        if (!existing || Date.parse(incoming.updatedAt) > Date.parse(existing.updatedAt)) {
          const hadMirror = Boolean(existing?.calendarNostrEventId);
          const merged = {
            ...incoming,
            synced: true,
            nostrEventId: ev.id,
            syncOwnerPubkey: pubkey,
            deletionRequestPending: false,
            localOnly: false,
            calendarNostrEventId: existing?.calendarNostrEventId ?? null,
            calendarMirrorRetractionPending:
              Boolean(existing?.calendarMirrorRetractionPending) ||
              (hadMirror && !shouldMirrorToCalendar(incoming)),
          };
          await this.storage.putRecord(merged.id, merged);
          mergedCount++;
          onProgress?.({ mergedCount });
        }
        await pullIndex.remember(rawDTag, ev.id, incoming);
      } catch {
        // Skip undecryptable or malformed remote event safely
      }
    }
    await pullIndex.save();

    return { mergedCount, truncated, incompleteRelays };
  }
}
