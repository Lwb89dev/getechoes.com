import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  sanitizeDisplayLabel,
  sanitizeHref,
  isSafeRasterImageMime,
  isValidOrigin,
  normalizeSecureRelayUrl,
} from '../../packages/echoes_core/index.js';
import { isAuthenticNostrEvent, hasAcceptableEventShape } from '../../packages/echoes_nostr/index.js';
import { SignerManager } from '../../packages/echoes_signer/index.js';
import { AccountStorage } from '../../packages/echoes_storage/index.js';
import { AttachmentService } from '../../integrations/echoes/attachments.js';
import { createTestIdentity, signWithIdentity } from '../../packages/echoes_testkit/index.js';

test('Security: forged signatures, mismatched IDs, oversized payloads, and future clock skew rejected', async () => {
  const id = createTestIdentity();
  const valid = await signWithIdentity(id, { kind: 30078, tags: [['d', 'x']], content: 'ok' });
  assert.equal(await isAuthenticNostrEvent(valid, { expectedPubkey: id.publicKeyHex, expectedKind: 30078 }), true);

  // Tampered content breaks ID check
  assert.equal(await isAuthenticNostrEvent({ ...valid, content: 'evil' }), false);

  // Wrong expected author rejected
  const other = createTestIdentity();
  assert.equal(await isAuthenticNostrEvent(valid, { expectedPubkey: other.publicKeyHex }), false);

  // Oversized content rejected pre-crypto
  assert.equal(hasAcceptableEventShape({ ...valid, content: 'a'.repeat(200_001) }), false);

  // Excessive tags rejected pre-crypto
  const makeTags = (length, value = '1') => Array.from({ length }, () => ['t', value]);
  assert.equal(hasAcceptableEventShape({ ...valid, tags: makeTags(256) }), true);
  assert.equal(hasAcceptableEventShape({ ...valid, tags: makeTags(257) }), false);
  // The aggregate size is bounded even when count and per-value limits are respected
  assert.equal(hasAcceptableEventShape({ ...valid, tags: makeTags(100, 'a'.repeat(1000)) }), false);

  // Future clock skew > 10m rejected
  const futureEv = await signWithIdentity(id, {
    kind: 30078,
    created_at: Math.floor(Date.now() / 1000) + 3600,
    tags: [['d', 'future']],
    content: 'hi',
  });
  assert.equal(await isAuthenticNostrEvent(futureEv, { maxFutureSkewSec: 600 }), false);
});

test('Security: malicious HTML, SVG, javascript: links, and bidi spoofing blocked', async () => {
  // Dangerous URL schemes rejected
  assert.equal(sanitizeHref('javascript:alert(1)'), null);
  assert.equal(sanitizeHref('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeHref('vbscript:msgbox(1)'), null);
  assert.equal(sanitizeHref('https://echoes.example/ok'), 'https://echoes.example/ok');
  assert.equal(sanitizeHref('echoes:note-123', { allowEchoesScheme: true }), 'echoes:note-123');
  assert.equal(sanitizeHref('echoes:note-123', { allowEchoesScheme: false }), null);

  // Display label strips RTL override & control chars
  const spoofed = 'Alice\u202Egpj.exe\u0000\n\t   Bob';
  const clean = sanitizeDisplayLabel(spoofed);
  assert.equal(clean.includes('\u202E'), false);
  assert.equal(clean.includes('\u0000'), false);
  assert.equal(clean, 'Alicegpj.exe Bob');

  // Active attachment MIME types (SVG, HTML, JS) strictly rejected
  assert.equal(isSafeRasterImageMime('image/svg+xml'), false);
  assert.equal(isSafeRasterImageMime('text/html'), false);
  assert.equal(isSafeRasterImageMime('application/javascript'), false);
  assert.equal(isSafeRasterImageMime('image/png'), true);
  assert.equal(isSafeRasterImageMime('image/webp'), true);

  const storage = await new AccountStorage('sec_att', null, { forceMemory: true }).open();
  const attSvc = new AttachmentService({ storage, signerManager: new SignerManager() });
  const svgBytes = new TextEncoder().encode('<svg onload="alert(1)"></svg>');
  await assert.rejects(
    () => attSvc.createLocalAttachment(svgBytes, { type: 'image', mimeType: 'image/svg+xml' }),
    /blocked|unsupported/i
  );
  await storage.close();
});

test('Security: SignerManager strictly rejects non-NIP07/NIP46 signers (zero raw nsec bypass)', async () => {
  const mgr = new SignerManager();
  await assert.rejects(
    () => mgr.connect({ type: 'nsec', probeCapabilities: async () => ({ nip44Encrypt: true, nip44Decrypt: true }) }),
    (err) => err.code === 'UNSUPPORTED_SIGNER'
  );
  await assert.rejects(
    () => mgr.connect({ type: 'raw_hex' }),
    (err) => err.code === 'UNSUPPORTED_SIGNER'
  );
});

test('Security: Origin & relay validation reject unsafe values + static code audit passes', () => {
  assert.equal(isValidOrigin('https://calendar.echoes.lwb.one'), true);
  assert.equal(isValidOrigin('javascript:alert(1)'), false);
  assert.equal(isValidOrigin('https://user:pass@echoes.lwb.one'), false);
  assert.equal(isValidOrigin('https://echoes.lwb.one/?q=secret'), false);
  assert.equal(normalizeSecureRelayUrl('ws://public.relay.example'), null);

  // Verify production source contains zero localStorage, zero innerHTML, zero testkit imports
  const root = path.resolve(new URL('../..', import.meta.url).pathname);
  const dirs = ['apps', 'packages/echoes_signer', 'packages/echoes_storage', 'integrations'];
  const walk = (d) => {
    const out = [];
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) out.push(...walk(p));
      else if (e.name.endsWith('.js')) out.push(p);
    }
    return out;
  };
  for (const dir of dirs) {
    for (const file of walk(path.join(root, dir))) {
      const raw = fs.readFileSync(file, 'utf8');
      const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.equal(/\blocalStorage\b/.test(codeOnly), false, `localStorage forbidden in ${file}`);
      assert.equal(/\.innerHTML\b/.test(codeOnly), false, `innerHTML forbidden in ${file}`);
      assert.equal(codeOnly.includes('echoes_testkit'), false, `echoes_testkit forbidden in ${file}`);
    }
  }
});
