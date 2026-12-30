/**
 * Regression tests for the December 2026 security audit (docs/security-review.md).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { RelayPool } from '../../packages/echoes_nostr/index.js';
import { SignerManager, Nip07Signer } from '../../packages/echoes_signer/index.js';
import { AccountStorage } from '../../packages/echoes_storage/index.js';
import { SyncEngine } from '../../packages/echoes_sync/index.js';
import { nip44Decrypt, nip44Encrypt } from '../../packages/echoes_crypto/index.js';
import { NotesSyncService } from '../../integrations/echoes/sync.js';
import { AttachmentService } from '../../integrations/echoes/attachments.js';
import {
  BUILT_IN_UPLOAD_PROVIDERS,
  CONTROL_LEAVE,
  CONTROL_TYPE_KEY,
  computeShareDTag,
  computeShareEditDTag,
  createNote,
  noteToShareJson,
} from '../../integrations/echoes/model.js';
import { CalendarSyncService } from '../../integrations/astraea/sync.js';
import { TasksSyncService } from '../../integrations/kairos/sync.js';
import { createOrUpdateTask } from '../../integrations/kairos/model.js';
import { createCalendarEvent, eventToJson } from '../../integrations/astraea/model.js';
import { encodeFormstrCalendarListTags, encryptFormstrPrivateEvent } from '../../integrations/astraea/formstr.js';
import {
  FakeNostrRelay,
  createTestIdentity,
  createMockNip07Window,
  signWithIdentity,
} from '../../packages/echoes_testkit/index.js';

const NOW = Math.floor(Date.now() / 1000);
const iso = (sec) => new Date(sec * 1000).toISOString();
const PASSPHRASE = 'correct horse battery';
let dbCount = 0;

async function setup(t, Service, extra = () => ({})) {
  const id = createTestIdentity();
  const relay = new FakeNostrRelay();
  const url = await relay.start();
  const signerManager = new SignerManager();
  await signerManager.connect(new Nip07Signer({ win: createMockNip07Window(id) }));
  const storage = await new AccountStorage(`hardening${dbCount++}`, id.publicKeyHex, { forceMemory: true }).open();
  const relayPool = new RelayPool();
  const deps = { storage, relayPool, signerManager };
  const service = new Service({ ...deps, ...extra(deps) });
  t.after(async () => {
    relayPool.closeAll();
    await relay.stop();
  });
  return { ...deps, id, me: id.publicKeyHex, relay, url, service };
}

async function signShare(from, toHex, note, dTag, createdAt) {
  return signWithIdentity(from, {
    kind: 30078,
    created_at: createdAt,
    tags: [['d', dTag], ['p', toHex]],
    content: await nip44Encrypt(JSON.stringify(note), from.privateKeyHex, toHex),
  });
}

function calendarEvent(fields) {
  return createCalendarEvent({ startTimeUtc: iso(NOW), endTimeUtc: iso(NOW + 3600), ...fields });
}

test('a shared note can only be updated by its owner', async (t) => {
  const c = await setup(t, NotesSyncService);
  const alice = createTestIdentity();
  const mallory = createTestIdentity();
  const note = { ...createNote({ title: 'Plan', body: 'from Alice' }), updatedAt: iso(NOW - 100) };
  const d = await computeShareDTag(c.me, note.id);
  const update = (body, at) => ({ ...noteToShareJson(note), body, updatedAt: iso(at) });

  c.relay.injectRawEvent(await signShare(alice, c.me, noteToShareJson(note), d, NOW - 100));
  await c.service.pullRemote([c.url]);
  c.relay.injectRawEvent(await signShare(mallory, c.me, update('hijacked', NOW - 50), d, NOW - 50));
  await c.service.pullRemote([c.url]);
  let stored = await c.storage.getRecord(note.id);
  assert.equal(stored.body, 'from Alice');
  assert.equal(stored.ownerPubkey, alice.publicKeyHex);

  c.relay.injectRawEvent(await signShare(alice, c.me, update('edited by Alice', NOW - 20), d, NOW - 20));
  await c.service.pullRemote([c.url]);
  stored = await c.storage.getRecord(note.id);
  assert.equal(stored.body, 'edited by Alice');
});

test('a collaborator cannot make this device upload its other attachments', async (t) => {
  const uploads = [];
  const fetchImpl = async (url, init) => {
    uploads.push(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ url: 'https://cdn.example/x' }) };
  };
  const c = await setup(t, NotesSyncService, ({ storage, signerManager }) => ({
    attachmentService: new AttachmentService({ storage, signerManager, fetchImpl }),
  }));
  const mallory = createTestIdentity();
  const blobKey = `cache_${'ab'.repeat(32)}`;
  await c.storage.putBlob(blobKey, { bytes: new TextEncoder().encode('private photo'), mimeType: 'image/png' });
  const note = { ...createNote({ title: 'List', sharedWith: [mallory.publicKeyHex] }), updatedAt: iso(NOW - 100) };
  await c.storage.putRecord(note.id, note);

  const proposal = {
    ...noteToShareJson(note),
    body: 'proposed',
    updatedAt: iso(NOW - 50),
    attachments: [{ id: 'a1', type: 'image', mimeType: 'image/png', localPath: blobKey, url: null }],
  };
  c.relay.injectRawEvent(await signShare(mallory, c.me, proposal, await computeShareEditDTag(c.me, note.id), NOW - 50));
  await c.service.pullRemote([c.url]);
  const merged = await c.storage.getRecord(note.id);
  assert.equal(merged.body, 'proposed');
  assert.equal(merged.attachments[0].localPath, null);

  await c.service.publishNote({ ...merged, updatedAt: iso(NOW - 10) }, [c.url]);
  assert.equal(uploads.length, 0);
  assert.ok(await c.storage.getBlob(blobKey));

  await assert.rejects(
    new AttachmentService({ storage: c.storage, signerManager: c.signerManager, fetchImpl }).encryptAndUpload(
      proposal.attachments[0]
    ),
    /Invalid local attachment reference/
  );
});

test('attachments on a host the user did not choose need consent', async (t) => {
  const c = await setup(t, NotesSyncService);
  const service = new AttachmentService({ storage: c.storage, signerManager: c.signerManager });
  const att = { type: 'image', mimeType: 'image/png', url: 'https://tracker.example/p.png', sha256OfEncrypted: 'cd'.repeat(32) };
  const builtIn = BUILT_IN_UPLOAD_PROVIDERS[0];
  assert.equal(await service.hostNeedingConsent(att, builtIn), 'tracker.example');
  assert.equal(await service.hostNeedingConsent({ ...att, url: `${builtIn.baseUrl}/x` }, builtIn), null);
  const own = { id: 'custom', protocol: 'blossom', baseUrl: 'https://tracker.example' };
  assert.equal(await service.hostNeedingConsent(att, own), null);
  assert.equal(await service.hostNeedingConsent(att, { id: 'custom', baseUrl: 'not a url' }), 'tracker.example');
  await assert.rejects(service.loadDecryptedBytes({ ...att, mimeType: 'image/svg+xml' }), /unsafe image type/);

  // A collaborator who proposes an attachment and then leaves must not turn the question off
  const mallory = createTestIdentity();
  const note = { ...createNote({ title: 'Trip', sharedWith: [mallory.publicKeyHex] }), updatedAt: iso(NOW - 100) };
  await c.storage.putRecord(note.id, note);
  const d = await computeShareEditDTag(c.me, note.id);
  const proposal = { ...noteToShareJson(note), updatedAt: iso(NOW - 50), attachments: [{ ...att, id: 'a1' }] };
  c.relay.injectRawEvent(await signShare(mallory, c.me, proposal, d, NOW - 50));
  await c.service.pullRemote([c.url]);
  c.relay.injectRawEvent(await signShare(mallory, c.me, { [CONTROL_TYPE_KEY]: CONTROL_LEAVE, id: note.id }, d, NOW - 20));
  await c.service.pullRemote([c.url]);
  const stored = await c.storage.getRecord(note.id);
  assert.deepEqual(stored.sharedWith, []);
  assert.equal(await service.hostNeedingConsent(stored.attachments[0], builtIn), 'tracker.example');
});

test('attachments are fetched with the receiver browsers require', async (t) => {
  const c = await setup(t, NotesSyncService);
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = async function () {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
    return new Response('', { status: 404 });
  };
  const service = new AttachmentService({ storage: c.storage, signerManager: c.signerManager });
  await assert.rejects(
    service.loadDecryptedBytes({ type: 'image', mimeType: 'image/png', url: 'https://media.example/x' }),
    /download failed \(404\)/
  );
});

test('deletions and revocations stay queued until a relay accepts them', async (t) => {
  const c = await setup(t, NotesSyncService);
  const recipient = createTestIdentity().publicKeyHex;
  const own = { ...createNote({ title: 'Own' }), nostrEventId: '1'.repeat(64) };
  const received = { ...createNote({ title: 'Received' }), ownerPubkey: recipient };
  c.relay.rejectAll = true;
  assert.equal((await c.service.deleteRemoteNote(own, [c.url])).done, false);
  assert.equal((await c.service.deleteRemoteNote(received, [c.url])).done, false);
  assert.equal((await c.service.revokeShare(own.id, recipient, [c.url])).done, false);
  c.relay.rejectAll = false;
  assert.equal((await c.service.deleteRemoteNote(own, [c.url])).done, true);
  assert.equal((await c.service.revokeShare(own.id, recipient, [c.url])).done, true);
});

test('an edit queued while the same item is being published is not lost', async (t) => {
  const c = await setup(t, NotesSyncService);
  const pushed = [];
  const engine = new SyncEngine({
    storage: c.storage,
    signerManager: c.signerManager,
    pullRemote: null,
    processQueueItem: async (item) => {
      pushed.push(item.updatedAtMs);
      if (item.updatedAtMs === 1) {
        await engine.enqueue({ id: 'n', type: 'upsert', recordId: 'n', updatedAtMs: 2 });
        throw new Error('relay went away'); // Neither success nor failure may drop the new edit
      }
      if (item.updatedAtMs === 2) await engine.enqueue({ id: 'n', type: 'upsert', recordId: 'n', updatedAtMs: 3 });
      return { done: true };
    },
  });
  t.after(() => engine.dispose());
  await engine.enqueue({ id: 'n', type: 'upsert', recordId: 'n', updatedAtMs: 1 });
  await engine.runSync({ relays: [c.url] });
  for (let i = 0; i < 100 && (await c.storage.getAllQueueItems()).length > 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(pushed, [1, 2, 3]);
});

test('a switched signer does not publish data of the previous account', async (t) => {
  const c = await setup(t, NotesSyncService);
  const previous = createTestIdentity().publicKeyHex;
  const storage = await new AccountStorage('hardening-switch-account', previous, { forceMemory: true }).open();
  const note = { ...createNote({ title: 'Private' }), nostrEventId: '1'.repeat(64) };
  await storage.putRecord(note.id, note);
  const service = new NotesSyncService({ storage, relayPool: c.relayPool, signerManager: c.signerManager });
  let pulls = 0;
  const engine = new SyncEngine({
    storage,
    signerManager: c.signerManager,
    pullRemote: async () => {
      pulls++;
      return { mergedCount: 0 };
    },
    processQueueItem: async (item, relays) =>
      service.publishNote(await storage.getRecord(item.recordId), relays, { explicitSync: true }),
  });
  t.after(() => engine.dispose());
  await engine.enqueue({ id: note.id, type: 'upsert', recordId: note.id, updatedAtMs: 1 });
  const res = await engine.runSync({ relays: [c.url] });
  assert.equal(res.skipped, 'account_mismatch');
  assert.equal(pulls, 0);
  assert.equal(c.relay.events.size, 0);
  assert.equal((await storage.getAllQueueItems()).length, 1);
});

test('one event with an impossible date does not stop the calendar pull', async (t) => {
  const c = await setup(t, CalendarSyncService);
  const sign = (d, start, at) =>
    signWithIdentity(c.id, { kind: 31923, created_at: at, tags: [['d', d], ['title', d], ['start', start]], content: '' });
  c.relay.injectRawEvent(await sign('broken', '99999999999999', NOW - 5));
  c.relay.injectRawEvent(await sign('fine', String(NOW), NOW - 10));
  await c.service.pullRemote([c.url]);
  assert.equal((await c.storage.getRecord('fine')).title, 'fine');
  assert.equal(await c.storage.getRecord('broken'), null);
});

test('a relay sending forged events cannot hide the genuine ones', async (t) => {
  const c = await setup(t, CalendarSyncService);
  const bad = new FakeNostrRelay();
  const badUrl = await bad.start();
  t.after(() => bad.stop());
  const sign = async (ev) =>
    signWithIdentity(c.id, {
      kind: 30078,
      created_at: NOW - 10,
      tags: [['d', `epochs:${ev.id}`]],
      content: await nip44Encrypt(JSON.stringify(eventToJson(ev)), c.id.privateKeyHex, c.me),
    });
  const newer = calendarEvent({ title: 'Hidden by a newer forgery' });
  const sameId = calendarEvent({ title: 'Hidden by a copy with the same id' });
  const [a, b] = [await sign(newer), await sign(sameId)];
  c.relay.injectRawEvent(a);
  c.relay.injectRawEvent(b);
  bad.injectRawEvent({ ...a, id: 'f'.repeat(64), created_at: NOW + 1000 });
  bad.injectRawEvent({ ...b, content: 'forged' });

  for (const relays of [[c.url, badUrl], [badUrl, c.url]]) {
    await c.storage.deleteRecord(newer.id);
    await c.storage.deleteRecord(sameId.id);
    await c.service.pullRemote(relays);
    assert.equal((await c.storage.getRecord(newer.id))?.title, newer.title);
    assert.equal((await c.storage.getRecord(sameId.id))?.title, sameId.title);
  }
});

test('a relay cannot hide an update behind the id of an event seen before', async (t) => {
  const c = await setup(t, CalendarSyncService);
  const bad = new FakeNostrRelay();
  const badUrl = await bad.start();
  t.after(() => bad.stop());
  const sign = async (ev, at) =>
    signWithIdentity(c.id, {
      kind: 30078,
      created_at: at,
      tags: [['d', `epochs:${ev.id}`]],
      content: await nip44Encrypt(JSON.stringify(eventToJson(ev)), c.id.privateKeyHex, c.me),
    });
  const first = { ...calendarEvent({ title: 'Meeting at 9' }), updatedAt: (NOW - 100) * 1000 };
  const seen = await sign(first, NOW - 100);
  c.relay.injectRawEvent(seen);
  await c.service.pullRemote([c.url]);

  c.relay.injectRawEvent(await sign({ ...first, title: 'Meeting at 11', updatedAt: (NOW - 50) * 1000 }, NOW - 50));
  bad.injectRawEvent({ ...seen, created_at: NOW });
  await c.service.pullRemote([badUrl, c.url]);
  assert.equal((await c.storage.getRecord(first.id)).title, 'Meeting at 11');
});

test('a Formstr event by another author cannot replace an own event', async (t) => {
  const c = await setup(t, CalendarSyncService);
  const mallory = createTestIdentity();
  const mine = { ...calendarEvent({ title: 'Mine' }), updatedAt: (NOW - 1000) * 1000, syncOwnerPubkey: c.me };
  await c.storage.putRecord(mine.id, mine);
  const { viewKey, ciphertext } = await encryptFormstrPrivateEvent(
    calendarEvent({ id: mine.id, title: 'Replaced' }),
    mallory.publicKeyHex
  );
  c.relay.injectRawEvent(
    await signWithIdentity(mallory, { kind: 32678, created_at: NOW - 5, tags: [['d', 'party']], content: ciphertext })
  );
  const list = encodeFormstrCalendarListTags({
    title: 'Friends',
    eventRefs: [{ kind: 32678, authorPubkey: mallory.publicKeyHex, eventDTag: 'party', relayUrl: '', viewKey }],
  });
  c.relay.injectRawEvent(
    await signWithIdentity(c.id, {
      kind: 32123,
      created_at: NOW - 4,
      tags: [['d', 'friends']],
      content: await nip44Encrypt(list, c.id.privateKeyHex, c.me),
    })
  );
  await c.service.pullRemote([c.url]);
  assert.equal((await c.storage.getRecord(mine.id)).title, 'Mine');
});

test('a crafted note body cannot freeze the renderer', () => {
  const root = new URL('../../', import.meta.url).href;
  const script = `
    const node = () => ({ appendChild() {}, setAttribute() {}, addEventListener() {}, classList: { add() {} }, style: {} });
    globalThis.document = { createDocumentFragment: node, createTextNode: node, createElement: node };
    const { renderSafeMarkdown } = await import('${root}integrations/echoes/markdown.js');
    const { resolveNoteLinks } = await import('${root}integrations/echoes/model.js');
    const bodies = ['[x](' + 'a'.repeat(60000), '[x](' + '(a)'.repeat(20000), '['.repeat(60000),
      '![a](attachment://'.repeat(3400), '[[a|'.repeat(15000), '[a](echoes:'.repeat(5500), '\`'.repeat(60000), '*'.repeat(60000)];
    for (const body of bodies) { renderSafeMarkdown(body); resolveNoteLinks({ id: 'n', body, attachments: [] }, []); }`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 20_000, encoding: 'utf8' });
  assert.equal(res.error, undefined, 'rendering timed out');
  assert.equal(res.status, 0, res.stderr);
});

test('local encryption covers attachments and applies to every open tab', async () => {
  const pk = createTestIdentity().publicKeyHex;
  const open = () => new AccountStorage('hardening-enc', pk, { forceMemory: true }).open();
  const a = await open();
  const b = await open();
  await a.putRecord('r', { id: 'r', body: 'text' });
  await a.putBlob('b', { bytes: new TextEncoder().encode('photo'), mimeType: 'image/png' });
  await a.enableEncryption(PASSPHRASE);

  assert.equal((await a.backend.get('blobs', 'b')).bytes, undefined);
  assert.equal(new TextDecoder().decode((await a.getBlob('b')).bytes), 'photo');
  await assert.rejects(b.putRecord('r2', { id: 'r2' }), /locked/);
  await assert.rejects(b.putBlob('b2', { bytes: new Uint8Array(1) }), /locked/);
  assert.equal(await a.getRecord('r2'), null);
  assert.equal(b.isLocked(), true);
  assert.equal(await b.unlock('wrong passphrase'), false);
  assert.equal(await b.unlock(PASSPHRASE), true);
  assert.equal((await b.getRecord('r')).body, 'text');

  await a.disableEncryption(PASSPHRASE);
  await b.putRecord('r3', { id: 'r3' });
  assert.equal((await a.backend.get('records', 'r3')).enc, false);
  assert.equal(new TextDecoder().decode((await (await open()).getBlob('b')).bytes), 'photo');
});

test('an interrupted encryption switch leaves every record readable', async () => {
  const pk = createTestIdentity().publicKeyHex;
  const open = () => new AccountStorage('hardening-switch', pk, { forceMemory: true }).open();
  const a = await open();
  for (let i = 0; i < 4; i++) await a.putRecord(`r${i}`, { id: `r${i}` });
  await a.putBlob('b', { bytes: new Uint8Array(3), mimeType: 'image/png' });
  await a.enableEncryption(PASSPHRASE);

  // The tab dies at the N-th write of the switch
  for (let dieAt = 1; dieAt <= 8; dieAt++) {
    const dying = await open();
    await dying.unlock(PASSPHRASE);
    let writes = 0;
    for (const method of ['put', 'putGuarded']) {
      const original = dying.backend[method].bind(dying.backend);
      dying.backend[method] = async (...args) => {
        if (++writes >= dieAt) throw new Error('tab closed');
        return original(...args);
      };
    }
    await dying.disableEncryption(PASSPHRASE).catch(() => {});
    const after = await open();
    if (after.encryptionEnabled) assert.equal(await after.unlock(PASSPHRASE), true);
    assert.equal((await after.getAllRecords()).length, 4, `interrupted at write ${dieAt}`);
    const encrypted = Boolean((await after.backend.get('blobs', 'b')).enc);
    assert.equal(encrypted, after.encryptionEnabled, `attachment after an interruption at write ${dieAt}`);
    if (!after.encryptionEnabled) await after.enableEncryption(PASSPHRASE);
  }
});

test('an unreachable relay gets the signed event later without another signature', async (t) => {
  const c = await setup(t, TasksSyncService);
  const down = new FakeNostrRelay({ rejectAll: true });
  const downUrl = await down.start();
  t.after(() => down.stop());
  let signatures = 0;
  const sign = c.signerManager.signEvent.bind(c.signerManager);
  c.signerManager.signEvent = (ev) => {
    signatures++;
    return sign(ev);
  };
  const engine = new SyncEngine({
    storage: c.storage,
    signerManager: c.signerManager,
    pullRemote: null,
    redeliver: (event, relays) => c.relayPool.publishEvent(relays, event),
    processQueueItem: async (item, relays) =>
      c.service.processTaskOperation(await c.storage.getRecord(item.recordId), relays),
  });
  t.after(() => engine.dispose());
  const relays = [c.url, downUrl];
  const save = async (task) => {
    await c.storage.putRecord(task.id, task);
    await engine.enqueue({ id: task.id, type: 'upsert', recordId: task.id, updatedAtMs: Date.parse(task.updatedAt) });
  };

  const task = { ...createOrUpdateTask({ title: 'Buy milk' }), mirrorToCalendar: false, updatedAt: iso(NOW - 100) };
  await save(task);
  const res = await engine.runSync({ relays });
  assert.deepEqual([res.ok, res.failed, engine.getState().pendingCount, signatures], [true, 0, 0, 1]);
  assert.equal((await c.storage.getRecord(task.id)).synced, true);

  await engine.runSync({ relays, force: true }); // Still refused
  await save({ ...(await c.storage.getRecord(task.id)), title: 'Buy oat milk', updatedAt: iso(NOW - 50) });
  await engine.runSync({ relays });
  assert.equal(signatures, 2);
  const queued = await c.storage.getAllQueueItems();
  assert.equal(queued.length, 1, 'only the newest version is kept');
  assert.ok(!JSON.stringify(queued).includes('milk'), 'the queue holds no readable content');

  down.rejectAll = false;
  await engine.runSync({ relays });
  assert.equal(down.events.size, 0, 'not due yet');
  await engine.runSync({ relays, force: true });
  assert.deepEqual([...down.events.keys()], [queued[0].payload.event.id]);
  assert.equal((await c.storage.getAllQueueItems()).length, 0);
  assert.equal(signatures, 2);
});

test('undelivered events are dropped when obsolete and never fill the edit queue', async (t) => {
  const c = await setup(t, TasksSyncService);
  const sent = [];
  const engine = new SyncEngine({
    storage: c.storage,
    signerManager: c.signerManager,
    pullRemote: null,
    redeliver: async (event, relays) => {
      sent.push([event.id, ...relays]);
      return { failed: relays.map((url) => ({ url, unreachable: true })) };
    },
    processQueueItem: async () => ({ done: false, error: 'offline' }),
  });
  t.after(() => engine.dispose());
  const put = (id, fields = {}) =>
    c.storage.putQueueItem(id, {
      id,
      type: 'deliver',
      recordId: id,
      payload: { event: { id }, relays: [c.url] },
      attempts: 0,
      nextRetryAt: 1,
      createdAt: Date.now(),
      ...fields,
    });
  await put('expired', { createdAt: Date.now() - 8 * 86_400_000 });
  await put('removed-relay', { payload: { event: { id: 'x' }, relays: ['wss://gone.example'] } });
  for (let i = 0; i < 500; i++) await put(`due${i}`);
  await engine.enqueue({ id: 'edit', type: 'retract', recordId: 'due0', updatedAtMs: 1 });

  const res = await engine.runSync({ relays: [c.url] });
  assert.equal(res.failed, 1);
  assert.deepEqual(sent, [['due1', c.url]], 'an unreachable relay is tried once per cycle');
  assert.equal(await c.storage.getQueueItem('expired'), null);
  assert.equal(await c.storage.getQueueItem('removed-relay'), null);
  const due = await c.storage.getQueueItem('due499');
  assert.ok(due.nextRetryAt > Date.now() + 200_000);
});
