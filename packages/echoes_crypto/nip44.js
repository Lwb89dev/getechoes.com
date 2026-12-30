/**
 * NIP-44 v2 Encryption / Decryption (exact spec + verified against official
 * paulmillr nip44.vectors.json and upstream Astraea/Kairos/Echoes lib/utils/nip44.dart).
 */

import { randomBytes } from '../echoes_core/ids.js';
import { chacha20Xor } from './chacha20.js';
import { computeSharedSecretX, concatBytes, hmacSha256 } from './secp256k1.js';

const NIP44_VERSION = 2;
const NIP44_SALT = new TextEncoder().encode('nip44-v2');
const MIN_PLAINTEXT_SIZE = 1;
const MAX_PLAINTEXT_SIZE = 65535;
const MIN_BASE64_LENGTH = 132;
const MAX_BASE64_LENGTH = 87472;

export function base64Encode(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64Decode(b64) {
  if (typeof b64 !== 'string' || b64.length === 0) {
    throw new Error('Empty base64 input');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new Error('Invalid base64 encoding');
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function constantTimeEquals(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function calcPaddedLen(unpaddedLen) {
  if (!Number.isInteger(unpaddedLen) || unpaddedLen < MIN_PLAINTEXT_SIZE) {
    throw new Error(`Invalid plaintext length: ${unpaddedLen}`);
  }
  if (unpaddedLen <= 32) return 32;
  const nextPower = 1 << (Math.floor(Math.log2(unpaddedLen - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower >>> 3;
  return chunk * (Math.floor((unpaddedLen - 1) / chunk) + 1);
}

export function pad(plaintext) {
  const unpadded = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : plaintext;
  const len = unpadded.length;
  if (len < MIN_PLAINTEXT_SIZE || len > MAX_PLAINTEXT_SIZE) {
    throw new Error(`Invalid plaintext length: ${len}`);
  }
  const paddedLen = calcPaddedLen(len);
  const out = new Uint8Array(2 + paddedLen);
  out[0] = (len >>> 8) & 0xff;
  out[1] = len & 0xff;
  out.set(unpadded, 2);
  return out;
}

export function unpad(padded) {
  if (!(padded instanceof Uint8Array) || padded.length < 34) {
    throw new Error('Invalid padded length');
  }
  const unpaddedLen = (padded[0] << 8) | padded[1];
  if (
    unpaddedLen < MIN_PLAINTEXT_SIZE ||
    unpaddedLen > MAX_PLAINTEXT_SIZE ||
    padded.length !== 2 + calcPaddedLen(unpaddedLen)
  ) {
    throw new Error('Invalid padding');
  }
  const unpadded = padded.subarray(2, 2 + unpaddedLen);
  return new TextDecoder('utf-8', { fatal: true }).decode(unpadded);
}

export async function getConversationKey(privHex, pubHex) {
  const sharedX = computeSharedSecretX(privHex, pubHex);
  return hmacSha256(NIP44_SALT, sharedX);
}

export async function getMessageKeys(conversationKey, nonce) {
  if (!(conversationKey instanceof Uint8Array) || conversationKey.length !== 32) {
    throw new Error('Invalid conversation_key length');
  }
  if (!(nonce instanceof Uint8Array) || nonce.length !== 32) {
    throw new Error('Invalid nonce length');
  }
  // HKDF-Expand for 76 bytes = 3 SHA-256 blocks (32 + 32 + 12)
  const t1 = await hmacSha256(conversationKey, concatBytes(nonce, new Uint8Array([1])));
  const t2 = await hmacSha256(conversationKey, concatBytes(t1, nonce, new Uint8Array([2])));
  const t3 = await hmacSha256(conversationKey, concatBytes(t2, nonce, new Uint8Array([3])));
  const okm = concatBytes(t1, t2, t3.subarray(0, 12));
  return {
    chachaKey: okm.subarray(0, 32),
    chachaNonce: okm.subarray(32, 44),
    hmacKey: okm.subarray(44, 76),
  };
}

export async function encryptWithConversationKey(plaintext, conversationKey, nonce = randomBytes(32)) {
  const { chachaKey, chachaNonce, hmacKey } = await getMessageKeys(conversationKey, nonce);
  const padded = pad(plaintext);
  const ciphertext = chacha20Xor(chachaKey, chachaNonce, padded, 0);
  const mac = await hmacSha256(hmacKey, concatBytes(nonce, ciphertext));
  const payload = concatBytes(new Uint8Array([NIP44_VERSION]), nonce, ciphertext, mac);
  return base64Encode(payload);
}

function decodePayload(payloadBase64) {
  if (typeof payloadBase64 !== 'string') throw new Error('Invalid payload type');
  if (payloadBase64.length === 0 || payloadBase64.startsWith('#')) {
    throw new Error('Unsupported NIP-44 payload version');
  }
  if (payloadBase64.length < MIN_BASE64_LENGTH || payloadBase64.length > MAX_BASE64_LENGTH) {
    throw new Error(`Invalid NIP-44 payload size: ${payloadBase64.length}`);
  }
  const data = base64Decode(payloadBase64);
  if (data.length < 99 || data.length > 65603) {
    throw new Error(`Invalid decoded NIP-44 data size: ${data.length}`);
  }
  if (data[0] !== NIP44_VERSION) {
    throw new Error(`Unknown NIP-44 version: ${data[0]}`);
  }
  const nonce = data.subarray(1, 33);
  const ciphertext = data.subarray(33, data.length - 32);
  const mac = data.subarray(data.length - 32);
  return { nonce, ciphertext, mac };
}

export async function decryptWithConversationKey(payloadBase64, conversationKey) {
  const { nonce, ciphertext, mac } = decodePayload(payloadBase64);
  const { chachaKey, chachaNonce, hmacKey } = await getMessageKeys(conversationKey, nonce);
  const expectedMac = await hmacSha256(hmacKey, concatBytes(nonce, ciphertext));
  if (!constantTimeEquals(mac, expectedMac)) {
    throw new Error('Invalid NIP-44 MAC');
  }
  const padded = chacha20Xor(chachaKey, chachaNonce, ciphertext, 0);
  return unpad(padded);
}

export async function nip44Encrypt(plaintext, privHex, recipientPubHex, nonce = randomBytes(32)) {
  const convKey = await getConversationKey(privHex, recipientPubHex);
  return encryptWithConversationKey(plaintext, convKey, nonce);
}

export async function nip44Decrypt(payloadBase64, privHex, senderPubHex) {
  const convKey = await getConversationKey(privHex, senderPubHex);
  return decryptWithConversationKey(payloadBase64, convKey);
}
