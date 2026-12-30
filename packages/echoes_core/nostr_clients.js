/**
 * Curated Nostr web clients for opening user profiles (`npub1...` or hex `{pubkey}`).
 * Fire Wisp (firewisp.de) is the default first option; Primal (primal.net) is last
 * among built-in clients before Custom URL.
 *
 * Verified client URL formats:
 * - Fire Wisp: https://firewisp.de/p/{pubkey} (64-char lowercase hex)
 * - Amethyst Web: https://app.amethyst.social/#/p/{npub}
 * - Nostrich: https://nostrich.org/p/{npub}
 * - Primal: https://primal.net/p/{npub}
 */

import { requireHttpsUrl } from './relay_url.js';
import { bytesToHex, hexToBytes, isHex64 } from './ids.js';

export const NOSTR_PROFILE_CLIENTS = Object.freeze([
  { id: 'firewisp', label: 'Fire Wisp (firewisp.de)', template: 'https://firewisp.de/p/{pubkey}' },
  { id: 'nostrich', label: 'Nostrich (nostrich.org)', template: 'https://nostrich.org/p/{npub}' },
  { id: 'amethyst', label: 'Amethyst Web (app.amethyst.social)', template: 'https://app.amethyst.social/#/p/{npub}' },
  { id: 'njump', label: 'njump (njump.me — universal gateway)', template: 'https://njump.me/{npub}' },
  { id: 'jumble', label: 'Jumble (jumble.social)', template: 'https://jumble.social/users/{npub}' },
  { id: 'coracle', label: 'Coracle (coracle.social)', template: 'https://coracle.social/people/{npub}' },
  { id: 'snort', label: 'Snort (snort.social)', template: 'https://snort.social/p/{npub}' },
  { id: 'iris', label: 'Iris (iris.to)', template: 'https://iris.to/{npub}' },
  { id: 'nostrudel', label: 'noStrudel (nostrudel.ninja)', template: 'https://nostrudel.ninja/#/u/{npub}' },
  { id: 'yakihonne', label: 'YakiHonne (yakihonne.com)', template: 'https://yakihonne.com/profile/{npub}' },
  { id: 'primal', label: 'Primal (primal.net)', template: 'https://primal.net/p/{npub}' },
  { id: 'custom', label: 'Custom Nostr Webapp URL…', template: '' },
]);

export const DEFAULT_PROFILE_CLIENT_ID = 'firewisp';

// Minimal zero-dependency Bech32 codec for npub <-> hex pubkey conversion
// (avoids circular dependency between echoes_core and echoes_crypto).
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values) {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >>> i) & 1) chk ^= BECH32_GEN[i];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data, fromBits, toBits, pad) {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << toBits) - 1;
  const ret = [];
  for (const value of data) {
    if (value < 0 || value >> fromBits !== 0) return null;
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }
  return ret;
}

function decodeNpubSafe(npub) {
  if (typeof npub !== 'string') return null;
  const lower = npub.trim().toLowerCase();
  if (!lower.startsWith('npub1') || lower.length < 50 || lower.length > 90) return null;
  const data = [];
  for (let i = 5; i < lower.length; i++) {
    const idx = BECH32_CHARSET.indexOf(lower[i]);
    if (idx === -1) return null;
    data.push(idx);
  }
  if (bech32Polymod([...bech32HrpExpand('npub'), ...data]) !== 1) return null;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  if (!bytes || bytes.length !== 32) return null;
  return bytesToHex(new Uint8Array(bytes));
}

function encodeNpubSafe(pubkeyHex) {
  if (!isHex64(pubkeyHex?.toLowerCase())) return null;
  const words = convertBits(hexToBytes(pubkeyHex.toLowerCase()), 8, 5, true);
  if (!words) return null;
  const polymod = bech32Polymod([...bech32HrpExpand('npub'), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((polymod >>> (5 * (5 - i))) & 31);
  return `npub1${[...words, ...checksum].map((w) => BECH32_CHARSET[w]).join('')}`;
}

/**
 * Builds a validated HTTPS profile URL for `clientId`.
 * Accepts either an `npub1...` or a 64-char hex pubkey in `identifier`,
 * and automatically expands both `{npub}` and `{pubkey}` placeholders.
 */
export function buildProfileUrl(clientId, identifier, customTemplate = '') {
  if (typeof identifier !== 'string') return null;
  const trimmed = identifier.trim();
  let cleanNpub = null;
  let cleanPubkey = null;

  if (trimmed.toLowerCase().startsWith('npub1')) {
    cleanPubkey = decodeNpubSafe(trimmed);
    if (!cleanPubkey) return null;
    cleanNpub = trimmed.toLowerCase();
  } else if (isHex64(trimmed.toLowerCase())) {
    cleanPubkey = trimmed.toLowerCase();
    cleanNpub = encodeNpubSafe(cleanPubkey);
    if (!cleanNpub) return null;
  } else {
    return null;
  }

  let template;
  if (clientId === 'custom') {
    const raw = String(customTemplate || '').trim();
    if (!raw) return null;
    template =
      raw.includes('{npub}') || raw.includes('{pubkey}')
        ? raw
        : `${raw.replace(/\/+$/, '')}/{npub}`;
  } else {
    const found = NOSTR_PROFILE_CLIENTS.find((c) => c.id === clientId) || NOSTR_PROFILE_CLIENTS[0];
    template = found.template;
  }

  const candidate = template
    .replaceAll('{npub}', encodeURIComponent(cleanNpub))
    .replaceAll('{pubkey}', encodeURIComponent(cleanPubkey));
  return requireHttpsUrl(candidate);
}
