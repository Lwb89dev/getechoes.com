import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { RelayPool } from '../../packages/echoes_nostr/index.js';
import { SignerManager, Nip07Signer } from '../../packages/echoes_signer/index.js';
import { AccountStorage } from '../../packages/echoes_storage/index.js';
import { nip44Encrypt } from '../../packages/echoes_crypto/index.js';
import {
  FakeNostrRelay,
  createTestIdentity,
  createMockNip07Window,
  signWithIdentity,
} from '../../packages/echoes_testkit/index.js';
import {
  CALENDAR_EVENT_KIND,
  eventDTag,
  eventFromJson,
  eventToJson,
  createCalendarEvent,
  expandOccurrences,
  encodeIcs,
  decodeIcs,
  exportCalendarData,
  importCalendarData,
  encryptFormstrPrivateEvent,
  decryptFormstrPrivateEvent,
  decodeNip52Event,
  CalendarSyncService,
} from '../../integrations/astraea/index.js';
import {
  TASK_EVENT_KIND,
  taskDTag,
  createOrUpdateTask,
  shouldMirrorToCalendar,
  TasksSyncService,
} from '../../integrations/kairos/index.js';
import {
  NOTE_EVENT_KIND,
  createNote,
  exportNotesData,
  importNotesData,
  resolveNoteLinks,
  AttachmentService,
  NotesSyncService,
} from '../../integrations/echoes/index.js';

const wireFixtures = JSON.parse(
  fs.readFileSync(new URL('../fixtures/wire_payloads.json', import.meta.url), 'utf8')
);

test('Astraea wire_payloads.json: all 5 upstream Rust/Dart contract cases pass identically', () => {
  for (const tc of wireFixtures.parseCases) {
    const parsed = eventFromJson(tc.payload);
    assert.equal(parsed.id, tc.expect.id, tc.name);
    assert.equal(parsed.title, tc.expect.title, tc.name);
    assert.equal(Date.parse(parsed.startTimeUtc), tc.expect.startMs, tc.name);
    assert.equal(Date.parse(parsed.endTimeUtc), tc.expect.endMs, tc.name);
    assert.equal(parsed.timezone, tc.expect.timezone, tc.name);
    assert.equal(parsed.isAllDay, tc.expect.allDay, tc.name);
    assert.equal(parsed.recurrence, tc.expect.recurrence, tc.name);
    assert.equal(
      parsed.recurrenceEnd ? Date.parse(parsed.recurrenceEnd) : null,
      tc.expect.recurrenceEndMs,
      tc.name
    );
    assert.deepEqual(
      parsed.reminders.map((r) => r.minutesBefore),
      tc.expect.reminderMinutes,
      tc.name
    );
    assert.equal(parsed.location, tc.expect.location, tc.name);
    assert.equal(parsed.deleted, tc.expect.deleted, tc.name);
    assert.equal(parsed.createdAt, tc.expect.createdAtMs, tc.name);
    assert.equal(parsed.updatedAt, tc.expect.updatedAtMs, tc.name);
  }
});

test('Calendar DST-aware recurrence preserves Europe/Rome wall-clock time across spring-forward', () => {
  // 2026-03-28 09:00 Europe/Rome (CET, UTC+1) = 08:00Z
  // DST springs forward on 2026-03-29 -> 09:00 Europe/Rome (CEST, UTC+2) = 07:00Z
  const ev = eventFromJson({
    id: 'dst-test-1',
    title: 'Morning standup',
    startTimeUtc: '2026-03-28T08:00:00.000Z',
    endTimeUtc: '2026-03-28T08:30:00.000Z',
    timezone: 'Europe/Rome',
    isAllDay: false,
    recurrence: 'daily',
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  });
  const occs = expandOccurrences(
    ev,
    Date.parse('2026-03-28T00:00:00.000Z'),
    Date.parse('2026-03-31T00:00:00.000Z')
  );
  assert.equal(occs.length, 3);
  assert.equal(new Date(occs[0].startMs).toISOString(), '2026-03-28T08:00:00.000Z');
  assert.equal(new Date(occs[1].startMs).toISOString(), '2026-03-29T07:00:00.000Z'); // wall-clock 09:00 preserved!
  assert.equal(new Date(occs[2].startMs).toISOString(), '2026-03-30T07:00:00.000Z');
});

test('Calendar ICS, encrypted .ics.json, Formstr (32678), and NIP-52 (31922/31923) roundtrips', async () => {
  const ev = createCalendarEvent({
    title: 'Nostr Conf',
    description: 'Line 1\nLine 2',
    startTimeUtc: '2026-08-10T10:00:00.000Z',
    endTimeUtc: '2026-08-10T11:30:00.000Z',
    timezone: 'Europe/Rome',
    recurrence: 'weekly',
    reminders: [{ minutesBefore: 15 }],
    color: '0xFF6A35F0',
    location: 'Rome',
  });

  // Plain ICS roundtrip
  const ics = encodeIcs([ev]);
  assert.ok(ics.includes(`UID:${ev.id}@astraea`));
  const dec = await decodeIcs(ics);
  assert.equal(dec.items.length, 1);
  assert.equal(dec.items[0].isAstraeaOrigin, true);
  assert.equal(dec.items[0].event.id, ev.id);
  assert.equal(dec.items[0].event.title, 'Nostr Conf');
  assert.equal(dec.items[0].event.recurrence, 'weekly');

  // Encrypted .ics.json roundtrip
  const exp = await exportCalendarData([ev], 'calendar-secret-pw');
  assert.ok(exp.filename.endsWith('.ics.json'));
  const imp = await importCalendarData(exp.content, 'calendar-secret-pw');
  assert.equal(imp.items[0].event.id, ev.id);

  // Formstr private event roundtrip
  const user = createTestIdentity();
  const { viewKey, ciphertext } = await encryptFormstrPrivateEvent(ev, user.publicKeyHex);
  const formstrNostrEv = await signWithIdentity(user, {
    kind: 32678,
    tags: [['d', ev.id]],
    content: ciphertext,
  });
  const decFormstr = await decryptFormstrPrivateEvent(formstrNostrEv, viewKey, 'Europe/Rome');
  assert.equal(decFormstr.id, ev.id);
  assert.equal(decFormstr.title, 'Nostr Conf');

  // NIP-52 date-based read
  const nip52 = await signWithIdentity(user, {
    kind: 31922,
    tags: [['d', 'holiday-1'], ['title', 'Public Holiday'], ['start', '2026-08-15'], ['end', '2026-08-15']],
    content: 'Ferragosto',
  });
  const dec52 = decodeNip52Event(nip52);
  assert.equal(dec52.id, 'holiday-1');
  assert.equal(dec52.isAllDay, true);
  assert.equal(dec52.title, 'Public Holiday');
});

test('Android <-> Web Calendar bidirectional sync, deletion tombstone, and stale-client anti-resurrection', async () => {
  const relay = new FakeNostrRelay({ respectNip09: false }); // Test even when relay ignores NIP-09!
  const relayUrl = await relay.start();
  const pool = new RelayPool();
  const user = createTestIdentity();

  const webStorage = await new AccountStorage('calendar_interop', user.publicKeyHex, { forceMemory: true }).open();
  const mgr = new SignerManager();
  await mgr.connect(new Nip07Signer({ win: createMockNip07Window(user) }));
  const sync = new CalendarSyncService({ storage: webStorage, relayPool: pool, signerManager: mgr });

  try {
    // 1. Android creates an event and publishes kind: 30078 (`d: epochs:<id>`)
    const t1 = Math.floor(Date.now() / 1000) * 1000 - 10_000;
    const androidEvent = eventToJson({
      id: 'android-cal-1',
      title: 'Created on Android',
      description: 'From Astraea v1.3.0',
      startTimeUtc: '2026-09-15T14:00:00.000Z',
      endTimeUtc: '2026-09-15T15:00:00.000Z',
      timezone: 'Europe/Rome',
      isAllDay: false,
      recurrence: null,
      reminders: [{ minutesBefore: 30 }],
      color: '0xFF6A35F0',
      deleted: false,
      createdAt: t1,
      updatedAt: t1,
    });
    const androidCt = await nip44Encrypt(JSON.stringify(androidEvent), user.privateKeyHex, user.publicKeyHex);
    const androidSigned = await signWithIdentity(user, {
      kind: CALENDAR_EVENT_KIND,
      created_at: Math.floor(t1 / 1000),
      tags: [['d', eventDTag('android-cal-1')]],
      content: androidCt,
    });
    await pool.publishEvent([relayUrl], androidSigned, { mode: 'all' });

    // 2. Web pulls it and verifies identical semantic content
    const pull1 = await sync.pullRemote([relayUrl]);
    assert.equal(pull1.mergedCount, 1);
    const local1 = await webStorage.getRecord('android-cal-1');
    assert.equal(local1.title, 'Created on Android');
    assert.equal(local1.timezone, 'Europe/Rome');

    // 3. Web edits and publishes back
    const webEdited = createCalendarEvent({ ...local1, title: 'Edited on Web' }, local1);
    await webStorage.putRecord(webEdited.id, webEdited);
    const pubRes = await sync.publishNativeEvent(webEdited, [relayUrl]);
    assert.equal(pubRes.done, true);

    // 4. Web deletes with encrypted tombstone
    const deletedEv = { ...webEdited, deleted: true, synced: false, updatedAt: webEdited.updatedAt + 2000 };
    await webStorage.putRecord(deletedEv.id, deletedEv);
    await sync.publishNativeEvent(deletedEv, [relayUrl]);

    // 5. Stale client tries to replay the old t1 non-deleted event -> relay & web MUST NOT resurrect it!
    await pool.publishEvent([relayUrl], androidSigned, { mode: 'any' });
    const pull2 = await sync.pullRemote([relayUrl]);
    assert.equal(pull2.mergedCount, 0);
    const finalRec = await webStorage.getRecord('android-cal-1');
    assert.equal(finalRec.deleted, true);
  } finally {
    pool.closeAll();
    await webStorage.close();
    await relay.stop();
  }
});

test('Kairos Tasks <-> Astraea Calendar mirror lifecycle (create, update, complete, delete, zero duplicates)', async () => {
  const relay = new FakeNostrRelay();
  const relayUrl = await relay.start();
  const pool = new RelayPool();
  const user = createTestIdentity();

  const tasksStore = await new AccountStorage('tasks_mirror_test', user.publicKeyHex, { forceMemory: true }).open();
  const calStore = await new AccountStorage('cal_mirror_test', user.publicKeyHex, { forceMemory: true }).open();
  const mgr = new SignerManager();
  await mgr.connect(new Nip07Signer({ win: createMockNip07Window(user) }));

  const tasksSync = new TasksSyncService({ storage: tasksStore, relayPool: pool, signerManager: mgr });
  const calSync = new CalendarSyncService({ storage: calStore, relayPool: pool, signerManager: mgr });

  try {
    // 1. Create task with due date + mirrorToCalendar: true
    const task1 = createOrUpdateTask({
      title: 'Pay electricity bill',
      description: 'Account #42',
      dueDate: '2026-10-01T18:00:00.000Z',
      priority: 4,
      color: 'orange',
      reminders: [{ minutesBefore: 60 }],
      mirrorToCalendar: true,
    });
    assert.equal(shouldMirrorToCalendar(task1), true);
    await tasksStore.putRecord(task1.id, task1);
    const pub1 = await tasksSync.processTaskOperation(task1, [relayUrl]);
    assert.equal(pub1.done, true);
    assert.ok(pub1.calendarEventId);

    // 2. Astraea Calendar pulls mirrored event cleanly
    await calSync.pullRemote([relayUrl]);
    const calAll1 = (await calStore.getAllRecords()).filter((e) => !e.deleted);
    assert.equal(calAll1.length, 1);
    assert.equal(calAll1[0].id, task1.id);
    assert.equal(calAll1[0].title, 'Pay electricity bill');
    assert.ok(calAll1[0].description.startsWith('Task from Echoes Tasks'));
    assert.equal(Date.parse(calAll1[0].endTimeUtc) - Date.parse(calAll1[0].startTimeUtc), 1);

    // 3. Change due date -> updates mirror in place (ZERO duplicates)
    const storedTask1 = await tasksStore.getRecord(task1.id);
    const task2 = createOrUpdateTask({ ...storedTask1, dueDate: '2026-10-02T12:00:00.000Z' }, storedTask1);
    await tasksStore.putRecord(task2.id, task2);
    await tasksSync.processTaskOperation(task2, [relayUrl]);

    await calSync.pullRemote([relayUrl]);
    const calAll2 = (await calStore.getAllRecords()).filter((e) => !e.deleted);
    assert.equal(calAll2.length, 1);
    assert.equal(calAll2[0].startTimeUtc, '2026-10-02T12:00:00.000Z');

    // 4. Delete task -> retracts calendar mirror via encrypted tombstone + NIP-09
    const storedTask2 = await tasksStore.getRecord(task1.id);
    const deletedTask = {
      ...storedTask2,
      deleted: true,
      synced: false,
      calendarMirrorRetractionPending: true,
      updatedAt: new Date(Date.parse(storedTask2.updatedAt) + 2000).toISOString(),
    };
    await tasksStore.putRecord(deletedTask.id, deletedTask);
    await tasksSync.processTaskOperation(deletedTask, [relayUrl]);

    await calSync.pullRemote([relayUrl]);
    const calFinal = await calStore.getRecord(task1.id);
    assert.equal(calFinal.deleted, true);
  } finally {
    pool.closeAll();
    await tasksStore.close();
    await calStore.close();
    await relay.stop();
  }
});

test('Echoes Notes sync, opt-in rule, E2EE sharing, recipient edit proposal, conflict guard, and Blossom attachment encryption', async () => {
  const relay = new FakeNostrRelay();
  const relayUrl = await relay.start();
  const pool = new RelayPool();
  const alice = createTestIdentity();
  const bob = createTestIdentity();

  const aliceStore = await new AccountStorage('notes_alice', alice.publicKeyHex, { forceMemory: true }).open();
  const bobStore = await new AccountStorage('notes_bob', bob.publicKeyHex, { forceMemory: true }).open();
  const aliceMgr = new SignerManager();
  const bobMgr = new SignerManager();
  await aliceMgr.connect(new Nip07Signer({ win: createMockNip07Window(alice) }));
  await bobMgr.connect(new Nip07Signer({ win: createMockNip07Window(bob) }));

  // Mock Blossom HTTPS host storing encrypted blobs in memory
  const blossomBlobs = new Map();
  const mockFetch = async (url, init = {}) => {
    if (init.method === 'PUT' && url.endsWith('/upload')) {
      assert.ok(String(init.headers?.Authorization || '').startsWith('Nostr '));
      const blobUrl = `https://cdn.hzrd149.com/blob_${blossomBlobs.size + 1}`;
      blossomBlobs.set(blobUrl, new Uint8Array(init.body));
      return { status: 200, ok: true, text: async () => JSON.stringify({ url: blobUrl }) };
    }
    if (init.method === 'GET' && blossomBlobs.has(url)) {
      const data = blossomBlobs.get(url);
      return { ok: true, status: 200, headers: new Map([['content-length', String(data.length)]]), arrayBuffer: async () => data.buffer };
    }
    return { ok: false, status: 404, headers: new Map(), text: async () => '' };
  };

  const aliceAtt = new AttachmentService({ storage: aliceStore, signerManager: aliceMgr, fetchImpl: mockFetch });
  const bobAtt = new AttachmentService({ storage: bobStore, signerManager: bobMgr, fetchImpl: mockFetch });

  let conflictTriggered = false;
  let editingId = null;
  const aliceSync = new NotesSyncService({
    storage: aliceStore,
    relayPool: pool,
    signerManager: aliceMgr,
    attachmentService: aliceAtt,
    isNoteBeingEdited: (id) => editingId === id,
    onConflict: () => { conflictTriggered = true; },
  });
  const bobSync = new NotesSyncService({
    storage: bobStore,
    relayPool: pool,
    signerManager: bobMgr,
    attachmentService: bobAtt,
  });

  try {
    // 1. Opt-in sync rule: local-only note without explicitSync is NOT uploaded
    const localNote = createNote({ title: 'Draft', body: 'Stays local' });
    await aliceStore.putRecord(localNote.id, localNote);
    const skipRes = await aliceSync.publishNote(localNote, [relayUrl], { explicitSync: false });
    assert.equal(skipRes.skippedLocalOnly, true);

    // 2. Attach encrypted raster image, share with Bob, explicitly sync
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]);
    const att = await aliceAtt.createLocalAttachment(fakePng, { type: 'image', mimeType: 'image/png' });
    const sharedNote = createNote({
      title: 'Shared Plan',
      body: `See [[Second Note]]\n\n![](attachment://${att.id} "medium")`,
      attachments: [att],
      sharedWith: [bob.publicKeyHex],
    });
    await aliceStore.putRecord(sharedNote.id, sharedNote);
    const pubRes = await aliceSync.publishNote(sharedNote, [relayUrl], { explicitSync: true });
    assert.equal(pubRes.done, true);
    assert.equal(pubRes.shareFailures.length, 0);

    // Verify Blossom never saw plaintext bytes
    const storedRemoteCiphertext = [...blossomBlobs.values()][0];
    assert.notDeepEqual(storedRemoteCiphertext, fakePng);

    // 3. Bob pulls shared note, verifies toShareJson stripped sharedWith, and decrypts attachment with SHA-256 verification
    const bobPull = await bobSync.pullRemote([relayUrl]);
    assert.equal(bobPull.mergedCount, 1);
    const bobNote = await bobStore.getRecord(sharedNote.id);
    assert.equal(bobNote.title, 'Shared Plan');
    assert.equal(bobNote.ownerPubkey, alice.publicKeyHex);
    assert.deepEqual(bobNote.sharedWith, []);
    const bobDecryptedPng = await bobAtt.loadDecryptedBytes(bobNote.attachments[0]);
    assert.deepEqual(bobDecryptedPng, fakePng);

    // 4. Bob proposes an edit while Alice is actively editing -> Alice triggers conflict guard instead of silent overwrite!
    const bobEdited = {
      ...bobNote,
      body: 'Bob proposed edit',
      updatedAt: new Date(Date.parse(bobNote.updatedAt) + 5000).toISOString(),
    };
    await bobStore.putRecord(bobEdited.id, bobEdited);
    await bobSync.publishNote(bobEdited, [relayUrl]);

    editingId = sharedNote.id;
    await aliceSync.pullRemote([relayUrl]);
    assert.equal(conflictTriggered, true);
    assert.equal((await aliceStore.getRecord(sharedNote.id)).body.includes('[[Second Note]]'), true);

    // 5. Wikilinks + encrypted export/import roundtrip
    const second = createNote({ title: 'Second Note', body: 'Target' });
    const links = resolveNoteLinks(sharedNote, [sharedNote, second]);
    assert.equal(links.outgoing.length, 1);
    assert.equal(links.outgoing[0].id, second.id);

    const exp = await exportNotesData([sharedNote, second], 'notes-export-pw');
    const imp = await importNotesData(exp.content, 'notes-export-pw');
    assert.equal(imp.length, 2);
  } finally {
    pool.closeAll();
    await aliceStore.close();
    await bobStore.close();
    await relay.stop();
  }
});
