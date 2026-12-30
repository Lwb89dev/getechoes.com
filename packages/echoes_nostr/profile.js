/**
 * Read-only Nostr profile (kind: 0), contact list (kind: 3), NIP-05 lookup,
 * and NIP-50 search utilities matching upstream Astraea, Kairos, and Echoes Notes.
 */

import { isHex64 } from '../echoes_core/ids.js';
import { isPrivateOrLoopbackHost, requireHttpsUrl } from '../echoes_core/relay_url.js';
import { sanitizeDisplayLabel } from '../echoes_core/sanitize.js';
import { isAuthenticNostrEvent, getTagValues } from './event.js';

export const PROFILE_FALLBACK_RELAYS = Object.freeze([
  'wss://purplepag.es',
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
]);

export const NIP65_RELAY_LIST_KIND = 10002;

/**
 * Fetches the user's NIP-65 (kind: 10002) relay list so newly authenticated
 * web apps can discover where the user's Android events/tasks/notes live.
 */
export async function fetchNip65Relays(pool, pubkeyHex, userRelays = []) {
  if (!isHex64(pubkeyHex)) return [];
  const { normalizeSecureRelayUrl } = await import('../echoes_core/relay_url.js');
  const seedRelays = [...new Set([...userRelays, ...PROFILE_FALLBACK_RELAYS])];
  const { events } = await pool.fetchEvents(
    seedRelays,
    [{ kinds: [NIP65_RELAY_LIST_KIND], authors: [pubkeyHex.toLowerCase()], limit: 4 }],
    { timeoutMs: 7000, maxEvents: 16 }
  );
  events.sort((a, b) => b.created_at - a.created_at);
  for (const ev of events) {
    if (await isAuthenticNostrEvent(ev, { expectedPubkey: pubkeyHex, expectedKind: NIP65_RELAY_LIST_KIND })) {
      const urls = [];
      for (const tag of ev.tags || []) {
        if (Array.isArray(tag) && tag[0] === 'r' && typeof tag[1] === 'string') {
          const norm = normalizeSecureRelayUrl(tag[1]);
          if (norm) urls.push(norm);
        }
      }
      if (urls.length > 0) return [...new Set(urls)].slice(0, 12);
    }
  }
  return [];
}

export const NIP50_SEARCH_RELAYS = Object.freeze([
  'wss://relay.nostr.band',
  'wss://search.nos.today',
  'wss://relay.primal.net',
]);

export function parseProfileMetadata(pubkeyHex, contentJson) {
  if (!isHex64(pubkeyHex) || typeof contentJson !== 'string' || contentJson.length > 65_536) {
    return null;
  }
  let raw;
  try {
    raw = JSON.parse(contentJson);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;

  const displayName = sanitizeDisplayLabel(raw.display_name || '');
  const name = sanitizeDisplayLabel(raw.name || '');
  const picture = requireHttpsUrl(raw.picture || '');
  const nip05 = typeof raw.nip05 === 'string' ? raw.nip05.trim().slice(0, 256) : '';
  const about = typeof raw.about === 'string' ? raw.about.trim().slice(0, 1000) : '';

  return {
    publicKeyHex: pubkeyHex.toLowerCase(),
    name: name || null,
    displayName: displayName || null,
    label: displayName || name || null,
    picture: picture || null,
    nip05: nip05 || null,
    about: about || null,
  };
}

export async function fetchProfile(pool, pubkeyHex, userRelays = []) {
  if (!isHex64(pubkeyHex)) return null;
  const relays = [...new Set([...userRelays, ...PROFILE_FALLBACK_RELAYS])];
  const { events } = await pool.fetchEvents(
    relays,
    { kinds: [0], authors: [pubkeyHex.toLowerCase()], limit: 4 },
    { timeoutMs: 8000, maxEvents: 16 }
  );
  events.sort((a, b) => b.created_at - a.created_at);
  for (const ev of events) {
    if (await isAuthenticNostrEvent(ev, { expectedPubkey: pubkeyHex, expectedKind: 0, maxContentChars: 65_536 })) {
      const profile = parseProfileMetadata(pubkeyHex, ev.content);
      if (profile) return profile;
    }
  }
  return null;
}

export async function fetchContacts(pool, pubkeyHex, userRelays = [], maxContacts = 500) {
  if (!isHex64(pubkeyHex)) return [];
  const relays = [...new Set([...userRelays, ...PROFILE_FALLBACK_RELAYS])];
  const { events } = await pool.fetchEvents(
    relays,
    { kinds: [3], authors: [pubkeyHex.toLowerCase()], limit: 2 },
    { timeoutMs: 8000, maxEvents: 8 }
  );
  events.sort((a, b) => b.created_at - a.created_at);
  for (const ev of events) {
    if (await isAuthenticNostrEvent(ev, { expectedPubkey: pubkeyHex, expectedKind: 3 })) {
      const pTags = getTagValues(ev, 'p').map((p) => p.toLowerCase()).filter(isHex64);
      return [...new Set(pTags)].slice(0, maxContacts);
    }
  }
  return [];
}

export async function fetchProfilesBatch(pool, pubkeys, userRelays = []) {
  const clean = [...new Set(pubkeys.map((p) => p.toLowerCase()).filter(isHex64))].slice(0, 300);
  if (clean.length === 0) return new Map();
  const relays = [...new Set([...userRelays, ...PROFILE_FALLBACK_RELAYS])];
  const { events } = await pool.fetchEvents(
    relays,
    { kinds: [0], authors: clean, limit: clean.length * 2 },
    { timeoutMs: 10_000, maxEvents: clean.length * 2 }
  );
  const newest = new Map();
  for (const ev of events) {
    const prev = newest.get(ev.pubkey);
    if (!prev || ev.created_at > prev.created_at) newest.set(ev.pubkey, ev);
  }
  const profiles = new Map();
  for (const [pk, ev] of newest.entries()) {
    if (await isAuthenticNostrEvent(ev, { expectedPubkey: pk, expectedKind: 0, maxContentChars: 65_536 })) {
      const p = parseProfileMetadata(pk, ev.content);
      if (p) profiles.set(pk, p);
    }
  }
  return profiles;
}

/**
 * SSRF-hardened NIP-05 lookup matching Astraea & Echoes Notes.
 * Rejects localhost, IP literals, numeric TLDs, and responses > 64 KiB.
 */
export async function resolveNip05(identifier, fetchImpl = globalThis.fetch) {
  if (typeof identifier !== 'string') return null;
  const trimmed = identifier.trim().toLowerCase();
  const parts = trimmed.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (!/^[a-z0-9._-]+$/.test(local) || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return null;
  if (isPrivateOrLoopbackHost(domain)) return null;

  const url = `https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(local)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > 65_536) return null;
    const json = JSON.parse(text);
    const pub = json?.names?.[local];
    if (!isHex64(pub?.toLowerCase())) return null;
    const relays = Array.isArray(json?.relays?.[pub.toLowerCase()]) ? json.relays[pub.toLowerCase()] : [];
    return { pubkeyHex: pub.toLowerCase(), nip05: trimmed, relays };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
