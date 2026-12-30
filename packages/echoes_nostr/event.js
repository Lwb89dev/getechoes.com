/**
 * NIP-01 Nostr Event construction, structural bounds checking, ID computation,
 * BIP-340 signature verification, and pre-crypto coordinate deduplication.
 */

import { bytesToHex, hexToBytes, isHex64, isHex128 } from '../echoes_core/ids.js';
import { schnorrVerify, sha256 } from '../echoes_crypto/secp256k1.js';

// Batched NIP-09 deletions and NIP-52 events with many participants exceed 64 tags; dropping
// them would resurrect deleted items. MAX_TOTAL_TAG_CHARS still bounds the hashing cost.
export const MAX_EVENT_TAGS = 256;
export const MAX_TAG_ITEMS = 16;
export const MAX_TAG_VALUE_CHARS = 1024;
export const MAX_TOTAL_TAG_CHARS = 65536;
export const DEFAULT_MAX_CONTENT_CHARS = 200_000;
export const DEFAULT_MAX_FUTURE_SKEW_SEC = 10 * 60; // 10 minutes (Echoes Notes spec)

export function serializeForEventId(event) {
  return JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
}

export async function computeEventId(event) {
  const digest = await sha256(new TextEncoder().encode(serializeForEventId(event)));
  return bytesToHex(digest);
}

export function getTagValue(event, tagName) {
  if (!Array.isArray(event?.tags)) return null;
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag[0] === tagName && typeof tag[1] === 'string') {
      return tag[1];
    }
  }
  return null;
}

export function getTagValues(event, tagName) {
  const out = [];
  if (!Array.isArray(event?.tags)) return out;
  for (const tag of event.tags) {
    if (Array.isArray(tag) && tag[0] === tagName && typeof tag[1] === 'string') {
      out.push(tag[1]);
    }
  }
  return out;
}

export function getDTag(event) {
  return getTagValue(event, 'd');
}

export function hasAcceptableEventShape(
  event,
  { maxContentChars = DEFAULT_MAX_CONTENT_CHARS } = {}
) {
  if (!event || typeof event !== 'object') return false;
  if (!isHex64(event.id) || !isHex64(event.pubkey) || !isHex128(event.sig)) return false;
  if (!Number.isInteger(event.kind) || event.kind < 0 || event.kind > 65535) return false;
  if (!Number.isInteger(event.created_at) || event.created_at < 0) return false;
  if (typeof event.content !== 'string' || event.content.length > maxContentChars) return false;
  if (!Array.isArray(event.tags) || event.tags.length > MAX_EVENT_TAGS) return false;

  let totalTagChars = 0;
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length > MAX_TAG_ITEMS) return false;
    for (const item of tag) {
      if (typeof item !== 'string' || item.length > MAX_TAG_VALUE_CHARS) return false;
      totalTagChars += item.length;
      if (totalTagChars > MAX_TOTAL_TAG_CHARS) return false;
    }
  }
  return true;
}

export async function isAuthenticNostrEvent(
  event,
  {
    expectedPubkey = null,
    expectedKind = null,
    maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
    maxFutureSkewSec = null,
    nowSec = Math.floor(Date.now() / 1000),
  } = {}
) {
  if (!hasAcceptableEventShape(event, { maxContentChars })) return false;
  if (expectedPubkey !== null && event.pubkey !== expectedPubkey.toLowerCase()) return false;
  if (expectedKind !== null && event.kind !== expectedKind) return false;
  if (maxFutureSkewSec !== null && event.created_at > nowSec + maxFutureSkewSec) return false;

  const computedId = await computeEventId(event);
  if (computedId !== event.id) return false;
  return schnorrVerify(event.sig, hexToBytes(event.id), event.pubkey);
}

/**
 * Cheap format check for a NIP-44 v2 payload (base64 whose first byte is 0x02), used to
 * avoid asking the signer to decrypt plaintext or NIP-04 records written by other apps.
 */
export function looksLikeNip44Payload(content) {
  return typeof content === 'string' && content.length >= 132 && /^A[g-v]/.test(content);
}

/**
 * Strictly verifies a signed event returned by an external signer (NIP-07 / NIP-46)
 * matches the unsigned request byte-for-byte in kind, content, tags, created_at, and pubkey.
 */
export async function verifySignedAgainstUnsigned(signed, unsigned, expectedPubkey) {
  if (!(await isAuthenticNostrEvent(signed, { expectedPubkey, expectedKind: unsigned.kind }))) {
    return false;
  }
  if (signed.content !== unsigned.content) return false;
  if (signed.created_at !== unsigned.created_at) return false;
  if (JSON.stringify(signed.tags) !== JSON.stringify(unsigned.tags)) return false;
  return true;
}

/** NIP-01 order for addressable events: newest first, ties broken by the lowest event id. */
function compareNewestFirst(a, b) {
  return b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Pre-crypto DoS defense: groups addressable events by `(kind, pubkey, d)` coordinate and
 * keeps only the newest event of each relay, newest first.
 *
 * A single winner must not be picked before verification: one relay could then hide the
 * genuine record behind a forged newer one. An honest relay's newest event is genuine, so
 * trying one candidate per relay finds it at a cost bounded by the number of relays.
 *
 * `eventsPerRelay` is a list of event arrays, one per relay (see `fetchAllEvents`).
 */
export function groupCandidatesByCoordinate(eventsPerRelay, { kinds = null, dPrefix = null, maxCoordinates = 512 } = {}) {
  const groups = new Map();
  for (const events of eventsPerRelay) {
    const newest = new Map();
    for (const ev of events) {
      if (kinds && !kinds.includes(ev.kind)) continue;
      const d = getDTag(ev);
      if (d == null || (dPrefix !== null && !d.startsWith(dPrefix))) continue;
      const coord = `${ev.kind}:${ev.pubkey}:${d}`;
      const prev = newest.get(coord);
      if (!prev || compareNewestFirst(ev, prev) < 0) newest.set(coord, ev);
    }
    for (const [coord, ev] of newest) {
      const group = groups.get(coord);
      if (group) {
        if (!group.includes(ev)) group.push(ev);
      } else if (groups.size < maxCoordinates) {
        groups.set(coord, [ev]);
      }
    }
  }
  for (const group of groups.values()) group.sort(compareNewestFirst);
  return groups;
}

/**
 * Yields `{ ev, known }` with the newest authentic event of every group.
 * `findKnown(ev)` may return a truthy value for an event id that was verified before, which
 * skips the signature check and is passed on as `known`. The id must still match the event:
 * a relay could otherwise reuse a known id with a later date to hide a genuine update.
 * `onRejected(ev)` reports forged events.
 */
export async function* newestAuthenticEvents(groups, authOptions, { findKnown = null, onRejected = null } = {}) {
  for (const candidates of groups.values()) {
    for (const ev of candidates) {
      const known = (await findKnown?.(ev)) || null;
      if (known ? (await computeEventId(ev)) === ev.id : await isAuthenticNostrEvent(ev, authOptions)) {
        yield { ev, known };
        break;
      }
      onRejected?.(ev);
    }
  }
}
