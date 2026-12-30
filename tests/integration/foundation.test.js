import test from 'node:test';
import assert from 'node:assert/strict';
import { DiagnosticsLogger } from '../../packages/echoes_core/index.js';
import { RelayPool, isAuthenticNostrEvent } from '../../packages/echoes_nostr/index.js';
import { SignerManager, Nip07Signer, Nip46Signer, APP_MINIMAL_PERMS } from '../../packages/echoes_signer/index.js';
import { AccountStorage } from '../../packages/echoes_storage/index.js';
import { SyncEngine } from '../../packages/echoes_sync/index.js';
import {
  FakeNostrRelay,
  MockNip46Bunker,
  createTestIdentity,
  createMockNip07Window,
  signWithIdentity,
} from '../../packages/echoes_testkit/index.js';

test('NIP-07 signer enforces NIP-44 capability, detects rejection/lock, and rejects tampered events', async () => {
  const id = createTestIdentity();

  // Missing NIP-44 must fail with suggestNip46
  const noNip44Mgr = new SignerManager();
  await assert.rejects(
    () => noNip44Mgr.connect(new Nip07Signer({ win: createMockNip07Window(id, { supportNip44: false }) })),
    (err) => err.code === 'MISSING_NIP44' && err.suggestNip46 === true
  );

  // Locked extension fails with EXTENSION_LOCKED
  const lockedMgr = new SignerManager();
  await assert.rejects(
    () => lockedMgr.connect(new Nip07Signer({ win: createMockNip07Window(id, { locked: true }) })),
    (err) => err.code === 'EXTENSION_LOCKED'
  );

  // Valid NIP-07 with NIP-44 works end-to-end
  const mgr = new SignerManager();
  const pub = await mgr.connect(new Nip07Signer({ win: createMockNip07Window(id) }));
  assert.equal(pub, id.publicKeyHex);
  const ct = await mgr.nip44Encrypt(pub, '{"secret":"ok"}');
  assert.equal(await mgr.nip44Decrypt(pub, ct), '{"secret":"ok"}');
  const signed = await mgr.signEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [['d', 'test']], content: ct });
  assert.equal(await isAuthenticNostrEvent(signed, { expectedPubkey: pub, expectedKind: 30078 }), true);

  // Tampered signed event from rogue extension is rejected
  const rogueMgr = new SignerManager();
  await rogueMgr.connect(new Nip07Signer({ win: createMockNip07Window(id, { tamperSignedContent: true }) }));
  await assert.rejects(
    () => rogueMgr.signEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [['d', 't']], content: 'orig' }),
    (err) => err.code === 'SIGNER_MISMATCH'
  );
});

test('NIP-46 bunker:// and nostrconnect:// full live WebSocket RPC roundtrip + security checks', async () => {
  const relay = new FakeNostrRelay();
  const relayUrl = await relay.start();
  const user = createTestIdentity();
  const bunker = new MockNip46Bunker(user, relayUrl, { secret: 'one-time-secret' });
  bunker.start();

  try {
    // Wait briefly for bunker subscription to register on relay
    await new Promise((r) => setTimeout(r, 80));

    // 1. bunker:// connect, encrypt, decrypt, sign
    const signer = Nip46Signer.fromBunkerUri(bunker.bunkerUri, {
      perms: APP_MINIMAL_PERMS.calendar,
      timeoutMs: 5000,
    });
    const mgr = new SignerManager();
    const pub = await mgr.connect(signer);
    assert.equal(pub, user.publicKeyHex);

    // Single-use secret must be stripped on export
    const exported = signer.exportSession();
    assert.equal('secret' in exported, false);
    assert.equal(exported.userPubHex, user.publicKeyHex);

    const ct = await mgr.nip44Encrypt(pub, 'hello over nip46');
    assert.equal(await mgr.nip44Decrypt(pub, ct), 'hello over nip46');

    const signed = await mgr.signEvent({
      kind: 30078,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', 'epochs:123']],
      content: ct,
    });
    assert.equal(await isAuthenticNostrEvent(signed, { expectedPubkey: pub, expectedKind: 30078 }), true);
    await mgr.disconnect();

    // 2. nostrconnect:// QR flow
    const flow = Nip46Signer.createNostrConnect({
      relays: [relayUrl],
      appName: 'Echoes Calendar',
      perms: APP_MINIMAL_PERMS.calendar,
      timeoutMs: 5000,
    });
    assert.ok(flow.uri.startsWith('nostrconnect://'));
    const handshakePromise = flow.waitForHandshake();
    await new Promise((r) => setTimeout(r, 80));
    await bunker.approveNostrConnect(flow.uri);
    const qrPub = await handshakePromise;
    assert.equal(qrPub, user.publicKeyHex);
    await flow.signer.disconnect();

    // 3. Tampered NIP-46 sign_event response must be rejected
    bunker.tamperSign = true;
    const signer2 = Nip46Signer.fromBunkerUri(bunker.bunkerUri, { timeoutMs: 5000 });
    await signer2.connect();
    await assert.rejects(
      () => signer2.signEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'clean' }),
      (err) => err.code === 'SIGNER_MISMATCH'
    );
    await signer2.disconnect();
  } finally {
    bunker.stop();
    await relay.stop();
  }
});

test('RelayPool strict ACK vs partial coverage & forged event rejection', async () => {
  const r1 = new FakeNostrRelay();
  const r2 = new FakeNostrRelay({ rejectAll: true });
  const u1 = await r1.start();
  const u2 = await r2.start();
  const pool = new RelayPool();
  const id = createTestIdentity();

  try {
    const ev = await signWithIdentity(id, { kind: 30789, tags: [['d', 'checkmarks:1']], content: 'ok' });

    // Strict 'all' mode fails when r2 rejects
    const strictRes = await pool.publishEvent([u1, u2], ev, { mode: 'all' });
    assert.equal(strictRes.ok, false);
    assert.deepEqual(strictRes.accepted, [u1]);

    // Coverage 'any' mode succeeds when r1 accepts
    const anyRes = await pool.publishEvent([u1, u2], ev, { mode: 'any' });
    assert.equal(anyRes.ok, true);
    assert.equal(anyRes.accepted.length, 1);

    // Inject forged event with tampered content
    r1.injectRawEvent({ ...ev, id: 'f'.repeat(64), content: 'forged' });
    const { events } = await pool.fetchEvents([u1], { kinds: [30789], authors: [id.publicKeyHex] });
    const verified = [];
    for (const candidate of events) {
      if (await isAuthenticNostrEvent(candidate, { expectedPubkey: id.publicKeyHex, expectedKind: 30789 })) {
        verified.push(candidate);
      }
    }
    assert.equal(verified.length, 1);
    assert.equal(verified[0].id, ev.id);
  } finally {
    pool.closeAll();
    await r1.stop();
    await r2.stop();
  }
});

test('AccountStorage enforces account isolation and PBKDF2+AES-GCM lock/unlock', async () => {
  const acctA = createTestIdentity();
  const acctB = createTestIdentity();
  const storeA = await new AccountStorage('notes', acctA.publicKeyHex, { forceMemory: true }).open();
  const storeB = await new AccountStorage('notes', acctB.publicKeyHex, { forceMemory: true }).open();

  await storeA.putRecord('n1', { id: 'n1', title: 'Private A' });
  assert.equal((await storeB.getAllRecords()).length, 0);

  await storeA.enableEncryption('correct-horse-battery');
  storeA.lock();
  assert.equal(storeA.isLocked(), true);
  await assert.rejects(() => storeA.getAllRecords(), /locked/i);
  assert.equal(await storeA.unlock('wrong-password'), false);
  assert.equal(await storeA.unlock('correct-horse-battery'), true);
  const recs = await storeA.getAllRecords();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].title, 'Private A');

  await storeA.disableEncryption('correct-horse-battery');
  assert.equal(storeA.encryptionEnabled, false);
  await storeA.close();
  await storeB.close();
});

test('SyncEngine offline queue persists and drains on reconnect + DiagnosticsLogger redacts secrets', async () => {
  const acct = createTestIdentity();
  const storage = await new AccountStorage('tasks', acct.publicKeyHex, { forceMemory: true }).open();
  const signerMgr = new SignerManager();
  const logger = new DiagnosticsLogger('tasks');
  let online = false;
  let pushedIds = [];

  const engine = new SyncEngine({
    storage,
    signerManager: signerMgr,
    logger,
    processQueueItem: async (item) => {
      if (!online) throw new Error('Network offline');
      pushedIds.push(item.recordId);
      return { done: true };
    },
  });

  await engine.enqueue({ id: 't1', type: 'upsert', recordId: 't1', updatedAtMs: Date.now() });
  assert.equal((await storage.getAllQueueItems()).length, 1);

  await signerMgr.connect(new Nip07Signer({ win: createMockNip07Window(acct) }));
  const offlineRes = await engine.runSync({ force: true, relays: ['ws://127.0.0.1:9999'] });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.failed, 1);

  online = true;
  const onlineRes = await engine.runSync({ force: true, relays: ['ws://127.0.0.1:9999'] });
  assert.equal(onlineRes.ok, true);
  assert.deepEqual(pushedIds, ['t1']);
  assert.equal((await storage.getAllQueueItems()).length, 0);

  // Verify logger redaction
  logger.error('auth', 'Failed bunker://aaaa?secret=supersecret nsec1abcdef0123456789abcdef', {
    title: 'My Private Note Title',
    decryptionKeyBase64: 'AAAABBBB',
    status: 'failed',
  });
  const exported = logger.exportDiagnostics({ body: 'top secret' });
  assert.equal(exported.includes('supersecret'), false);
  assert.equal(exported.includes('nsec1abcdef'), false);
  assert.equal(exported.includes('My Private Note Title'), false);
  assert.equal(exported.includes('AAAABBBB'), false);
  assert.equal(exported.includes('top secret'), false);

  engine.dispose();
  await storage.close();
});
