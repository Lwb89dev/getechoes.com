/**
 * Echoes Calendar (Astraea) data model, serialization, validation, and
 * DST-aware recurrence expansion.
 *
 * 100% wire-compatible with upstream `astraea` (`kind: 30078`, `d: epochs:<id>`)
 * and verified against `tests/fixtures/wire_payloads.json`.
 */

import { uuidV4, isHex64, nextMonotonicTimestampMs } from '../../packages/echoes_core/ids.js';
import { cssHexToArgb } from '../../packages/echoes_design/colors.js';

export const CALENDAR_EVENT_KIND = 30078;
export const CALENDAR_DELETION_KIND = 5;
export const CALENDAR_DTAG_PREFIX = 'epochs:';
export const INVITE_DTAG_PREFIX = 'astraea-invite:v1:';
export const VALID_RECURRENCES = new Set(['daily', 'weekly', 'monthly', 'yearly']);
export const REMINDER_PRESETS_MINUTES = Object.freeze([0, 5, 15, 30, 60, 120, 1440]);
export const PLACE_SCHEMA_ID = 'lwb.place/1';

export const DEFAULT_CALENDAR_RELAYS = Object.freeze([
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://offchain.pub',
  'wss://relay.formstr.app',
  'wss://relay.primal.net',
  'wss://nostr.mom',
]);

export const SUGGESTED_CALENDAR_RELAYS = Object.freeze([
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://offchain.pub',
  'wss://relay.formstr.app',
  'wss://relay.primal.net',
  'wss://relay.nostr.band',
  'wss://nostr.mom',
  'wss://relay.snort.social',
]);

export function eventDTag(id) {
  return `${CALENDAR_DTAG_PREFIX}${id}`;
}

/** Largest time a JavaScript Date can hold; `toISOString()` throws beyond it. */
export const MAX_DATE_MS = 8.64e15;

export function parseTimestampMs(raw, fallbackMs = Date.now()) {
  const ms = parseRawTimestampMs(raw);
  return Math.abs(ms) <= MAX_DATE_MS ? ms : fallbackMs;
}

function parseRawTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Handle Unix seconds defensively alongside epoch milliseconds
    return Math.abs(raw) > 1e11 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    // Normalize Dart 6-digit microsecond ISO timestamps (e.g. .123456Z -> .123Z)
    const normalized = trimmed.replace(/\.(\d{3})\d+(Z|[+-]\d\d:?\d\d)?$/, '.$1$2');
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms)) return ms;
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return Math.abs(num) > 1e11 ? Math.trunc(num) : Math.trunc(num * 1000);
    }
  }
  return NaN;
}

export function parsePlace(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.schema !== PLACE_SCHEMA_ID) return null;
  const lat = Number(raw.latitude);
  const lon = Number(raw.longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return null;
  if (typeof raw.source !== 'string' || !raw.source.trim()) return null;

  const cleanText = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : undefined);
  const cleanToken = (v) =>
    typeof v === 'string' && /^[A-Za-z0-9_:-]{1,64}$/.test(v.trim()) ? v.trim() : undefined;

  const place = {
    schema: PLACE_SCHEMA_ID,
    latitude: lat,
    longitude: lon,
    source: raw.source.trim().slice(0, 64),
  };
  if (cleanText(raw.name)) place.name = cleanText(raw.name);
  if (cleanText(raw.displayName)) place.displayName = cleanText(raw.displayName);
  if (raw.osmType === 'node' || raw.osmType === 'way' || raw.osmType === 'relation') {
    place.osmType = raw.osmType;
  }
  if (Number.isInteger(raw.osmId) && raw.osmId > 0) place.osmId = raw.osmId;
  if (cleanToken(raw.osmCategory)) place.osmCategory = cleanToken(raw.osmCategory);
  if (cleanToken(raw.osmSubtype)) place.osmSubtype = cleanToken(raw.osmSubtype);
  return place;
}

export function parseAttendees(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const pk = typeof item.pubkeyHex === 'string' ? item.pubkeyHex.trim().toLowerCase() : '';
    if (!isHex64(pk) || seen.has(pk)) continue;
    seen.add(pk);
    const status =
      item.status === 'accepted' || item.status === 'declined' ? item.status : 'invited';
    out.push({
      pubkeyHex: pk,
      npub: typeof item.npub === 'string' ? item.npub.trim() : '',
      ...(typeof item.displayName === 'string' && item.displayName.trim()
        ? { displayName: item.displayName.trim().slice(0, 100) }
        : {}),
      ...(typeof item.nip05 === 'string' && item.nip05.trim()
        ? { nip05: item.nip05.trim().slice(0, 256) }
        : {}),
      ...(typeof item.picture === 'string' && item.picture.trim()
        ? { picture: item.picture.trim().slice(0, 1024) }
        : {}),
      status,
      ...(item.inviteSentAt != null
        ? { inviteSentAt: parseTimestampMs(item.inviteSentAt) }
        : {}),
    });
  }
  return out;
}

export function parseReminders(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const mins = typeof r === 'number' ? r : r?.minutesBefore;
    if (!Number.isInteger(mins) || mins < 0 || mins > 525_600) continue;
    if (seen.has(mins)) continue;
    seen.add(mins);
    out.push({ minutesBefore: mins });
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * Parses an upstream Astraea `Event` JSON object (including historical ISO timestamps,
 * unknown recurrences degrading to null, and unknown future fields ignored safely).
 */
export function eventFromJson(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid event payload');
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 128) : null;
  if (!id) throw new Error('Event missing id');

  const startMs = parseTimestampMs(raw.startTimeUtc, NaN);
  const endMs = parseTimestampMs(raw.endTimeUtc, NaN);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new Error('Event missing valid startTimeUtc/endTimeUtc');
  }

  const nowMs = Date.now();
  const createdAt = parseTimestampMs(raw.createdAt, nowMs);
  const updatedAt = parseTimestampMs(raw.updatedAt, createdAt);
  const recRaw = typeof raw.recurrence === 'string' ? raw.recurrence.toLowerCase() : null;
  const recurrence = recRaw && VALID_RECURRENCES.has(recRaw) ? recRaw : null;
  const recurrenceEnd =
    recurrence && raw.recurrenceEnd != null && Number.isFinite(parseTimestampMs(raw.recurrenceEnd, NaN))
      ? new Date(parseTimestampMs(raw.recurrenceEnd)).toISOString()
      : null;

  const ev = {
    id,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 512) : '',
    description: typeof raw.description === 'string' ? raw.description.slice(0, 32_768) : '',
    startTimeUtc: new Date(startMs).toISOString(),
    endTimeUtc: new Date(Math.max(startMs, endMs)).toISOString(),
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim().slice(0, 100) : 'UTC',
    isAllDay: Boolean(raw.isAllDay),
    recurrence,
    recurrenceEnd,
    reminders: parseReminders(raw.reminders),
    color: cssHexToArgb(raw.color, '0xFF2196F3'),
    location: typeof raw.location === 'string' && raw.location.trim() ? raw.location.trim().slice(0, 500) : null,
    place: parsePlace(raw.place),
    attendees: parseAttendees(raw.attendees),
    synced: Boolean(raw.synced),
    nostrEventId: typeof raw.nostrEventId === 'string' ? raw.nostrEventId : null,
    syncOwnerPubkey: typeof raw.syncOwnerPubkey === 'string' ? raw.syncOwnerPubkey.toLowerCase() : null,
    formstrViewKey: typeof raw.formstrViewKey === 'string' ? raw.formstrViewKey : null,
    formstrEventId: typeof raw.formstrEventId === 'string' ? raw.formstrEventId : null,
    formstrCalendarId: typeof raw.formstrCalendarId === 'string' ? raw.formstrCalendarId : null,
    deleted: Boolean(raw.deleted),
    createdAt,
    updatedAt,
  };
  return ev;
}

/**
 * Serializes an `Event` into the exact upstream Astraea JSON contract.
 */
export function eventToJson(ev) {
  const out = {
    id: ev.id,
    title: ev.title || '',
    description: ev.description || '',
    startTimeUtc: new Date(ev.startTimeUtc).toISOString(),
    endTimeUtc: new Date(ev.endTimeUtc).toISOString(),
    timezone: ev.timezone || 'UTC',
    isAllDay: Boolean(ev.isAllDay),
    recurrence: ev.recurrence && VALID_RECURRENCES.has(ev.recurrence) ? ev.recurrence : null,
    recurrenceEnd: ev.recurrenceEnd ? new Date(ev.recurrenceEnd).toISOString() : null,
    reminders: parseReminders(ev.reminders),
    color: cssHexToArgb(ev.color, '0xFF6A35F0'),
    location: ev.location || null,
    synced: Boolean(ev.synced),
    nostrEventId: ev.nostrEventId || null,
    syncOwnerPubkey: ev.syncOwnerPubkey || null,
    deleted: Boolean(ev.deleted),
    createdAt: parseTimestampMs(ev.createdAt),
    updatedAt: parseTimestampMs(ev.updatedAt),
  };
  if (ev.place) out.place = ev.place;
  if (Array.isArray(ev.attendees) && ev.attendees.length > 0) out.attendees = ev.attendees;
  if (ev.formstrViewKey) out.formstrViewKey = ev.formstrViewKey;
  if (ev.formstrEventId) out.formstrEventId = ev.formstrEventId;
  if (ev.formstrCalendarId) out.formstrCalendarId = ev.formstrCalendarId;
  return out;
}

export function createCalendarEvent(fields, previousEvent = null) {
  const nowMs = nextMonotonicTimestampMs(previousEvent?.updatedAt ?? null);
  const startIso = new Date(fields.startTimeUtc).toISOString();
  const endMs = Math.max(Date.parse(startIso), Date.parse(fields.endTimeUtc));
  return eventFromJson({
    id: previousEvent?.id || fields.id || uuidV4(),
    title: (fields.title || '').trim(),
    description: fields.description || '',
    startTimeUtc: startIso,
    endTimeUtc: new Date(endMs).toISOString(),
    timezone: fields.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    isAllDay: Boolean(fields.isAllDay),
    recurrence: fields.recurrence || null,
    recurrenceEnd: fields.recurrenceEnd || null,
    reminders: fields.reminders || [],
    color: fields.color || previousEvent?.color || '0xFF6A35F0',
    location: fields.location || null,
    place: fields.location === previousEvent?.location ? (fields.place ?? previousEvent?.place ?? null) : (fields.place ?? null),
    attendees: fields.attendees ?? previousEvent?.attendees ?? [],
    synced: false,
    nostrEventId: previousEvent?.nostrEventId ?? null,
    syncOwnerPubkey: previousEvent?.syncOwnerPubkey ?? fields.syncOwnerPubkey ?? null,
    formstrViewKey: previousEvent?.formstrViewKey ?? null,
    formstrEventId: previousEvent?.formstrEventId ?? null,
    formstrCalendarId: previousEvent?.formstrCalendarId ?? null,
    deleted: false,
    createdAt: previousEvent?.createdAt ?? nowMs,
    updatedAt: nowMs,
  });
}

// ---------- DST-Aware Wall-Clock Recurrence Expansion ----------

function getZonedParts(dateMs, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(dateMs)).map((p) => [p.type, p.value]));
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour === '24' ? '0' : parts.hour),
      minute: Number(parts.minute),
      second: Number(parts.second),
    };
  } catch {
    const d = new Date(dateMs);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
    };
  }
}

/**
 * Converts a wall-clock tuple in an IANA `timeZone` back to UTC epoch ms
 * (two-pass offset refinement handles DST transitions cleanly).
 */
export function zonedWallClockToUtcMs({ year, month, day, hour, minute, second = 0 }, timeZone) {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!timeZone || timeZone === 'UTC') return guessUtc;
  let candidate = guessUtc;
  for (let pass = 0; pass < 2; pass++) {
    const p = getZonedParts(candidate, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = guessUtc - asUtc;
    if (diff === 0) break;
    candidate += diff;
  }
  return candidate;
}

function daysInMonth(year, month1Based) {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function stepWallClock(anchorParts, recurrence, step) {
  if (recurrence === 'daily') {
    const d = new Date(Date.UTC(anchorParts.year, anchorParts.month - 1, anchorParts.day + step));
    return { ...anchorParts, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  }
  if (recurrence === 'weekly') {
    const d = new Date(Date.UTC(anchorParts.year, anchorParts.month - 1, anchorParts.day + step * 7));
    return { ...anchorParts, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  }
  if (recurrence === 'monthly') {
    const totalMonths = anchorParts.year * 12 + (anchorParts.month - 1) + step;
    const year = Math.floor(totalMonths / 12);
    const month = (totalMonths % 12) + 1;
    const day = Math.min(anchorParts.day, daysInMonth(year, month));
    return { ...anchorParts, year, month, day };
  }
  if (recurrence === 'yearly') {
    const year = anchorParts.year + step;
    const day = Math.min(anchorParts.day, daysInMonth(year, anchorParts.month));
    return { ...anchorParts, year, day };
  }
  return anchorParts;
}

/**
 * Expands an event into concrete occurrences overlapping `[rangeStartMs, rangeEndMs)`.
 * Handles point events (`start == end`, e.g. Kairos mirrored tasks) and preserves
 * wall-clock times across DST changes in `event.timezone`.
 */
export function expandOccurrences(event, rangeStartMs, rangeEndMs, maxOccurrences = 400) {
  if (event.deleted) return [];
  const startMs = Date.parse(event.startTimeUtc);
  const endMs = Date.parse(event.endTimeUtc);
  const durationMs = Math.max(0, endMs - startMs);
  const isPoint = durationMs <= 1; // Kairos uses end = start + 1ms or start == end

  const overlaps = (s, e) =>
    isPoint ? s >= rangeStartMs && s < rangeEndMs : s < rangeEndMs && e > rangeStartMs;

  if (!event.recurrence || !VALID_RECURRENCES.has(event.recurrence)) {
    return overlaps(startMs, endMs)
      ? [{ event, startMs, endMs, isPoint, isRecurringInstance: false }]
      : [];
  }

  const limitEndMs = event.recurrenceEnd
    ? Math.min(rangeEndMs, Date.parse(event.recurrenceEnd) + 86_400_000)
    : rangeEndMs;
  const anchorParts = getZonedParts(startMs, event.timezone || 'UTC');
  const results = [];

  // Jump close to rangeStart for old recurring events so we don't iterate thousands of past days
  let step = 0;
  if (startMs + durationMs < rangeStartMs) {
    const deltaDays = Math.floor((rangeStartMs - startMs - durationMs) / 86_400_000);
    if (event.recurrence === 'daily') step = Math.max(0, deltaDays - 2);
    else if (event.recurrence === 'weekly') step = Math.max(0, Math.floor(deltaDays / 7) - 2);
    else if (event.recurrence === 'monthly') step = Math.max(0, Math.floor(deltaDays / 31) - 2);
    else if (event.recurrence === 'yearly') step = Math.max(0, Math.floor(deltaDays / 366) - 1);
  }

  for (let guard = 0; guard < 2000 && results.length < maxOccurrences; guard++, step++) {
    const nextParts = stepWallClock(anchorParts, event.recurrence, step);
    const occStart = step === 0 ? startMs : zonedWallClockToUtcMs(nextParts, event.timezone || 'UTC');
    if (event.recurrenceEnd && occStart > Date.parse(event.recurrenceEnd)) break;
    if (occStart >= limitEndMs) break;
    const occEnd = occStart + durationMs;
    if (overlaps(occStart, occEnd)) {
      results.push({
        event,
        startMs: occStart,
        endMs: occEnd,
        isPoint,
        isRecurringInstance: step > 0,
      });
    }
  }
  return results;
}
