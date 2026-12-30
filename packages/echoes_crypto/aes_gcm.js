/**
 * WebCrypto PBKDF2-HMAC-SHA256 (210,000 iterations) + AES-256-GCM.
 * Wire-compatible with:
 * - Astraea `.ics.json` encrypted exports
 * - Echoes Notes `.json` encrypted exports
 * - Echoes Notes local at-rest encryption (verifier: 'echoes-note-encryption-verifier')
 * - Echoes Notes encrypted attachment blobs (wire format: ciphertext || mac(16B))
 */

import { bytesToHex, randomBytes } from '../echoes_core/ids.js';
import { base64Decode, base64Encode } from './nip44.js';
import { concatBytes, sha256 } from './secp256k1.js';

export const PBKDF2_ITERATIONS = 210_000;
export const SALT_BYTES = 16;
export const GCM_NONCE_BYTES = 12;
export const GCM_TAG_BYTES = 16;
export const NOTE_ENCRYPTION_VERIFIER = 'echoes-note-encryption-verifier';

export async function derivePasswordKey(password, saltBytes, iterations = PBKDF2_ITERATIONS) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must not be empty');
  }
  const baseKey = await globalThis.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function importRawAesKey(keyBytes) {
  if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== 32) {
    throw new Error('AES-256 key must be 32 bytes');
  }
  return globalThis.crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts UTF-8 string with a CryptoKey (AES-256-GCM) returning split
 * `{ ciphertext, nonce, mac }` base64 fields matching Dart `package:cryptography` SecretBox.
 */
export async function aesGcmEncryptBox(cryptoKey, plaintext) {
  const nonce = randomBytes(GCM_NONCE_BYTES);
  const data = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : plaintext;
  const combinedBuf = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 },
    cryptoKey,
    data
  );
  const combined = new Uint8Array(combinedBuf);
  const ciphertext = combined.subarray(0, combined.length - GCM_TAG_BYTES);
  const mac = combined.subarray(combined.length - GCM_TAG_BYTES);
  return {
    ciphertext: base64Encode(ciphertext),
    nonce: base64Encode(nonce),
    mac: base64Encode(mac),
  };
}

export async function aesGcmDecryptBox(cryptoKey, box) {
  if (!box || typeof box.ciphertext !== 'string' || typeof box.nonce !== 'string' || typeof box.mac !== 'string') {
    throw new Error('Malformed encrypted box');
  }
  const nonce = base64Decode(box.nonce);
  const mac = base64Decode(box.mac);
  const ciphertext = base64Decode(box.ciphertext);
  if (nonce.length !== GCM_NONCE_BYTES || mac.length !== GCM_TAG_BYTES) {
    throw new Error('Invalid AES-GCM nonce or MAC length');
  }
  const combined = concatBytes(ciphertext, mac);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 },
    cryptoKey,
    combined
  );
  return new Uint8Array(plainBuf);
}

/**
 * Encrypts a string payload into the upstream v1 password-protected export envelope
 * (used by both Astraea `.ics.json` and Echoes Notes `.json`).
 */
export async function encryptExportEnvelope(plaintext, password, exportedAt = new Date().toISOString()) {
  const salt = randomBytes(SALT_BYTES);
  const key = await derivePasswordKey(password, salt);
  const box = await aesGcmEncryptBox(key, plaintext);
  return {
    version: 1,
    exportedAt,
    encrypted: true,
    salt: base64Encode(salt),
    ciphertext: box.ciphertext,
    nonce: box.nonce,
    mac: box.mac,
  };
}

export async function decryptExportEnvelope(envelope, password) {
  if (!envelope || envelope.version !== 1 || envelope.encrypted !== true) {
    throw new Error('Unsupported export envelope');
  }
  if (
    typeof envelope.salt !== 'string' ||
    typeof envelope.ciphertext !== 'string' ||
    typeof envelope.nonce !== 'string' ||
    typeof envelope.mac !== 'string'
  ) {
    throw new Error('Malformed encrypted export fields');
  }
  const salt = base64Decode(envelope.salt);
  const nonce = base64Decode(envelope.nonce);
  const mac = base64Decode(envelope.mac);
  if (salt.length !== SALT_BYTES || nonce.length !== GCM_NONCE_BYTES || mac.length !== GCM_TAG_BYTES) {
    throw new Error('Invalid export cryptographic parameter lengths');
  }
  // Validate ciphertext base64 before running 210k PBKDF2
  base64Decode(envelope.ciphertext);
  const key = await derivePasswordKey(password, salt);
  const plainBytes = await aesGcmDecryptBox(key, envelope);
  return new TextDecoder('utf-8', { fatal: true }).decode(plainBytes);
}

/**
 * Encrypts raw attachment bytes for Blossom / NIP-96 upload (Echoes Notes format).
 * Wire blob is `ciphertext || mac(16B)`; `sha256OfEncrypted` is SHA-256 of that blob.
 */
export async function encryptAttachmentBytes(plainBytes) {
  const rawKey = randomBytes(32);
  const nonce = randomBytes(GCM_NONCE_BYTES);
  const cryptoKey = await importRawAesKey(rawKey);
  const encryptedBuf = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 },
    cryptoKey,
    plainBytes
  );
  const encryptedBytes = new Uint8Array(encryptedBuf);
  const digest = await sha256(encryptedBytes);
  return {
    encryptedBytes,
    decryptionKeyBase64: base64Encode(rawKey),
    decryptionNonceBase64: base64Encode(nonce),
    encryptionAlgorithm: 'aes-gcm',
    sizeBytes: encryptedBytes.length,
    sha256OfEncrypted: bytesToHex(digest),
  };
}

/**
 * Verifies SHA-256 of encrypted blob BEFORE decrypting (matching Echoes Notes security contract).
 */
export async function decryptAttachmentBytes(encryptedBytes, meta) {
  if (!meta || meta.encryptionAlgorithm !== 'aes-gcm') {
    throw new Error('Unsupported attachment encryption algorithm');
  }
  const actualHash = bytesToHex(await sha256(encryptedBytes));
  if (!meta.sha256OfEncrypted || actualHash !== meta.sha256OfEncrypted.toLowerCase()) {
    throw new Error('Attachment integrity check failed (SHA-256 mismatch)');
  }
  const rawKey = base64Decode(meta.decryptionKeyBase64);
  const nonce = base64Decode(meta.decryptionNonceBase64);
  if (rawKey.length !== 32 || nonce.length !== GCM_NONCE_BYTES) {
    throw new Error('Invalid attachment key or nonce length');
  }
  const cryptoKey = await importRawAesKey(rawKey);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 },
    cryptoKey,
    encryptedBytes
  );
  return new Uint8Array(plainBuf);
}
