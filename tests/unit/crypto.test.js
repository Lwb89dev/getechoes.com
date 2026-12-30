import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  calcPaddedLen,
  getConversationKey,
  getMessageKeys,
  encryptWithConversationKey,
  decryptWithConversationKey,
  nip44Encrypt,
  nip44Decrypt,
  generateEphemeralKeyPair,
  schnorrSign,
  schnorrVerify,
  sha256,
  npubEncode,
  npubDecode,
  encryptExportEnvelope,
  decryptExportEnvelope,
  encryptAttachmentBytes,
  decryptAttachmentBytes,
  generateQrMatrix,
} from '../../packages/echoes_crypto/index.js';
import { bytesToHex, hexToBytes, normalizeSecureRelayUrl, isPrivateOrLoopbackHost } from '../../packages/echoes_core/index.js';

const vectors = JSON.parse(
  fs.readFileSync(new URL('../fixtures/nip44.vectors.json', import.meta.url), 'utf8')
).v2;

test('NIP-44 v2 official spec: calc_padded_len', () => {
  for (const [unpadded, expected] of vectors.valid.calc_padded_len) {
    assert.equal(calcPaddedLen(unpadded), expected);
  }
});

test('NIP-44 v2 official spec: valid get_conversation_key', async () => {
  for (const v of vectors.valid.get_conversation_key) {
    const key = await getConversationKey(v.sec1, v.pub2);
    assert.equal(bytesToHex(key), v.conversation_key);
  }
});

test('NIP-44 v2 official spec: invalid get_conversation_key', async () => {
  for (const v of vectors.invalid.get_conversation_key) {
    await assert.rejects(() => getConversationKey(v.sec1, v.pub2), `Expected rejection for ${v.note}`);
  }
});

test('NIP-44 v2 official spec: valid encrypt & decrypt', async () => {
  const { getPublicKeyHex } = await import('../../packages/echoes_crypto/secp256k1.js');
  for (const v of vectors.valid.encrypt_decrypt) {
    const convKey = await getConversationKey(v.sec1, getPublicKeyHex(v.sec2));
    assert.equal(bytesToHex(convKey), v.conversation_key);
    const enc = await encryptWithConversationKey(v.plaintext, convKey, hexToBytes(v.nonce));
    assert.equal(enc, v.ciphertext);
    const dec = await decryptWithConversationKey(v.ciphertext, convKey);
    assert.equal(dec, v.plaintext);
  }
});

test('NIP-44 v2 official spec: invalid decrypt rejected', async () => {
  for (const v of vectors.invalid.decrypt) {
    const convKey = hexToBytes(v.conversation_key);
    await assert.rejects(() => decryptWithConversationKey(v.payload, convKey), `Expected reject for ${v.note}`);
  }
});

test('NIP-44 v2 self-encryption roundtrip', async () => {
  const kp = generateEphemeralKeyPair();
  const payload = JSON.stringify({ id: 'abc', title: 'Secret note 🔒', body: 'Hello Echoes!' });
  const ct = await nip44Encrypt(payload, kp.privateKeyHex, kp.publicKeyHex);
  const pt = await nip44Decrypt(ct, kp.privateKeyHex, kp.publicKeyHex);
  assert.equal(pt, payload);
});

test('BIP-340 Schnorr official vector #0 + sign/verify + tamper rejection + bech32 npub', async () => {
  const { getPublicKeyHex } = await import('../../packages/echoes_crypto/secp256k1.js');
  const vecSec = '0000000000000000000000000000000000000000000000000000000000000003';
  const vecPub = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';
  const vecAux = hexToBytes('0000000000000000000000000000000000000000000000000000000000000000');
  const vecMsg = hexToBytes('0000000000000000000000000000000000000000000000000000000000000000');
  const vecSig =
    'e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca8215' +
    '25f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0';
  assert.equal(getPublicKeyHex(vecSec), vecPub);
  assert.equal(await schnorrSign(vecMsg, vecSec, vecAux), vecSig);
  assert.equal(await schnorrVerify(vecSig, vecMsg, vecPub), true);

  const kp = generateEphemeralKeyPair();
  const msgHash = await sha256('echoes-web-test-message');
  const sig = await schnorrSign(msgHash, kp.privateKeyHex);
  assert.equal(await schnorrVerify(sig, msgHash, kp.publicKeyHex), true);

  const tampered = await sha256('echoes-web-tampered');
  assert.equal(await schnorrVerify(sig, tampered, kp.publicKeyHex), false);

  const npub = npubEncode(kp.publicKeyHex);
  assert.ok(npub.startsWith('npub1'));
  assert.equal(npubDecode(npub), kp.publicKeyHex);
});

test('PBKDF2 + AES-256-GCM export envelope & attachment integrity', async () => {
  const env = await encryptExportEnvelope('BEGIN:VCALENDAR\r\nEND:VCALENDAR', 'strong-passphrase-123');
  assert.equal(env.version, 1);
  assert.equal(env.encrypted, true);
  assert.equal(await decryptExportEnvelope(env, 'strong-passphrase-123'), 'BEGIN:VCALENDAR\r\nEND:VCALENDAR');
  await assert.rejects(() => decryptExportEnvelope(env, 'wrong-password'));

  const plain = new TextEncoder().encode('fake-png-bytes-1234567890');
  const enc = await encryptAttachmentBytes(plain);
  const dec = await decryptAttachmentBytes(enc.encryptedBytes, enc);
  assert.deepEqual(dec, plain);

  const corrupted = new Uint8Array(enc.encryptedBytes);
  corrupted[0] ^= 0xff;
  await assert.rejects(() => decryptAttachmentBytes(corrupted, enc), /integrity/i);
});

test('Relay URL hardening matches Kairos security contract', () => {
  assert.equal(normalizeSecureRelayUrl('wss://relay.damus.io/'), 'wss://relay.damus.io');
  assert.equal(normalizeSecureRelayUrl('WSS://NOS.LOL:443/path/'), 'wss://nos.lol/path');
  assert.equal(normalizeSecureRelayUrl('ws://relay.damus.io'), null); // public ws:// refused
  assert.equal(normalizeSecureRelayUrl('ws://127.0.0.1:8080'), 'ws://127.0.0.1:8080');
  assert.equal(normalizeSecureRelayUrl('ws://localhost:7777'), 'ws://localhost:7777');
  assert.equal(normalizeSecureRelayUrl('ws://192.168.1.50:4848'), 'ws://192.168.1.50:4848');
  assert.equal(normalizeSecureRelayUrl('ws://100.64.0.5:8080'), 'ws://100.64.0.5:8080');
  assert.equal(normalizeSecureRelayUrl('wss://user:pass@nos.lol'), null);
  assert.equal(normalizeSecureRelayUrl('wss://nos.lol/#frag'), null);
  assert.equal(normalizeSecureRelayUrl('wss://nos.lol\x00/bad'), null);
  assert.equal(isPrivateOrLoopbackHost('::ffff:192.168.1.1'), true);
  assert.equal(isPrivateOrLoopbackHost('::ffff:8.8.8.8'), false);
  assert.equal(isPrivateOrLoopbackHost('0x7f000001'), true);
  assert.equal(isPrivateOrLoopbackHost('localhost.'), true);
});

test('QR matrix generator produces valid square matrix for nostrconnect URI', () => {
  const uri = 'nostrconnect://' + 'a'.repeat(64) + '?relay=wss%3A%2F%2Frelay.nsec.app&secret=abcdef123456&name=Echoes+Calendar';
  const m = generateQrMatrix(uri);
  assert.ok(m.length >= 21);
  assert.equal(m.length, m[0].length);
});

test('QR codes of version 7 and above draw the alignment patterns on the timing lines', () => {
  const secondPosition = { 7: 22, 8: 24, 9: 26, 10: 28, 11: 30, 12: 32, 13: 34, 14: 26 };
  const seen = new Set();
  for (let len = 140; len <= 455; len += 15) {
    const m = generateQrMatrix('a'.repeat(len));
    const version = (m.length - 17) / 4;
    seen.add(version);
    const p = secondPosition[version];
    for (const [r, c] of [[6, p], [p, 6]]) {
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          assert.equal(m[r + dr][c + dc], dark ? 1 : 0, `version ${version} at ${r + dr},${c + dc}`);
        }
      }
    }
  }
  assert.deepEqual([...seen], [7, 8, 9, 10, 11, 12, 13, 14]);
});
