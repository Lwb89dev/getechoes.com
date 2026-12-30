/**
 * Echoes Calendar (Astraea) Nostr Sync Service.
 *
 * Implements the exact upstream Astraea protocol:
 * - Native kind: 30078 (`d: epochs:<id>`), NIP-44 self-encrypted `Event` JSON, strict every-relay ACK.
 * - Deletion: publishes encrypted kind: 30078 tombstone (`deleted: true`, bumped `updatedAt`),
 *   followed by kind: 5 NIP-09 referencing ONLY `["e", previousNostrEventId]`.
 * - Outbound ADR-007 invites (`kind: 30078`, `d: astraea-invite:v1:<id>`, `p: recipient`).
 * - Read-only NIP-52 (`31922`/`31923`) & bidirectional Formstr (`32123`/`32678`) compatibility.
 * - Strict LWW merge by `updatedAt` with zero stale resurrection.
 */

import {
  getDTag,
  isAuthenticNostrEvent,
  selectNewestPerCoordinate,
} from '../../packages/echoes_nostr/event.js';
import {
  CALENDAR_EVENT_KIND,
  CALENDAR_DELETION_KIND,
  CALENDAR_DTAG_PREFIX,
  INVITE_DTAG_PREFIX,
  eventDTag,
  eventFromJson,
  eventToJson,
} from './model.js';
import {
  FORMSTR_CALENDAR_LIST_KIND,
  FORMSTR_PRIVATE_EVENT_KIND,
  NIP52_DATE_EVENT_KIND,
  NIP52_TIME_EVENT_KIND,
  decodeFormstrCalendarList,
  decryptFormstrPrivateEvent,
  decodeNip52Event,
} from './formstr.js';

export class CalendarSyncService {
  constructor({ storage, relayPool, signerManager, logger }) {
    this.storage = storage;
    this.relayPool = relayPool;
    this.signerManager = signerManager;
    this.logger = logger;
  }

  async publishNativeEvent(ev, relays) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) throw new Error('No signer connected');
    if (ev.syncOwnerPubkey && ev.syncOwnerPubkey !== pubkey) {
      return { done: true, skippedForeign: true };
    }

    const previousEventId = ev.nostrEventId;
    const payloadObj = eventToJson({
      ...ev,
      synced: true,
      syncOwnerPubkey: pubkey,
    });
    const ciphertext = await this.signerManager.nip44Encrypt(pubkey, JSON.stringify(payloadObj));
    const unsigned = {
      kind: CALENDAR_EVENT_KIND,
      created_at: Math.floor(ev.updatedAt / 1000),
      tags: [['d', eventDTag(ev.id)]],
      content: ciphertext,
    };
    const signed = await this.signerManager.signEvent(unsigned);
    const pubRes = await this.relayPool.publishEvent(relays, signed, { mode: 'all' });
    if (!pubRes.ok) {
      return { done: false, error: `Only ${pubRes.accepted.length}/${pubRes.total} relays acknowledged event` };
    }

    // If this was a deletion tombstone and we had a previous event ID, send NIP-09 `['e', prevId]`
    if (ev.deleted && previousEventId && previousEventId !== signed.id) {
      try {
        const delSigned = await this.signerManager.signEvent({
          kind: CALENDAR_DELETION_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['e', previousEventId]],
          content: '',
        });
        await this.relayPool.publishEvent(relays, delSigned, { mode: 'any' });
      } catch (err) {
        this.logger?.warn('calendar-sync', 'NIP-09 retraction best-effort failed', { error: err?.message });
      }
    }

    // Revision-guarded acknowledgement in IndexedDB
    const current = await this.storage.getRecord(ev.id);
    if (current && current.updatedAt === ev.updatedAt) {
      await this.storage.putRecord(ev.id, {
        ...current,
        synced: true,
        nostrEventId: signed.id,
        syncOwnerPubkey: pubkey,
      });
    }

    // Best-effort ADR-007 outbound invites for attendees not yet invited
    if (!ev.deleted && Array.isArray(ev.attendees) && ev.attendees.length > 0) {
      await this._sendPendingInvites(ev, relays, pubkey);
    }

    return { done: true, eventId: signed.id };
  }

  async _sendPendingInvites(ev, relays, authorPubkey) {
    let changed = false;
    const updatedAttendees = [];
    for (const att of ev.attendees) {
      if (att.inviteSentAt || att.pubkeyHex === authorPubkey) {
        updatedAttendees.push(att);
        continue;
      }
      try {
        const invitePayload = JSON.stringify({
          _astraeaInvite: 'invite',
          eventId: ev.id,
          title: ev.title,
          description: ev.description,
          ...(ev.location ? { location: ev.location } : {}),
          startTimeUtc: ev.startTimeUtc,
          endTimeUtc: ev.endTimeUtc,
          timezone: ev.timezone,
          isAllDay: ev.isAllDay,
        });
        const ct = await this.signerManager.nip44Encrypt(att.pubkeyHex, invitePayload);
        const signed = await this.signerManager.signEvent({
          kind: CALENDAR_EVENT_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['d', `${INVITE_DTAG_PREFIX}${ev.id}`],
            ['p', att.pubkeyHex],
          ],
          content: ct,
        });
        const res = await this.relayPool.publishEvent(relays, signed, { mode: 'any' });
        if (res.ok) {
          updatedAttendees.push({ ...att, inviteSentAt: Date.now() });
          changed = true;
        } else {
          updatedAttendees.push(att);
        }
      } catch {
        updatedAttendees.push(att);
      }
    }
    if (changed) {
      const current = await this.storage.getRecord(ev.id);
      if (current && current.updatedAt === ev.updatedAt) {
        await this.storage.putRecord(ev.id, { ...current, attendees: updatedAttendees });
      }
    }
  }

  async pullRemote(relays) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) return { mergedCount: 0 };

    const { events: rawNative } = await this.relayPool.fetchEvents(
      relays,
      [
        { kinds: [CALENDAR_EVENT_KIND], authors: [pubkey] },
        { kinds: [FORMSTR_CALENDAR_LIST_KIND, NIP52_DATE_EVENT_KIND, NIP52_TIME_EVENT_KIND], authors: [pubkey] },
      ],
      { timeoutMs: 10_000, maxEvents: 3000 }
    );

    let mergedCount = 0;

    // 1. Native kind: 30078 with `d: epochs:<id>`
    const nativeCoords = selectNewestPerCoordinate(
      rawNative.filter((e) => e.kind === CALENDAR_EVENT_KIND),
      { dPrefix: CALENDAR_DTAG_PREFIX, maxCoordinates: 1024 }
    );

    for (const ev of nativeCoords.values()) {
      if (!(await isAuthenticNostrEvent(ev, { expectedPubkey: pubkey, expectedKind: CALENDAR_EVENT_KIND, maxContentChars: 90_000 }))) {
        continue;
      }
      const rawDTag = getDTag(ev);
      try {
        const plain = await this.signerManager.nip44Decrypt(pubkey, ev.content);
        const parsed = eventFromJson(JSON.parse(plain));
        if (eventDTag(parsed.id) !== rawDTag) continue; // Guard against d-tag spoofing

        parsed.synced = true;
        parsed.nostrEventId = ev.id;
        parsed.syncOwnerPubkey = pubkey;

        const existing = await this.storage.getRecord(parsed.id);
        if (!existing || parsed.updatedAt > existing.updatedAt) {
          await this.storage.putRecord(parsed.id, parsed);
          mergedCount++;
        }
      } catch {
        // Skip undecryptable or malformed remote event safely
      }
    }

    // 2. Read-only NIP-52 events (31922 / 31923)
    const nip52Events = rawNative.filter(
      (e) => e.kind === NIP52_DATE_EVENT_KIND || e.kind === NIP52_TIME_EVENT_KIND
    );
    for (const ev of nip52Events) {
      if (!(await isAuthenticNostrEvent(ev, { expectedPubkey: pubkey }))) continue;
      const parsed = decodeNip52Event(ev);
      if (!parsed) continue;
      const existing = await this.storage.getRecord(parsed.id);
      if (!existing || parsed.updatedAt > existing.updatedAt) {
        await this.storage.putRecord(parsed.id, parsed);
        mergedCount++;
      }
    }

    // 3. Formstr private calendar lists (kind: 32123) -> fetch referenced kind: 32678 events
    const formstrLists = selectNewestPerCoordinate(
      rawNative.filter((e) => e.kind === FORMSTR_CALENDAR_LIST_KIND),
      { maxCoordinates: 32 }
    );
    const refMap = new Map(); // eventDTag -> viewKey
    for (const listEv of formstrLists.values()) {
      if (!(await isAuthenticNostrEvent(listEv, { expectedPubkey: pubkey, expectedKind: FORMSTR_CALENDAR_LIST_KIND }))) continue;
      try {
        const plain = await this.signerManager.nip44Decrypt(pubkey, listEv.content);
        const list = decodeFormstrCalendarList(getDTag(listEv), plain, listEv.id, listEv.created_at);
        if (!list) continue;
        for (const ref of list.eventRefs) {
          if (ref.kind === FORMSTR_PRIVATE_EVENT_KIND && ref.viewKey) {
            refMap.set(ref.eventDTag, ref.viewKey);
          }
        }
      } catch { /* ignore */ }
    }
    if (refMap.size > 0) {
      const { events: formstrEvs } = await this.relayPool.fetchEvents(
        relays,
        [{ kinds: [FORMSTR_PRIVATE_EVENT_KIND], '#d': [...refMap.keys()] }],
        { timeoutMs: 8000, maxEvents: 1000 }
      );
      for (const fev of formstrEvs) {
        if (!(await isAuthenticNostrEvent(fev, { expectedKind: FORMSTR_PRIVATE_EVENT_KIND }))) continue;
        const d = getDTag(fev);
        const viewKey = refMap.get(d);
        if (!viewKey) continue;
        try {
          const parsed = await decryptFormstrPrivateEvent(fev, viewKey);
          if (!parsed) continue;
          const existing = await this.storage.getRecord(parsed.id);
          if (!existing || (!existing.deleted && parsed.updatedAt > existing.updatedAt)) {
            await this.storage.putRecord(parsed.id, parsed);
            mergedCount++;
          }
        } catch { /* ignore */ }
      }
    }

    return { mergedCount };
  }
}
