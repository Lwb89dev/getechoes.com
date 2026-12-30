import test from 'node:test';
import assert from 'node:assert/strict';
import { SignerManager, restoreSavedSigner } from '../../packages/echoes_signer/index.js';
import { OriginSessionStore } from '../../packages/echoes_storage/index.js';
import { PULL_PROGRESS_INTERVAL_MS, SyncEngine } from '../../packages/echoes_sync/index.js';
import { createTestIdentity, createMockNip07Window } from '../../packages/echoes_testkit/index.js';

const openStore = (name) => new OriginSessionStore(name, { forceMemory: true }).open();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Saved NIP-07 session is restored when the extension injects window.nostr late', async () => {
  const id = createTestIdentity();
  const sessionStore = await openStore('restore_late');
  await sessionStore.setSession({ signerType: 'nip07', pubkeyHex: id.publicKeyHex });
  const signerManager = new SignerManager();
  const win = {};
  setTimeout(() => Object.assign(win, createMockNip07Window(id)), 150);

  const restored = await restoreSavedSigner({ sessionStore, signerManager, perms: '', win });
  assert.deepEqual(restored, { pubkeyHex: id.publicKeyHex, accountChanged: false });
  assert.equal(signerManager.getState().isConnected, true);
});

test('A failed restore reports the error, keeps the session, and succeeds on retry', async () => {
  const id = createTestIdentity();
  const sessionStore = await openStore('restore_retry');
  await sessionStore.setSession({ signerType: 'nip07', pubkeyHex: id.publicKeyHex });
  const signerManager = new SignerManager();
  const attempt = (win) => restoreSavedSigner({ sessionStore, signerManager, perms: '', win, extensionTimeoutMs: 50 });

  await assert.rejects(attempt({}), (err) => err.code === 'EXTENSION_UNAVAILABLE');
  await assert.rejects(attempt(createMockNip07Window(id, { locked: true })), (err) => err.code === 'EXTENSION_LOCKED');
  assert.equal((await sessionStore.getSession()).pubkeyHex, id.publicKeyHex);
  assert.equal((await attempt(createMockNip07Window(id))).pubkeyHex, id.publicKeyHex);

  // Account switched in the extension while the app was closed
  const other = createTestIdentity();
  assert.deepEqual(await attempt(createMockNip07Window(other)), { pubkeyHex: other.publicKeyHex, accountChanged: true });
  assert.equal((await sessionStore.getSession()).pubkeyHex, other.publicKeyHex);

  await sessionStore.clearSession();
  assert.equal(await attempt({}), null);
});

test('SyncEngine throttles pull progress and still reports it when the pull is interrupted', async () => {
  const run = async (pullRemote) => {
    let calls = 0;
    const engine = new SyncEngine({
      storage: { getAllQueueItems: async () => [] },
      signerManager: { getState: () => ({ isConnected: true }) },
      onPullProgress: () => { calls++; },
      processQueueItem: async () => ({ done: true }),
      pullRemote,
    });
    const res = await engine.runSync({ relays: ['wss://relay.example'] });
    return { calls, res };
  };
  const slow = await run(async (_relays, { onProgress }) => {
    for (let i = 0; i < 100; i++) onProgress({ mergedCount: i });
    await sleep(PULL_PROGRESS_INTERVAL_MS + 100);
    return { mergedCount: 100 };
  });
  assert.equal(slow.calls, 1);
  assert.equal(slow.res.pulled, 100);

  const interrupted = await run(async (_relays, { onProgress }) => {
    onProgress({ mergedCount: 1 });
    throw new Error('relay lost');
  });
  assert.equal(interrupted.calls, 1);
  assert.equal(interrupted.res.ok, false);
});
