/**
 * Echoes Tasks (Kairos) data model, validation, serialization, and
 * exact Kairos -> Astraea Calendar Mirror payload builder.
 *
 * 100% wire-compatible with upstream `kairos` (`kind: 30789`, `d: checkmarks:<id>`)
 * and `AstraeaCalendarMirror` (`kind: 30078`, `d: epochs:<id>`).
 */

import { uuidV4, nextMonotonicTimestampMs } from '../../packages/echoes_core/ids.js';
import { TASK_COLORS } from '../../packages/echoes_design/colors.js';

export const TASK_EVENT_KIND = 30789;
export const TASK_DELETION_KIND = 5;
export const TASK_DTAG_PREFIX = 'checkmarks:';
export const ASTRAEA_MIRROR_KIND = 30078;
export const ASTRAEA_MIRROR_DTAG_PREFIX = 'epochs:';

export const DEFAULT_TASKS_RELAYS = Object.freeze([
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nostr.mom',
]);

export const SUGGESTED_TASKS_RELAYS = Object.freeze([
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://relay.nostr.band',
  'wss://nostr.mom',
  'wss://relay.snort.social',
]);

export const TASK_REMINDER_PRESETS = Object.freeze([0, 5, 15, 30, 60, 120, 1440]);
export const MAX_TITLE_LEN = 512;
export const MAX_DESC_LEN = 16_384;
export const MAX_TAGS = 32;
export const MAX_TAG_LEN = 64;
export const MAX_REMINDERS = 8;

const VALID_COLORS = new Set(Object.keys(TASK_COLORS));

export function taskDTag(id) {
  return `${TASK_DTAG_PREFIX}${id}`;
}

export function mirrorCalendarDTag(id) {
  return `${ASTRAEA_MIRROR_DTAG_PREFIX}${id}`;
}

function cleanReminders(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const m = typeof r === 'number' ? r : r?.minutesBefore;
    if (!Number.isInteger(m) || m < 0 || m > 525_600 || seen.has(m)) continue;
    seen.add(m);
    out.push({ minutesBefore: m });
    if (out.length >= MAX_REMINDERS) break;
  }
  return out.sort((a, b) => b.minutesBefore - a.minutesBefore);
}

function cleanTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const t of raw) {
    if (typeof t !== 'string') continue;
    const clean = t.trim().slice(0, MAX_TAG_LEN);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function taskFromJson(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid task payload');
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 128) : null;
  const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, MAX_TITLE_LEN) : '';
  if (!id || !title) throw new Error('Task missing required id or title');

  const dueMs = raw.dueDate ? Date.parse(raw.dueDate) : NaN;
  const dueDate = Number.isFinite(dueMs) ? new Date(dueMs).toISOString() : null;

  const nowIso = new Date().toISOString();
  const createdMs = raw.createdAt ? Date.parse(raw.createdAt) : NaN;
  const updatedMs = raw.updatedAt ? Date.parse(raw.updatedAt) : NaN;
  const createdAt = Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : nowIso;
  const updatedAt = Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : createdAt;

  const priorityNum = Number(raw.priority);
  const priority =
    raw.priority != null && Number.isInteger(priorityNum) && priorityNum >= 1 && priorityNum <= 5
      ? priorityNum
      : null;

  const color = typeof raw.color === 'string' && VALID_COLORS.has(raw.color) ? raw.color : null;
  const status = raw.status === 'done' ? 'done' : 'pending';
  const deleted = Boolean(raw.deleted);
  const synced = Boolean(raw.synced);

  // Upstream due-date invariant: no dueDate forces empty reminders & mirrorToCalendar = false
  const reminders = dueDate ? cleanReminders(raw.reminders) : [];
  const mirrorToCalendar = dueDate ? Boolean(raw.mirrorToCalendar) : false;

  return {
    id,
    title,
    description: typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, MAX_DESC_LEN)
      : null,
    dueDate,
    status,
    tags: cleanTags(raw.tags),
    linkedEventId: typeof raw.linkedEventId === 'string' && raw.linkedEventId.trim()
      ? raw.linkedEventId.trim().slice(0, 128)
      : null,
    priority,
    color,
    createdAt,
    updatedAt,
    deleted,
    reminders,
    mirrorToCalendar,
    // Device-local bookkeeping (7 fields excluded from toSyncJson)
    synced,
    nostrEventId: typeof raw.nostrEventId === 'string' ? raw.nostrEventId.slice(0, 128) : null,
    syncOwnerPubkey: typeof raw.syncOwnerPubkey === 'string' ? raw.syncOwnerPubkey.toLowerCase().slice(0, 64) : null,
    deletionRequestPending: raw.deletionRequestPending != null ? Boolean(raw.deletionRequestPending) : deleted && !synced,
    localOnly: Boolean(raw.localOnly),
    calendarNostrEventId: typeof raw.calendarNostrEventId === 'string' ? raw.calendarNostrEventId.slice(0, 128) : null,
    calendarMirrorRetractionPending: Boolean(raw.calendarMirrorRetractionPending),
  };
}

/**
 * Exact 14-field synced wire payload matching upstream `Task.toSyncJson()`.
 */
export function taskToSyncJson(task) {
  const hasDue = Boolean(task.dueDate);
  return {
    id: task.id,
    title: task.title,
    description: task.description ?? null,
    dueDate: task.dueDate ?? null,
    status: task.status === 'done' ? 'done' : 'pending',
    tags: cleanTags(task.tags),
    linkedEventId: task.linkedEventId ?? null,
    priority: task.priority ?? null,
    color: task.color ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    deleted: Boolean(task.deleted),
    reminders: hasDue ? cleanReminders(task.reminders) : [],
    mirrorToCalendar: hasDue ? Boolean(task.mirrorToCalendar) : false,
  };
}

export function createOrUpdateTask(fields, previous = null) {
  const prevMs = previous ? Date.parse(previous.updatedAt) : null;
  const nowMs = nextMonotonicTimestampMs(prevMs);
  const nowIso = new Date(nowMs).toISOString();

  const dueDate = fields.dueDate ? new Date(fields.dueDate).toISOString() : null;
  const localOnly = Boolean(fields.localOnly ?? previous?.localOnly ?? false);
  const mirrorToCalendar = dueDate ? Boolean(fields.mirrorToCalendar ?? previous?.mirrorToCalendar ?? false) : false;

  const wasMirrored = Boolean(previous?.calendarNostrEventId || previous?.mirrorToCalendar);
  const nowMirrored = mirrorToCalendar && !localOnly;

  return taskFromJson({
    id: previous?.id || fields.id || uuidV4(),
    title: fields.title,
    description: fields.description ?? null,
    dueDate,
    status: fields.status ?? previous?.status ?? 'pending',
    tags: fields.tags ?? previous?.tags ?? [],
    linkedEventId: fields.linkedEventId ?? previous?.linkedEventId ?? null,
    priority: fields.priority ?? null,
    color: fields.color ?? null,
    createdAt: previous?.createdAt ?? nowIso,
    updatedAt: nowIso,
    deleted: false,
    reminders: dueDate ? (fields.reminders ?? previous?.reminders ?? []) : [],
    mirrorToCalendar,
    synced: false,
    nostrEventId: previous?.nostrEventId ?? null,
    syncOwnerPubkey: previous?.syncOwnerPubkey ?? fields.syncOwnerPubkey ?? null,
    deletionRequestPending: false,
    localOnly,
    calendarNostrEventId: previous?.calendarNostrEventId ?? null,
    calendarMirrorRetractionPending:
      Boolean(previous?.calendarMirrorRetractionPending) || (wasMirrored && !nowMirrored),
  });
}

/**
 * Exact upstream `AstraeaCalendarMirror.shouldMirror(task)` predicate.
 */
export function shouldMirrorToCalendar(task) {
  return Boolean(task.mirrorToCalendar && !task.localOnly && !task.deleted && task.dueDate);
}

/**
 * Exact upstream `AstraeaCalendarMirror.eventJsonFor(task, deleted)` payload.
 */
export function buildAstraeaMirrorEventJson(task, { deleted = false, timezone = null } = {}) {
  const dueMs = Date.parse(task.dueDate || task.updatedAt);
  const startIso = new Date(dueMs).toISOString();
  const endIso = new Date(dueMs + 1).toISOString(); // Exact upstream +1ms deadline convention
  const desc = task.description
    ? `Task from Echoes Tasks\n\n${task.description}`
    : 'Task from Echoes Tasks';
  const colorArgb = task.color && TASK_COLORS[task.color] ? TASK_COLORS[task.color].argb : '0xFF2196F3';

  return {
    id: task.id,
    title: task.title,
    description: desc,
    startTimeUtc: startIso,
    endTimeUtc: endIso,
    timezone: timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    isAllDay: false,
    recurrence: null,
    recurrenceEnd: null,
    reminders: cleanReminders(task.reminders),
    color: colorArgb,
    location: null,
    synced: false,
    nostrEventId: null,
    syncOwnerPubkey: null,
    deleted: Boolean(deleted),
    createdAt: Date.parse(task.createdAt),
    updatedAt: Date.parse(task.updatedAt),
  };
}

export function sortTasksUpstreamOrder(tasks) {
  return [...tasks].sort((a, b) => {
    const aDue = a.dueDate ? Date.parse(a.dueDate) : null;
    const bDue = b.dueDate ? Date.parse(b.dueDate) : null;
    if (aDue != null && bDue != null) return aDue - bDue;
    if (aDue != null) return -1;
    if (bDue != null) return 1;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });
}
