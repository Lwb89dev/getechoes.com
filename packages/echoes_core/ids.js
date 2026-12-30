/**
 * Identifier, hex, and monotonic Nostr timestamp helpers.
 * Matches upstream Astraea (`nextEventTimestamp`), Kairos (`nextNostrTimestamp`),
 * and Astraea's deterministic UUIDv5 ICS import IDs.
 */

export const UUID_NAMESPACE_URL = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';

export function isHex64(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function isHex128(value) {
  return typeof value === 'string' && /^[0-9a-f]{128}$/.test(value);
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomBytes(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function uuidV4() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Deterministic UUIDv5 (RFC 4122, SHA-1) matching Dart `uuid.v5(Namespace.url, name)`.
 */
export async function uuidV5(namespaceUuid, name) {
  const nsBytes = hexToBytes(namespaceUuid.replace(/-/g, ''));
  const nameBytes = new TextEncoder().encode(name);
  const input = new Uint8Array(nsBytes.length + nameBytes.length);
  input.set(nsBytes, 0);
  input.set(nameBytes, nsBytes.length);
  const hashBuf = await globalThis.crypto.subtle.digest('SHA-1', input);
  const b = new Uint8Array(hashBuf).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Monotonic whole-second UTC timestamp (milliseconds, truncated to whole seconds).
 * Mirrors `nextEventTimestamp` (Astraea) and `nextNostrTimestamp` (Kairos):
 * returns `max(floor(now/1000), floor(prev/1000) + 1) * 1000`.
 */
export function nextMonotonicTimestampMs(previousMs = null, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  if (previousMs == null || !Number.isFinite(previousMs)) {
    return nowSec * 1000;
  }
  const prevSec = Math.floor(previousMs / 1000);
  return Math.max(nowSec, prevSec + 1) * 1000;
}

export function truncatePubkey(value, head = 10, tail = 6) {
  if (!value || value.length <= head + tail + 3) return value || '';
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}
