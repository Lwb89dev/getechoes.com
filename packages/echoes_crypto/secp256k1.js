/**
 * Zero-dependency secp256k1, BIP-340 Schnorr, ECDH, SHA-256, HMAC-SHA256,
 * and Bech32 implementation using BigInt + WebCrypto SubtleCrypto.
 *
 * Not independently audited, and BigInt arithmetic is not constant-time. It only ever
 * handles ephemeral NIP-46 client keys and Formstr view keys, never an account key.
 */

import { bytesToHex, hexToBytes, randomBytes } from '../echoes_core/ids.js';

export const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
export const SECP256K1_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const SQRT_EXP = (SECP256K1_P + 1n) >> 2n;

export function mod(a, b = SECP256K1_P) {
  const r = a % b;
  return r >= 0n ? r : r + b;
}

export function modPow(base, exp, modulus = SECP256K1_P) {
  let result = 1n;
  let b = mod(base, modulus);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

export function modInv(a, modulus = SECP256K1_P) {
  // Extended Euclidean algorithm
  let t = 0n;
  let newT = 1n;
  let r = modulus;
  let newR = mod(a, modulus);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) throw new Error('Element not invertible');
  return t < 0n ? t + modulus : t;
}

export function bytesToBigInt(bytes) {
  let n = 0n;
  for (let i = 0; i < bytes.length; i++) {
    n = (n << 8n) | BigInt(bytes[i]);
  }
  return n;
}

export function bigIntToBytes32(n) {
  if (n < 0n) throw new Error('Negative BigInt');
  const hex = n.toString(16).padStart(64, '0');
  if (hex.length > 64) throw new Error('BigInt exceeds 32 bytes');
  return hexToBytes(hex);
}

// Jacobian projective point representation { x, y, z }; infinity has z === 0n
const INFINITY = Object.freeze({ x: 0n, y: 1n, z: 0n });
const G_JACOBIAN = Object.freeze({ x: SECP256K1_GX, y: SECP256K1_GY, z: 1n });

function pointDouble(p) {
  if (p.z === 0n || p.y === 0n) return INFINITY;
  const { x, y, z } = p;
  const y2 = mod(y * y);
  const s = mod(4n * x * y2);
  const m = mod(3n * x * x);
  const nx = mod(m * m - 2n * s);
  const ny = mod(m * (s - nx) - 8n * y2 * y2);
  const nz = mod(2n * y * z);
  return { x: nx, y: ny, z: nz };
}

function pointAdd(p, q) {
  if (p.z === 0n) return q;
  if (q.z === 0n) return p;
  const z1z1 = mod(p.z * p.z);
  const z2z2 = mod(q.z * q.z);
  const u1 = mod(p.x * z2z2);
  const u2 = mod(q.x * z1z1);
  const s1 = mod(p.y * q.z * z2z2);
  const s2 = mod(q.y * p.z * z1z1);
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  if (h === 0n) {
    return r === 0n ? pointDouble(p) : INFINITY;
  }
  const hh = mod(h * h);
  const hhh = mod(h * hh);
  const v = mod(u1 * hh);
  const nx = mod(r * r - hhh - 2n * v);
  const ny = mod(r * (v - nx) - s1 * hhh);
  const nz = mod(h * p.z * q.z);
  return { x: nx, y: ny, z: nz };
}

function toAffine(p) {
  if (p.z === 0n) return null;
  if (p.z === 1n) return { x: p.x, y: p.y };
  const zInv = modInv(p.z, SECP256K1_P);
  const zInv2 = mod(zInv * zInv);
  const zInv3 = mod(zInv2 * zInv);
  return { x: mod(p.x * zInv2), y: mod(p.y * zInv3) };
}

function pointMultiply(point, scalar) {
  let k = mod(scalar, SECP256K1_N);
  if (k === 0n) return INFINITY;
  let result = INFINITY;
  let addend = point;
  while (k > 0n) {
    if (k & 1n) result = pointAdd(result, addend);
    addend = pointDouble(addend);
    k >>= 1n;
  }
  return result;
}

export function liftX(x) {
  if (x < 0n || x >= SECP256K1_P) return null;
  const c = mod(modPow(x, 3n, SECP256K1_P) + 7n, SECP256K1_P);
  const y = modPow(c, SQRT_EXP, SECP256K1_P);
  if (mod(y * y) !== c) return null;
  return { x, y: (y & 1n) === 0n ? y : SECP256K1_P - y, z: 1n };
}

export function parsePublicKeyPoint(pubHex) {
  if (typeof pubHex !== 'string') throw new Error('Invalid public key');
  const clean = pubHex.trim().toLowerCase();
  if (/^[0-9a-f]{64}$/.test(clean)) {
    const x = BigInt('0x' + clean);
    const pt = liftX(x);
    if (!pt) throw new Error('Public key x-coordinate not on secp256k1 curve');
    return pt;
  }
  if (/^(02|03)[0-9a-f]{64}$/.test(clean)) {
    const x = BigInt('0x' + clean.slice(2));
    const pt = liftX(x);
    if (!pt) throw new Error('Compressed public key not on secp256k1 curve');
    const wantOdd = clean.startsWith('03');
    const y = wantOdd ? ((pt.y & 1n) === 1n ? pt.y : SECP256K1_P - pt.y) : pt.y;
    return { x, y, z: 1n };
  }
  throw new Error('Invalid public key format');
}

export function validatePrivateKey(privHex) {
  if (typeof privHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(privHex)) {
    throw new Error('Invalid private key hex');
  }
  const d = BigInt('0x' + privHex);
  if (d <= 0n || d >= SECP256K1_N) {
    throw new Error('Private key out of curve order range');
  }
  return d;
}

export function generateEphemeralKeyPair() {
  for (let i = 0; i < 64; i++) {
    const privBytes = randomBytes(32);
    const d = bytesToBigInt(privBytes);
    if (d > 0n && d < SECP256K1_N) {
      const privateKeyHex = bytesToHex(privBytes);
      const publicKeyHex = getPublicKeyHex(privateKeyHex);
      return { privateKeyHex, publicKeyHex };
    }
  }
  throw new Error('Failed to generate valid secp256k1 keypair');
}

export function getPublicKeyHex(privHex) {
  const d = validatePrivateKey(privHex);
  const pt = toAffine(pointMultiply(G_JACOBIAN, d));
  if (!pt) throw new Error('Point at infinity');
  return pt.x.toString(16).padStart(64, '0');
}

/**
 * secp256k1 ECDH returning the 32-byte shared X coordinate (used by NIP-44 v2).
 */
export function computeSharedSecretX(privHex, pubHex) {
  const d = validatePrivateKey(privHex);
  const pubPt = parsePublicKeyPoint(pubHex);
  const shared = toAffine(pointMultiply(pubPt, d));
  if (!shared) throw new Error('ECDH resulted in point at infinity');
  return bigIntToBytes32(shared.x);
}

export async function sha256(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  const buf = await globalThis.crypto.subtle.digest('SHA-256', data);
  return new Uint8Array(buf);
}

export async function hmacSha256(keyBytes, dataBytes) {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, dataBytes);
  return new Uint8Array(sig);
}

export function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

const tagHashCache = new Map();

async function taggedHash(tag, ...parts) {
  let tagHash = tagHashCache.get(tag);
  if (!tagHash) {
    tagHash = await sha256(new TextEncoder().encode(tag));
    tagHashCache.set(tag, tagHash);
  }
  return sha256(concatBytes(tagHash, tagHash, ...parts));
}

/**
 * BIP-340 Schnorr signature (64-byte Uint8Array -> 128-char lowercase hex).
 */
export async function schnorrSign(msgHashBytes, privHex, auxRand = randomBytes(32)) {
  if (!(msgHashBytes instanceof Uint8Array) || msgHashBytes.length !== 32) {
    throw new Error('Message hash must be 32 bytes');
  }
  const d0 = validatePrivateKey(privHex);
  const P = toAffine(pointMultiply(G_JACOBIAN, d0));
  if (!P) throw new Error('Invalid signing key');
  const d = (P.y & 1n) === 0n ? d0 : SECP256K1_N - d0;
  const pxBytes = bigIntToBytes32(P.x);
  const dBytes = bigIntToBytes32(d);

  const auxHash = await taggedHash('BIP0340/aux', auxRand);
  const t = new Uint8Array(32);
  for (let i = 0; i < 32; i++) t[i] = dBytes[i] ^ auxHash[i];

  const rand = await taggedHash('BIP0340/nonce', t, pxBytes, msgHashBytes);
  const k0 = mod(bytesToBigInt(rand), SECP256K1_N);
  if (k0 === 0n) throw new Error('Nonce generation failed (k0 == 0)');

  const R = toAffine(pointMultiply(G_JACOBIAN, k0));
  if (!R) throw new Error('Invalid R point');
  const k = (R.y & 1n) === 0n ? k0 : SECP256K1_N - k0;
  const rxBytes = bigIntToBytes32(R.x);

  const eHash = await taggedHash('BIP0340/challenge', rxBytes, pxBytes, msgHashBytes);
  const e = mod(bytesToBigInt(eHash), SECP256K1_N);
  const s = mod(k + e * d, SECP256K1_N);
  return bytesToHex(concatBytes(rxBytes, bigIntToBytes32(s)));
}

/**
 * BIP-340 Schnorr signature verification.
 */
export async function schnorrVerify(sigHex, msgHashBytes, pubHex) {
  try {
    if (typeof sigHex !== 'string' || !/^[0-9a-fA-F]{128}$/.test(sigHex)) return false;
    if (typeof pubHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(pubHex)) return false;
    if (!(msgHashBytes instanceof Uint8Array) || msgHashBytes.length !== 32) return false;

    const px = BigInt('0x' + pubHex);
    const P = liftX(px);
    if (!P) return false;

    const r = BigInt('0x' + sigHex.slice(0, 64));
    const s = BigInt('0x' + sigHex.slice(64));
    if (r >= SECP256K1_P || s >= SECP256K1_N) return false;

    const rxBytes = hexToBytes(sigHex.slice(0, 64));
    const pxBytes = hexToBytes(pubHex);
    const eHash = await taggedHash('BIP0340/challenge', rxBytes, pxBytes, msgHashBytes);
    const e = mod(bytesToBigInt(eHash), SECP256K1_N);

    // R = s*G - e*P = s*G + (N - e)*P
    const sG = pointMultiply(G_JACOBIAN, s);
    const negEP = pointMultiply(P, SECP256K1_N - e);
    const R = toAffine(pointAdd(sG, negEP));
    if (!R) return false;
    if ((R.y & 1n) !== 0n) return false;
    return R.x === r;
  } catch {
    return false;
  }
}

// ---------- Bech32 (BIP-173) for npub / Formstr per-event viewKey ----------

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

export function bech32Encode(hrp, bytes) {
  const words = convertBits(bytes, 8, 5, true);
  if (!words) throw new Error('Bech32 bit conversion failed');
  const polymod = bech32Polymod([...bech32HrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((polymod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => BECH32_CHARSET[w]).join('')}`;
}

export function bech32Decode(str) {
  if (typeof str !== 'string' || str.length < 8 || str.length > 1024) {
    throw new Error('Invalid bech32 length');
  }
  if (str !== str.toLowerCase() && str !== str.toUpperCase()) {
    throw new Error('Mixed case bech32');
  }
  const lower = str.toLowerCase();
  const sep = lower.lastIndexOf('1');
  if (sep < 1 || sep + 7 > lower.length) throw new Error('Invalid bech32 separator');
  const hrp = lower.slice(0, sep);
  const data = [];
  for (let i = sep + 1; i < lower.length; i++) {
    const idx = BECH32_CHARSET.indexOf(lower[i]);
    if (idx === -1) throw new Error('Invalid bech32 character');
    data.push(idx);
  }
  if (bech32Polymod([...bech32HrpExpand(hrp), ...data]) !== 1) {
    throw new Error('Invalid bech32 checksum');
  }
  const words = data.slice(0, -6);
  const bytes = convertBits(words, 5, 8, false);
  if (!bytes) throw new Error('Invalid bech32 padding');
  return { hrp, bytes: new Uint8Array(bytes) };
}

export function npubEncode(pubkeyHex) {
  if (!/^[0-9a-fA-F]{64}$/.test(pubkeyHex)) throw new Error('Invalid hex pubkey');
  return bech32Encode('npub', hexToBytes(pubkeyHex.toLowerCase()));
}

export function npubDecode(npub) {
  const { hrp, bytes } = bech32Decode(npub.trim());
  if (hrp !== 'npub' || bytes.length !== 32) throw new Error('Invalid npub');
  return bytesToHex(bytes);
}

/**
 * Used ONLY for Formstr per-event viewKey interoperability (kind: 32123 / 32678)
 * and testkit fixtures — NEVER for user account authentication.
 */
export function formstrViewKeyEncode(keyHex) {
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error('Invalid viewKey hex');
  return bech32Encode('nsec', hexToBytes(keyHex.toLowerCase()));
}

export function formstrViewKeyDecode(viewKeyBech32) {
  const { hrp, bytes } = bech32Decode(viewKeyBech32.trim());
  if (hrp !== 'nsec' || bytes.length !== 32) throw new Error('Invalid Formstr viewKey');
  return bytesToHex(bytes);
}
