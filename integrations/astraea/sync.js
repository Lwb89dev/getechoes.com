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

import { normalizeSecureRelayUrl } from '../../packages/echoes_core/relay_url.js';
import {
  getDTag,
  isAuthenticNostrEvent,
  selectNewestPerCoordinate,
} from '../../packages/echoes_nostr/event.js';
import { PullIndex } from '../../packages/echoes_storage/pull_index.js';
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

const PULL_INDEX_KEY = 'calendar_pull_index';
const MAX_NATIVE_EVENTS = 5000;
const FORMSTR_REFS_PER_QUERY = 100;
const FORMSTR_PARALLEL_QUERIES = 4;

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

  /**
   * Pulls and merges remote calendar data. `onProgress({ mergedCount })` is called
   * after every merged event so the UI need not wait for a slow signer.
   */
  async pullRemote(relays, { onProgress = null } = {}) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    if (!pubkey) {
      return {
        mergedCount: 0,
        activeCount: 0,
        tombstoneCount: 0,
        rawCount: 0,
        raw30078Count: 0,
        epochsCount: 0,
        formstrCount: 0,
        nip52Count: 0,
        decryptedCount: 0,
        unchangedCount: 0,
        decryptErrors: 0,
        parseErrors: 0,
        dTagMismatches: 0,
        authErrors: 0,
        lastErrorCode: null,
        relaysQueried: 0,
        eoseRelays: [],
        closedRelays: [],
        timedOutRelays: [],
        incompleteRelays: [],
        truncated: false,
        perRelayStats: {},
      };
    }

    // Independent parallel queries with clean standard filters (no oversized `limit`
    // that strict relays reject), each paged past the relay's per-REQ cap:
    //  1) Native kind:30078. The kind is shared with Echoes Notes and other apps and relays
    //     cannot filter by `d` prefix, so foreign records are dropped before buffering.
    //  2) Formstr (32123/32678) + NIP-52 (31922/31923) — cannot interfere with native
    //     kind:30078 even on relays that reject Formstr kinds.
    //  3) NIP-09 deletions (5).
    const [nativeRes, formstrRes, deletionRes] = await Promise.all([
      this.relayPool.fetchAllEvents(
        relays,
        { authors: [pubkey], kinds: [CALENDAR_EVENT_KIND] },
        {
          timeoutMs: 12_000,
          // Several relays may each hold a different version of the same event
          maxEvents: MAX_NATIVE_EVENTS * 2,
          keep: (ev) => Boolean(getDTag(ev)?.startsWith(CALENDAR_DTAG_PREFIX)),
        }
      ),
      this.relayPool.fetchAllEvents(
        relays,
        {
          authors: [pubkey],
          kinds: [
            FORMSTR_CALENDAR_LIST_KIND,
            FORMSTR_PRIVATE_EVENT_KIND,
            NIP52_DATE_EVENT_KIND,
            NIP52_TIME_EVENT_KIND,
          ],
        },
        { timeoutMs: 12_000, maxEvents: 5000 }
      ),
      this.relayPool.fetchAllEvents(
        relays,
        { authors: [pubkey], kinds: [CALENDAR_DELETION_KIND] },
        { timeoutMs: 12_000, maxEvents: 5000 }
      ),
    ]);
    const compatResults = [formstrRes, deletionRes];

    const seenIds = new Set();
    const rawNative = [];
    for (const ev of [nativeRes, ...compatResults].flatMap((r) => r.events)) {
      if (!seenIds.has(ev.id)) {
        seenIds.add(ev.id);
        rawNative.push(ev);
      }
    }

    const eoseRelays = new Set([nativeRes, ...compatResults].flatMap((r) => r.eoseRelays));
    const closedRelays = new Set(nativeRes.closedRelays);
    const timedOutRelays = new Set(nativeRes.timedOutRelays.filter((u) => !eoseRelays.has(u)));
    const incompleteRelays = new Set(nativeRes.incompleteRelays);
    const perRelayStats = {};
    for (const url of relays) {
      const nStat = nativeRes.perRelayStats?.[url];
      const cStats = compatResults.map((r) => r.perRelayStats?.[url]).filter(Boolean);
      perRelayStats[url] = {
        status: eoseRelays.has(url) ? 'eose' : nStat?.status || 'unknown',
        eventCount: [nStat, ...cStats].reduce((n, st) => n + (st?.eventCount || 0), 0),
        reason: nStat?.reason || cStats.find((st) => st.reason)?.reason || null,
      };
    }

    let mergedCount = 0;
    let activeCount = 0;
    let tombstoneCount = 0;
    let decryptedCount = 0;
    let unchangedCount = 0;
    let decryptErrors = 0;
    let parseErrors = 0;
    let dTagMismatches = 0;
    let authErrors = 0;
    let nip52Count = 0;
    let formstrCount = 0;
    let lastErrorCode = null;

    // Collect NIP-09 kind: 5 deletions (for Formstr lists & events)
    const deletedEventIds = new Map();
    const deletedCoords = new Map();
    for (const ev of rawNative) {
      if (ev.kind !== CALENDAR_DELETION_KIND) continue;
      if (!(await isAuthenticNostrEvent(ev, { expectedPubkey: pubkey, expectedKind: CALENDAR_DELETION_KIND }))) continue;
      for (const t of ev.tags || []) {
        if (t[0] === 'e' && t[1]) {
          const prev = deletedEventIds.get(t[1]) || 0;
          if (ev.created_at > prev) deletedEventIds.set(t[1], ev.created_at);
        } else if (t[0] === 'a' && t[1]) {
          const prev = deletedCoords.get(t[1]) || 0;
          if (ev.created_at > prev) deletedCoords.set(t[1], ev.created_at);
        }
      }
    }
    const isDeletedByNip09 = (ev, coord) => {
      const eDel = deletedEventIds.get(ev.id);
      if (eDel != null && eDel >= ev.created_at) return true;
      const aDel = coord ? deletedCoords.get(coord) : null;
      return aDel != null && aDel >= ev.created_at;
    };

    // 1. Native kind: 30078 with `d: epochs:<id>`
    const nativeCoords = selectNewestPerCoordinate(
      rawNative.filter((e) => e.kind === CALENDAR_EVENT_KIND),
      { dPrefix: CALENDAR_DTAG_PREFIX, maxCoordinates: MAX_NATIVE_EVENTS }
    );
    const pullIndex = await PullIndex.load(this.storage, PULL_INDEX_KEY);

    for (const ev of nativeCoords.values()) {
      const unchanged = await pullIndex.findUnchanged(getDTag(ev), ev.id);
      if (unchanged) {
        unchangedCount++;
        if (unchanged.deleted) tombstoneCount++;
        else activeCount++;
        continue;
      }
      if (!(await isAuthenticNostrEvent(ev, { expectedPubkey: pubkey, expectedKind: CALENDAR_EVENT_KIND, maxContentChars: 200_000 }))) {
        authErrors++;
        continue;
      }
      const rawDTag = getDTag(ev);
      let plain;
      try {
        plain = await this.signerManager.nip44Decrypt(pubkey, ev.content);
      } catch (err) {
        decryptErrors++;
        lastErrorCode = err?.code || err?.message || 'nip44_decrypt_failed';
        this.logger?.warn('calendar-sync', 'NIP-44 decrypt failed for native calendar event', {
          eventIdPrefix: typeof ev.id === 'string' ? ev.id.slice(0, 12) : 'unknown',
          error: lastErrorCode,
        });
        continue;
      }
      try {
        const parsed = eventFromJson(JSON.parse(plain));
        if (eventDTag(parsed.id) !== rawDTag) {
          dTagMismatches++;
          continue; // Guard against d-tag spoofing
        }

        decryptedCount++;
        if (parsed.deleted) tombstoneCount++;
        else activeCount++;

        parsed.synced = true;
        parsed.nostrEventId = ev.id;
        parsed.syncOwnerPubkey = pubkey;

        const existing = await this.storage.getRecord(parsed.id);
        if (!existing || parsed.updatedAt > existing.updatedAt) {
          await this.storage.putRecord(parsed.id, parsed);
          mergedCount++;
          onProgress?.({ mergedCount });
        }
        await pullIndex.remember(rawDTag, ev.id, parsed);
      } catch (err) {
        parseErrors++;
        lastErrorCode = err?.message || 'event_parse_failed';
        this.logger?.warn('calendar-sync', 'Could not parse decrypted native calendar event', {
          eventIdPrefix: typeof ev.id === 'string' ? ev.id.slice(0, 12) : 'unknown',
          error: lastErrorCode,
        });
      }
    }

    await pullIndex.save();

    // 2. Read-only NIP-52 events (31922 / 31923)
    const nip52Coords = selectNewestPerCoordinate(
      rawNative.filter((e) => e.kind === NIP52_DATE_EVENT_KIND || e.kind === NIP52_TIME_EVENT_KIND),
      { maxCoordinates: 512 }
    );
    for (const ev of nip52Coords.values()) {
      if (!(await isAuthenticNostrEvent(ev, { expectedPubkey: pubkey }))) {
        authErrors++;
        continue;
      }
      const d = getDTag(ev);
      if (isDeletedByNip09(ev, `${ev.kind}:${pubkey}:${d}`)) continue;
      const parsed = decodeNip52Event(ev);
      if (!parsed) continue;
      nip52Count++;
      activeCount++;
      const existing = await this.storage.getRecord(parsed.id);
      if (!existing || parsed.updatedAt > existing.updatedAt) {
        await this.storage.putRecord(parsed.id, parsed);
        mergedCount++;
        onProgress?.({ mergedCount });
      }
    }

    // 3. Formstr private calendar lists (kind: 32123) + already-fetched & referenced kind: 32678 events
    const formstrLists = selectNewestPerCoordinate(
      rawNative.filter((e) => e.kind === FORMSTR_CALENDAR_LIST_KIND),
      { maxCoordinates: 32 }
    );
    const formstrRawByCoord = new Map();
    for (const fev of rawNative.filter((e) => e.kind === FORMSTR_PRIVATE_EVENT_KIND)) {
      const d = getDTag(fev);
      if (!d) continue;
      const coord = `${fev.kind}:${fev.pubkey.toLowerCase()}:${d}`;
      const prev = formstrRawByCoord.get(coord);
      if (!prev || fev.created_at > prev.created_at) formstrRawByCoord.set(coord, fev);
    }

    const refByCoord = new Map(); // coord -> { ref, calendarId, calendarColor }
    const missingRefs = [];
    const formstrHintRelays = new Set(relays);
    for (const listEv of formstrLists.values()) {
      if (!(await isAuthenticNostrEvent(listEv, { expectedPubkey: pubkey, expectedKind: FORMSTR_CALENDAR_LIST_KIND }))) continue;
      const listD = getDTag(listEv);
      if (isDeletedByNip09(listEv, `${FORMSTR_CALENDAR_LIST_KIND}:${pubkey}:${listD}`)) continue;
      try {
        const plain = await this.signerManager.nip44Decrypt(pubkey, listEv.content);
        const list = decodeFormstrCalendarList(listD, plain, listEv.id, listEv.created_at);
        if (!list) continue;
        for (const ref of list.eventRefs) {
          if (ref.relayUrl) {
            const normHint = normalizeSecureRelayUrl(ref.relayUrl);
            if (normHint) formstrHintRelays.add(normHint);
          }
          if (ref.kind === FORMSTR_PRIVATE_EVENT_KIND && ref.viewKey) {
            const coord = `${ref.kind}:${ref.authorPubkey}:${ref.eventDTag}`;
            refByCoord.set(coord, { ref, calendarId: list.id, calendarColor: list.color });
            if (!formstrRawByCoord.has(coord)) missingRefs.push(ref);
          }
        }
      } catch { /* ignore */ }
    }

    if (missingRefs.length > 0) {
      const hintRelays = [...formstrHintRelays].slice(0, 20);
      const chunks = [];
      for (let i = 0; i < missingRefs.length; i += FORMSTR_REFS_PER_QUERY) {
        chunks.push(missingRefs.slice(i, i + FORMSTR_REFS_PER_QUERY));
      }
      const extraFormstr = [];
      // A few chunks at a time: relays limit concurrent subscriptions per connection
      for (let i = 0; i < chunks.length; i += FORMSTR_PARALLEL_QUERIES) {
        const results = await Promise.all(
          chunks.slice(i, i + FORMSTR_PARALLEL_QUERIES).map((refs) =>
            this.relayPool.fetchAllEvents(
              hintRelays,
              {
                kinds: [FORMSTR_PRIVATE_EVENT_KIND],
                authors: [...new Set(refs.map((ref) => ref.authorPubkey))],
                '#d': [...new Set(refs.map((ref) => ref.eventDTag))],
              },
              { timeoutMs: 8000, deadlineMs: 20_000, maxEvents: 1000 }
            )
          )
        );
        for (const res of results) extraFormstr.push(...res.events);
      }
      for (const fev of extraFormstr) {
        const d = getDTag(fev);
        if (!d) continue;
        const coord = `${fev.kind}:${fev.pubkey.toLowerCase()}:${d}`;
        const prev = formstrRawByCoord.get(coord);
        if (!prev || fev.created_at > prev.created_at) formstrRawByCoord.set(coord, fev);
      }
    }

    for (const [coord, { ref, calendarId, calendarColor }] of refByCoord.entries()) {
      const fev = formstrRawByCoord.get(coord);
      if (!fev) continue;
      if (!(await isAuthenticNostrEvent(fev, { expectedPubkey: ref.authorPubkey, expectedKind: FORMSTR_PRIVATE_EVENT_KIND }))) continue;
      if (isDeletedByNip09(fev, coord)) continue;
      try {
        const parsed = await decryptFormstrPrivateEvent(fev, ref.viewKey, 'UTC', calendarColor);
        if (!parsed) continue;
        parsed.formstrCalendarId = calendarId;
        decryptedCount++;
        formstrCount++;
        activeCount++;
        const existing = await this.storage.getRecord(parsed.id);
        if (!existing || (!existing.deleted && parsed.updatedAt > existing.updatedAt)) {
          await this.storage.putRecord(parsed.id, parsed);
          mergedCount++;
          onProgress?.({ mergedCount });
        }
      } catch {
        decryptErrors++;
      }
    }

    const summary = {
      mergedCount,
      activeCount,
      tombstoneCount,
      rawCount: nativeRes.rawCount + formstrRes.rawCount + deletionRes.rawCount,
      raw30078Count: nativeRes.rawCount,
      epochsCount: nativeCoords.size,
      formstrCount,
      nip52Count,
      decryptedCount,
      unchangedCount,
      decryptErrors,
      parseErrors,
      dTagMismatches,
      authErrors,
      lastErrorCode,
      relaysQueried: relays.length,
      eoseRelays: [...eoseRelays],
      closedRelays: [...closedRelays],
      timedOutRelays: [...timedOutRelays],
      incompleteRelays: [...incompleteRelays],
      truncated: nativeRes.truncated || formstrRes.truncated || deletionRes.truncated,
      perRelayStats,
    };

    this.logger?.info('calendar-sync', 'Pull cycle finished', {
      relaysQueried: summary.relaysQueried,
      eoseRelays: summary.eoseRelays.length,
      closedRelays: summary.closedRelays.length,
      timedOutRelays: summary.timedOutRelays.length,
      incompleteRelays: summary.incompleteRelays.length,
      truncated: summary.truncated,
      rawCount: summary.rawCount,
      raw30078Count: summary.raw30078Count,
      epochsCount: summary.epochsCount,
      formstrCount: summary.formstrCount,
      nip52Count: summary.nip52Count,
      decryptedCount: summary.decryptedCount,
      unchangedCount: summary.unchangedCount,
      activeCount: summary.activeCount,
      tombstoneCount: summary.tombstoneCount,
      mergedCount: summary.mergedCount,
      decryptErrors: summary.decryptErrors,
      parseErrors: summary.parseErrors,
      dTagMismatches: summary.dTagMismatches,
      authErrors: summary.authErrors,
      lastErrorCode: summary.lastErrorCode,
    });

    return summary;
  }
}
