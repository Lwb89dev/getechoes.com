/**
 * Pure IETF ChaCha20 (RFC 8439 / ChaCha7539): 32-byte key, 12-byte nonce, 32-bit counter.
 * Used exclusively by NIP-44 v2.
 */

function rotl32(v, n) {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
}

function readU32LE(buf, off) {
  return (
    buf[off] |
    (buf[off + 1] << 8) |
    (buf[off + 2] << 16) |
    (buf[off + 3] << 24)
  ) >>> 0;
}

function writeU32LE(buf, off, val) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

export function chacha20Block(key, counter, nonce) {
  const init = new Uint32Array(16);
  init[0] = 0x61707865; // "expa"
  init[1] = 0x3320646e; // "nd 3"
  init[2] = 0x79622d32; // "2-by"
  init[3] = 0x6b206574; // "te k"
  for (let i = 0; i < 8; i++) init[4 + i] = readU32LE(key, i * 4);
  init[12] = counter >>> 0;
  init[13] = readU32LE(nonce, 0);
  init[14] = readU32LE(nonce, 4);
  init[15] = readU32LE(nonce, 8);

  const state = new Uint32Array(init);
  for (let i = 0; i < 10; i++) {
    // Column rounds
    quarterRound(state, 0, 4, 8, 12);
    quarterRound(state, 1, 5, 9, 13);
    quarterRound(state, 2, 6, 10, 14);
    quarterRound(state, 3, 7, 11, 15);
    // Diagonal rounds
    quarterRound(state, 0, 5, 10, 15);
    quarterRound(state, 1, 6, 11, 12);
    quarterRound(state, 2, 7, 8, 13);
    quarterRound(state, 3, 4, 9, 14);
  }

  const out = new Uint8Array(64);
  for (let i = 0; i < 16; i++) {
    writeU32LE(out, i * 4, (state[i] + init[i]) >>> 0);
  }
  return out;
}

export function chacha20Xor(key, nonce, input, initialCounter = 0) {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new Error('ChaCha20 key must be 32 bytes');
  }
  if (!(nonce instanceof Uint8Array) || nonce.length !== 12) {
    throw new Error('ChaCha20 nonce must be 12 bytes');
  }
  const out = new Uint8Array(input.length);
  let counter = initialCounter >>> 0;
  for (let offset = 0; offset < input.length; offset += 64) {
    const block = chacha20Block(key, counter, nonce);
    counter = (counter + 1) >>> 0;
    const len = Math.min(64, input.length - offset);
    for (let i = 0; i < len; i++) {
      out[offset + i] = input[offset + i] ^ block[i];
    }
  }
  return out;
}
