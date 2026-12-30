import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayPool } from '../../packages/echoes_nostr/index.js';
import { SignerManager, Nip07Signer } from '../../packages/echoes_signer/index.js';
import { AccountStorage } from '../../packages/echoes_storage/index.js';
import { nip44Encrypt } from '../../packages/echoes_crypto/index.js';
import { CalendarSyncService } from '../../integrations/astraea/sync.js';
import { createCalendarEvent, eventToJson } from '../../integrations/astraea/model.js';
import { encodeFormstrCalendarListTags, encryptFormstrPrivateEvent } from '../../integrations/astraea/formstr.js';
import { TasksSyncService } from '../../integrations/kairos/sync.js';
import { createOrUpdateTask, taskToSyncJson } from '../../integrations/kairos/model.js';
import { NotesSyncService } from '../../integrations/echoes/sync.js';
import { computeShareDTag, createNote, noteToShareJson } from '../../integrations/echoes/model.js';
import {
  FakeNostrRelay,
  createTestIdentity,
  createMockNip07Window,
  signWithIdentity,
} from '../../packages/echoes_testkit/index.js';

const NOW = Math.floor(Date.now() / 1000);

function makeEvent(title) {
  return createCalendarEvent({
    title,
    startTimeUtc: new Date().toISOString(),
    endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

async function signCalendarEvent(id, ev, createdAt) {
  return signWithIdentity(id, {
    kind: 30078,
    created_at: createdAt,
    tags: [['d', `epochs:${ev.id}`]],
    content: await nip44Encrypt(JSON.stringify(eventToJson(ev)), id.privateKeyHex, id.publicKeyHex),
  });
}

/** Unsigned filler record: the paging cursor does not depend on signatures. */
function rawRecord(id, n, createdAt, kind = 30078) {
  return {
    id: n.toString(16).padStart(64, '0'),
    pubkey: id.publicKeyHex,
    kind,
    created_at: createdAt,
    tags: [['d', `note-${n}`]],
    content: 'x',
    sig: '0'.repeat(128),
  };
}

async function setup(relayOpts, Service = CalendarSyncService, serviceOpts = {}) {
  const id = createTestIdentity();
  const relay = new FakeNostrRelay(relayOpts);
  const url = await relay.start();
  const win = createMockNip07Window(id);
  const signer = { decrypts: 0 };
  const decrypt = win.nostr.nip44.decrypt;
  win.nostr.nip44.decrypt = (...args) => {
    signer.decrypts++;
    return decrypt(...args);
  };
  const signerManager = new SignerManager();
  await signerManager.connect(new Nip07Signer({ win }));
  const storage = await new AccountStorage(Service.name, id.publicKeyHex, { forceMemory: true }).open();
  const relayPool = new RelayPool();
  const service = new Service({ storage, relayPool, signerManager, ...serviceOpts });
  const close = async () => {
    relayPool.closeAll();
    await relay.stop();
  };
  return { id, relay, url, signer, storage, relayPool, service, close };
}

test('Calendar pull pages past a 500-event relay cap hidden behind newer foreign kind:30078 records', async () => {
  const ctx = await setup({ maxLimit: 500 });
  try {
    for (let i = 0; i < 1100; i++) ctx.relay.injectRawEvent(rawRecord(ctx.id, i, NOW - i));
    for (let i = 0; i < 20; i++) {
      ctx.relay.injectRawEvent(await signCalendarEvent(ctx.id, makeEvent(`e${i}`), NOW - 50_000 - i));
    }

    const progress = [];
    const first = await ctx.service.pullRemote([ctx.url], { onProgress: (p) => progress.push(p.mergedCount) });
    assert.equal(first.raw30078Count, 1120);
    assert.equal(first.epochsCount, 20);
    assert.equal(first.mergedCount, 20);
    assert.equal(first.truncated, false);
    assert.deepEqual(first.incompleteRelays, []);
    assert.equal((await ctx.storage.getAllRecords()).length, 20);
    assert.deepEqual(progress, Array.from({ length: 20 }, (_, i) => i + 1));
  } finally {
    await ctx.close();
  }
});

test('Calendar pull skips the signer for processed events, but not for updates or lost records', async () => {
  const ctx = await setup();
  try {
    const events = [makeEvent('a'), makeEvent('b'), makeEvent('c')];
    for (const ev of events) ctx.relay.injectRawEvent(await signCalendarEvent(ctx.id, ev, NOW - 100));

    await ctx.service.pullRemote([ctx.url]);
    assert.equal(ctx.signer.decrypts, 3);

    const second = await ctx.service.pullRemote([ctx.url]);
    assert.equal(ctx.signer.decrypts, 3);
    assert.equal(second.unchangedCount, 3);
    assert.equal(second.activeCount, 3);

    // Remote update of `a`, and `b` lost locally: both must be decrypted and merged again
    const updated = { ...events[0], title: 'a2', updatedAt: events[0].updatedAt + 5000 };
    ctx.relay.injectRawEvent(await signCalendarEvent(ctx.id, updated, NOW - 50));
    await ctx.storage.deleteRecord(events[1].id);

    const third = await ctx.service.pullRemote([ctx.url]);
    assert.equal(ctx.signer.decrypts, 5);
    assert.equal(third.mergedCount, 2);
    assert.equal(third.unchangedCount, 1);
    assert.equal((await ctx.storage.getRecord(events[0].id)).title, 'a2');
    assert.equal((await ctx.storage.getRecord(events[1].id)).title, 'b');
  } finally {
    await ctx.close();
  }
});

test('fetchAllEvents: same-second page boundary, multi-relay dedupe, local bounds, and hostile relays', async () => {
  const id = createTestIdentity();
  const filter = { authors: [id.publicKeyHex], kinds: [30078] };
  const a = new FakeNostrRelay({ maxLimit: 10 });
  const b = new FakeNostrRelay({ maxLimit: 7 });
  const urls = [await a.start(), await b.start()];
  const pool = new RelayPool();
  try {
    // Groups of 4 share a second, so page boundaries fall inside a group
    for (let i = 0; i < 40; i++) {
      const ev = rawRecord(id, i, NOW - Math.floor(i / 4));
      a.injectRawEvent(ev);
      if (i % 2 === 0) b.injectRawEvent(ev);
    }
    const all = await pool.fetchAllEvents(urls, filter);
    assert.equal(all.events.length, 40);
    assert.equal(all.rawCount, 40);
    assert.equal(all.allEose, true);

    const capped = await pool.fetchAllEvents(urls, filter, { maxEvents: 5 });
    assert.equal(capped.events.length, 5);
    assert.equal(capped.truncated, true);

    const fewPages = await pool.fetchAllEvents([urls[0]], filter, { maxPages: 2 });
    assert.equal(fewPages.incompleteRelays.length, 1);
    assert.equal(fewPages.allEose, false);

    // A relay ignoring the filter can neither inject foreign events nor loop forever
    const stranger = createTestIdentity();
    a._handleMessage = (client, raw) => {
      const [type, subId] = JSON.parse(raw);
      if (type !== 'REQ') return;
      client.send(['EVENT', subId, rawRecord(stranger, 900, NOW - 1)]);
      client.send(['EVENT', subId, rawRecord(id, 901, NOW - 1, 1)]);
      client.send(['EVENT', subId, rawRecord(id, 902, NOW + 10)]);
      client.send(['EOSE', subId]);
    };
    const hostile = await pool.fetchAllEvents([urls[0]], filter);
    assert.deepEqual(hostile.events.map((e) => e.created_at), [NOW + 10]);
    assert.equal(hostile.allEose, true);
  } finally {
    pool.closeAll();
    await a.stop();
    await b.stop();
  }
});

async function signEncrypted(author, recipientHex, { kind = 30078, d, tags = [], json, createdAt }) {
  return signWithIdentity(author, {
    kind,
    created_at: createdAt,
    tags: [['d', d], ...tags],
    content: await nip44Encrypt(JSON.stringify(json), author.privateKeyHex, recipientHex),
  });
}

test('Tasks pull pages past the relay cap and decrypts each task once', async () => {
  const ctx = await setup({ maxLimit: 10 }, TasksSyncService);
  try {
    for (let i = 0; i < 35; i++) {
      const task = createOrUpdateTask({ title: `t${i}` });
      ctx.relay.injectRawEvent(await signEncrypted(ctx.id, ctx.id.publicKeyHex, {
        kind: 30789, d: `checkmarks:${task.id}`, json: taskToSyncJson(task), createdAt: NOW - i,
      }));
    }
    const first = await ctx.service.pullRemote([ctx.url]);
    assert.equal(first.mergedCount, 35);
    assert.deepEqual([first.truncated, first.incompleteRelays], [false, []]);
    const second = await ctx.service.pullRemote([ctx.url]);
    assert.equal(second.mergedCount, 0);
    assert.equal(ctx.signer.decrypts, 35);
  } finally {
    await ctx.close();
  }
});

test('Notes pull pages own and shared notes past the relay cap without decrypting foreign records', async () => {
  const conflicts = [];
  let editingId = null;
  const ctx = await setup({ maxLimit: 10 }, NotesSyncService, {
    isNoteBeingEdited: (id) => id === editingId,
    onConflict: (local, remote) => conflicts.push(remote.title),
  });
  const me = ctx.id.publicKeyHex;
  const owner = createTestIdentity();
  const noteAt = (title, sec) => ({ ...createNote({ title, body: 'b' }), updatedAt: new Date(sec * 1000).toISOString() });
  try {
    // Newer records hide the notes: calendar events, plaintext app data, unrelated #p events
    for (let i = 0; i < 30; i++) {
      ctx.relay.injectRawEvent({ ...rawRecord(ctx.id, i, NOW - i), tags: [['d', `epochs:${i}`]] });
      ctx.relay.injectRawEvent(rawRecord(ctx.id, 100 + i, NOW - i));
      ctx.relay.injectRawEvent({ ...rawRecord(owner, 200 + i, NOW - i), tags: [['d', `other-${i}`], ['p', me]] });
    }
    const own = [];
    for (let i = 0; i < 25; i++) {
      const note = noteAt(`own${i}`, NOW - 1000 - i);
      own.push(note);
      ctx.relay.injectRawEvent(await signEncrypted(ctx.id, me, { d: note.id, json: note, createdAt: NOW - 1000 - i }));
    }
    for (let i = 0; i < 15; i++) {
      const note = noteAt(`shared${i}`, NOW - 2000 - i);
      ctx.relay.injectRawEvent(await signEncrypted(owner, me, {
        d: await computeShareDTag(me, note.id), tags: [['p', me]], json: noteToShareJson(note), createdAt: NOW - 2000 - i,
      }));
    }

    const first = await ctx.service.pullRemote([ctx.url]);
    assert.equal(first.mergedCount, 40);
    assert.equal(ctx.signer.decrypts, 40);
    const records = await ctx.storage.getAllRecords();
    assert.equal(records.filter((n) => n.ownerPubkey === owner.publicKeyHex).length, 15);

    assert.equal((await ctx.service.pullRemote([ctx.url])).mergedCount, 0);
    assert.equal(ctx.signer.decrypts, 40);

    // A conflicting update must stay pending: reported on every pull until the editor closes
    const update = { ...own[0], title: 'own0-v2', updatedAt: new Date((NOW - 500) * 1000).toISOString() };
    ctx.relay._storeEvent(await signEncrypted(ctx.id, me, { d: update.id, json: update, createdAt: NOW - 500 }));
    editingId = update.id;
    await ctx.service.pullRemote([ctx.url]);
    await ctx.service.pullRemote([ctx.url]);
    assert.deepEqual(conflicts, ['own0-v2', 'own0-v2']);
    editingId = null;
    assert.equal((await ctx.service.pullRemote([ctx.url])).mergedCount, 1);
    assert.equal((await ctx.storage.getRecord(update.id)).title, 'own0-v2');

    // A locally deleted note is neither resurrected nor decrypted again
    const before = ctx.signer.decrypts;
    await ctx.storage.deleteRecord(own[1].id);
    await ctx.storage.setKv('deleted_note_ids', [own[1].id]);
    assert.equal((await ctx.service.pullRemote([ctx.url])).mergedCount, 0);
    assert.equal(ctx.signer.decrypts, before);
  } finally {
    await ctx.close();
  }
});

test('Calendar pull resolves more than 100 Formstr events shared by another author', async () => {
  const ctx = await setup({ maxLimit: 40 });
  const owner = createTestIdentity();
  try {
    const eventRefs = [];
    for (let i = 0; i < 230; i++) {
      const ev = makeEvent(`shared${i}`);
      const { viewKey, ciphertext } = await encryptFormstrPrivateEvent(ev, owner.publicKeyHex);
      ctx.relay.injectRawEvent(await signWithIdentity(owner, {
        kind: 32678, created_at: NOW - i, tags: [['d', ev.id]], content: ciphertext,
      }));
      eventRefs.push({ kind: 32678, authorPubkey: owner.publicKeyHex, eventDTag: ev.id, viewKey });
    }
    const listTags = encodeFormstrCalendarListTags({ title: 'Team', eventRefs });
    ctx.relay.injectRawEvent(await signEncrypted(ctx.id, ctx.id.publicKeyHex, {
      kind: 32123, d: 'team', json: JSON.parse(listTags), createdAt: NOW,
    }));

    const progress = [];
    const res = await ctx.service.pullRemote([ctx.url], { onProgress: (p) => progress.push(p.mergedCount) });
    assert.equal(res.formstrCount, 230);
    assert.equal(res.mergedCount, 230);
    assert.equal(progress.length, 230);
  } finally {
    await ctx.close();
  }
});
