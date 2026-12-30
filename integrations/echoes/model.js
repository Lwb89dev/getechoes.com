/**
 * Echoes Notes data model, serialization, sharing d-tag derivation,
 * wikilinks/backlinks index, and encrypted JSON export/import.
 *
 * 100% wire-compatible with upstream `echoes` (`kind: 30078`, raw UUID `d` tag,
 * `echoes-share:v1:` / `echoes-share-edit:v1:` sharing, `echoes-notes-YYYY-MM-DD.json`).
 */

import { bytesToHex, isHex64, uuidV4 } from '../../packages/echoes_core/ids.js';
import { sha256, encryptExportEnvelope, decryptExportEnvelope } from '../../packages/echoes_crypto/index.js';
import { NOTE_COLORS } from '../../packages/echoes_design/colors.js';

export const NOTE_EVENT_KIND = 30078;
export const NOTE_DELETION_KIND = 5;
export const BLOSSOM_AUTH_KIND = 24242;
export const NIP98_AUTH_KIND = 27235;
export const CONTROL_TYPE_KEY = '_echoesControl';
export const CONTROL_LEAVE = 'leave';
export const MAX_NOTE_EVENT_CONTENT_CHARS = 200_000;
export const MAX_IMPORT_NOTES = 10_000;
export const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
export const TIMESTAMP_MATCH_TOLERANCE_MS = 2000;
export const MAX_FUTURE_SKEW_SEC = 10 * 60;

export const DEFAULT_NOTES_RELAYS = Object.freeze([
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://offchain.pub',
  'wss://nostr.mom',
]);

export const BUILT_IN_UPLOAD_PROVIDERS = Object.freeze([
  { id: 'blossom_hzrd149', label: 'cdn.hzrd149.com (Blossom)', protocol: 'blossom', baseUrl: 'https://cdn.hzrd149.com' },
  { id: 'blossom_nostr_download', label: 'nostr.download (Blossom)', protocol: 'blossom', baseUrl: 'https://nostr.download' },
]);

const VALID_NOTE_COLORS = new Set(Object.keys(NOTE_COLORS));

/**
 * Exact upstream domain-separated sharing d-tags (`lib/utils/note_sharing.dart`).
 */
export async function computeShareDTag(recipientPubHex, noteId) {
  const input = `echoes-share:v1:${recipientPubHex.toLowerCase()}:${noteId}`;
  return bytesToHex(await sha256(new TextEncoder().encode(input)));
}

export async function computeShareEditDTag(ownerPubHex, noteId) {
  const input = `echoes-share-edit:v1:${ownerPubHex.toLowerCase()}:${noteId}`;
  return bytesToHex(await sha256(new TextEncoder().encode(input)));
}

export function attachmentFromJson(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : uuidV4();
  const type = raw.type === 'audio' ? 'audio' : 'image';
  return {
    id,
    type,
    localPath: typeof raw.localPath === 'string' ? raw.localPath : null,
    url: typeof raw.url === 'string' ? raw.url : null,
    decryptionKeyBase64: typeof raw.decryptionKeyBase64 === 'string' ? raw.decryptionKeyBase64 : null,
    decryptionNonceBase64: typeof raw.decryptionNonceBase64 === 'string' ? raw.decryptionNonceBase64 : null,
    encryptionAlgorithm: typeof raw.encryptionAlgorithm === 'string' ? raw.encryptionAlgorithm : 'aes-gcm',
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : type === 'audio' ? 'audio/mp4' : 'image/png',
    sizeBytes: Number.isFinite(Number(raw.sizeBytes)) ? Number(raw.sizeBytes) : null,
    sha256OfEncrypted: typeof raw.sha256OfEncrypted === 'string' ? raw.sha256OfEncrypted.toLowerCase() : null,
    durationSeconds: Number.isFinite(Number(raw.durationSeconds)) ? Number(raw.durationSeconds) : null,
    width: Number.isFinite(Number(raw.width)) ? Number(raw.width) : null,
    height: Number.isFinite(Number(raw.height)) ? Number(raw.height) : null,
    recordedAt: typeof raw.recordedAt === 'string' ? raw.recordedAt : null,
  };
}

export function attachmentWithoutLocalPath(att) {
  return { ...att, localPath: null };
}

export function noteFromJson(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid note payload');
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  if (!id) throw new Error('Note missing id');

  const nowIso = new Date().toISOString();
  const createdMs = raw.createdAt ? Date.parse(raw.createdAt) : NaN;
  const updatedMs = raw.updatedAt ? Date.parse(raw.updatedAt) : NaN;
  const entryMs = raw.entryDate ? Date.parse(raw.entryDate) : NaN;

  const items = Array.isArray(raw.items)
    ? raw.items
        .filter((it) => it && typeof it === 'object')
        .map((it) => ({ text: String(it.text ?? ''), done: Boolean(it.done) }))
    : [];

  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.map(attachmentFromJson).filter(Boolean)
    : [];

  const sharedWith = Array.isArray(raw.sharedWith)
    ? [...new Set(raw.sharedWith.map((p) => String(p).toLowerCase()).filter(isHex64))]
    : [];

  const color = typeof raw.color === 'string' && VALID_NOTE_COLORS.has(raw.color) ? raw.color : null;

  return {
    id,
    title: typeof raw.title === 'string' ? raw.title : '',
    body: typeof raw.body === 'string' ? raw.body : '',
    items,
    isChecklist: Boolean(raw.isChecklist),
    attachments,
    createdAt: Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : nowIso,
    updatedAt: Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : nowIso,
    synced: Boolean(raw.synced),
    nostrEventId: typeof raw.nostrEventId === 'string' ? raw.nostrEventId : null,
    isDiaryEntry: Boolean(raw.isDiaryEntry),
    entryDate: Number.isFinite(entryMs) ? new Date(entryMs).toISOString() : null,
    color,
    ownerPubkey: typeof raw.ownerPubkey === 'string' && isHex64(raw.ownerPubkey.toLowerCase())
      ? raw.ownerPubkey.toLowerCase()
      : null,
    sharedWith,
  };
}

/**
 * Strips `sharedWith`, `ownerPubkey`, `synced`, `nostrEventId`, and attachment `localPath`
 * matching upstream `Note.toShareJson()`.
 */
export function noteToShareJson(note) {
  return {
    id: note.id,
    title: note.title,
    body: note.body,
    items: note.items,
    isChecklist: note.isChecklist,
    attachments: (note.attachments || []).map(attachmentWithoutLocalPath),
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    isDiaryEntry: note.isDiaryEntry,
    entryDate: note.entryDate,
    color: note.color,
  };
}

export function noteToExportJson(note) {
  return {
    ...note,
    attachments: (note.attachments || []).map(attachmentWithoutLocalPath),
  };
}

export function createNote(fields = {}, previous = null) {
  const nowIso = new Date().toISOString();
  return noteFromJson({
    id: previous?.id || fields.id || uuidV4(),
    title: fields.title ?? previous?.title ?? '',
    body: fields.body ?? previous?.body ?? '',
    items: fields.items ?? previous?.items ?? [],
    isChecklist: fields.isChecklist ?? previous?.isChecklist ?? false,
    attachments: fields.attachments ?? previous?.attachments ?? [],
    createdAt: previous?.createdAt ?? nowIso,
    updatedAt: nowIso,
    synced: false,
    nostrEventId: previous?.nostrEventId ?? null,
    isDiaryEntry: fields.isDiaryEntry ?? previous?.isDiaryEntry ?? false,
    entryDate: fields.entryDate ?? previous?.entryDate ?? (fields.isDiaryEntry ? nowIso : null),
    color: fields.color !== undefined ? fields.color : (previous?.color ?? null),
    ownerPubkey: previous?.ownerPubkey ?? fields.ownerPubkey ?? null,
    sharedWith: fields.sharedWith ?? previous?.sharedWith ?? [],
  });
}

// ---------- Wikilinks, Backlinks & Excerpts ----------

export function bodyWithoutAttachmentTokens(body) {
  return String(body || '')
    .replace(/!\[[^\]]{0,300}\]\(attachment:\/\/[^)]{1,300}\)/g, '')
    .trim();
}

export function plainNoteExcerpt(note, maxLen = 160) {
  if (note.isChecklist) {
    const open = (note.items || []).filter((i) => !i.done).map((i) => `☐ ${i.text}`);
    const done = (note.items || []).filter((i) => i.done).map((i) => `☑ ${i.text}`);
    return [...open, ...done].slice(0, 4).join('\n');
  }
  const clean = bodyWithoutAttachmentTokens(note.body)
    .replace(/\[\[([^|\]]{1,300})(?:\|[^\]]{1,300})?\]\]/g, '$1')
    .replace(/\+\+([^+]+)\+\+/g, '$1')
    .replace(/[#*_~`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/**
 * Extracts outgoing links (`[[Title]]`, `[[Title|id]]`, `[Label](echoes:id)`)
 * and resolves them against the note collection.
 */
export function resolveNoteLinks(note, allNotes) {
  const byId = new Map(allNotes.map((n) => [n.id, n]));
  const byTitle = new Map();
  for (const n of allNotes) {
    const t = (n.title || '').trim().toLowerCase();
    if (!t) continue;
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(n);
  }

  const outgoing = [];
  const seenOut = new Set();
  const text = String(note.body || '');

  const wikiRe = /\[\[([^|\]]{1,300})(?:\|([^\]]{1,300}))?\]\]/g;
  let m;
  while ((m = wikiRe.exec(text)) !== null) {
    const label = m[1].trim();
    const explicitId = m[2]?.trim();
    let target = explicitId ? byId.get(explicitId) : null;
    if (!target) {
      const candidates = byTitle.get(label.toLowerCase()) || [];
      if (candidates.length === 1) target = candidates[0];
    }
    if (target && target.id !== note.id && !seenOut.has(target.id)) {
      seenOut.add(target.id);
      outgoing.push(target);
    }
  }

  const mdRe = /\[([^\]]{1,1000})\]\(echoes:([^)]{1,300})\)/g;
  while ((m = mdRe.exec(text)) !== null) {
    const target = byId.get(m[2].trim());
    if (target && target.id !== note.id && !seenOut.has(target.id)) {
      seenOut.add(target.id);
      outgoing.push(target);
    }
  }

  const backlinks = [];
  const myTitle = (note.title || '').trim().toLowerCase();
  for (const other of allNotes) {
    if (other.id === note.id) continue;
    const b = String(other.body || '');
    const linksById = b.includes(`|${note.id}]]`) || b.includes(`(echoes:${note.id})`);
    const linksByTitle = myTitle && b.toLowerCase().includes(`[[${myTitle}]]`);
    if (linksById || linksByTitle) backlinks.push(other);
  }

  return { outgoing, backlinks };
}

// ---------- Upstream-Compatible Export / Import (`echoes-notes-YYYY-MM-DD.json`) ----------

export async function exportNotesData(notes, password = '') {
  const exportedAt = new Date().toISOString();
  const dateStamp = exportedAt.slice(0, 10);
  const filename = `echoes-notes-${dateStamp}.json`;
  const cleanNotes = notes.map(noteToExportJson);

  if (password && password.length > 0) {
    const env = await encryptExportEnvelope(JSON.stringify(cleanNotes), password, exportedAt);
    return { filename, content: JSON.stringify(env, null, 2) };
  }
  return {
    filename,
    content: JSON.stringify({ version: 1, exportedAt, encrypted: false, notes: cleanNotes }, null, 2),
  };
}

export async function importNotesData(rawText, password = '') {
  if (rawText.length > MAX_IMPORT_BYTES) throw new Error('Import file exceeds 50 MiB limit');
  const parsed = JSON.parse(rawText);
  if (!parsed || parsed.version !== 1) throw new Error('Unsupported notes export version');

  let rawNotes;
  if (parsed.encrypted === true) {
    if (!password) throw new Error('PASSWORD_REQUIRED');
    const decrypted = await decryptExportEnvelope(parsed, password);
    rawNotes = JSON.parse(decrypted);
  } else {
    rawNotes = parsed.notes;
  }
  if (!Array.isArray(rawNotes)) throw new Error('Malformed notes array');
  if (rawNotes.length > MAX_IMPORT_NOTES) throw new Error(`Import exceeds ${MAX_IMPORT_NOTES} notes limit`);

  return rawNotes.map((n) => {
    const parsedNote = noteFromJson(n);
    parsedNote.attachments = parsedNote.attachments.map(attachmentWithoutLocalPath);
    return parsedNote;
  });
}
