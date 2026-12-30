/**
 * RFC 5545 iCalendar (.ics) encoder/decoder + Astraea encrypted `.ics.json`
 * backup support (PBKDF2-HMAC-SHA256 210k + AES-256-GCM).
 *
 * Wire-compatible with `upstream/astraea/lib/utils/ics.dart`.
 */

import { uuidV5, UUID_NAMESPACE_URL } from '../../packages/echoes_core/ids.js';
import { encryptExportEnvelope, decryptExportEnvelope } from '../../packages/echoes_crypto/aes_gcm.js';
import {
  eventFromJson,
  PLACE_SCHEMA_ID,
  VALID_RECURRENCES,
  zonedWallClockToUtcMs,
} from './model.js';

const WINDOWS_TZ_MAP = Object.freeze({
  'UTC': 'UTC',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris',
  'Central European Standard Time': 'Europe/Warsaw',
  'E. Europe Standard Time': 'Europe/Bucharest',
  'FLE Standard Time': 'Europe/Kiev',
  'GTB Standard Time': 'Europe/Athens',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'China Standard Time': 'Asia/Shanghai',
  'AUS Eastern Standard Time': 'Australia/Sydney',
});

function escapeIcsText(s) {
  return String(s || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function unescapeIcsText(s) {
  return String(s || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function formatUtcStamp(dateLike) {
  const d = new Date(dateLike);
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  );
}

function formatUtcDate(dateLike) {
  const d = new Date(dateLike);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

export function encodeIcs(events) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Astraea//Calendar on Nostr//EN',
    'CALSCALE:GREGORIAN',
  ];

  for (const ev of events) {
    if (ev.deleted) continue;
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${ev.id}@astraea`);
    lines.push(`DTSTAMP:${formatUtcStamp(ev.updatedAt)}`);
    lines.push(`CREATED:${formatUtcStamp(ev.createdAt)}`);
    lines.push(`LAST-MODIFIED:${formatUtcStamp(ev.updatedAt)}`);
    lines.push(`SUMMARY:${escapeIcsText(ev.title)}`);
    if (ev.description) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
    if (ev.location) lines.push(`LOCATION:${escapeIcsText(ev.location)}`);
    if (ev.place) lines.push(`GEO:${ev.place.latitude};${ev.place.longitude}`);

    if (ev.isAllDay) {
      lines.push(`DTSTART;VALUE=DATE:${formatUtcDate(ev.startTimeUtc)}`);
      const endPlusDay = Date.parse(ev.endTimeUtc) + 86_400_000;
      lines.push(`DTEND;VALUE=DATE:${formatUtcDate(endPlusDay)}`);
    } else {
      lines.push(`DTSTART:${formatUtcStamp(ev.startTimeUtc)}`);
      lines.push(`DTEND:${formatUtcStamp(ev.endTimeUtc)}`);
    }

    if (ev.timezone) lines.push(`X-ASTRAEA-TZ:${ev.timezone}`);
    if (ev.color) lines.push(`X-ASTRAEA-COLOR:${ev.color}`);

    if (ev.recurrence && VALID_RECURRENCES.has(ev.recurrence)) {
      let rrule = `FREQ=${ev.recurrence.toUpperCase()}`;
      if (ev.recurrenceEnd) rrule += `;UNTIL=${formatUtcStamp(ev.recurrenceEnd)}`;
      lines.push(`RRULE:${rrule}`);
    }

    for (const rem of ev.reminders || []) {
      const m = rem.minutesBefore;
      const trigger = m === 0 ? 'PT0S' : m % 1440 === 0 ? `-P${m / 1440}D` : `-PT${m}M`;
      lines.push('BEGIN:VALARM');
      lines.push('ACTION:DISPLAY');
      lines.push(`TRIGGER:${trigger}`);
      lines.push(`DESCRIPTION:${escapeIcsText(ev.title || 'Reminder')}`);
      lines.push('END:VALARM');
    }

    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.join('\r\n')}\r\n`;
}

function resolveIcsTimezone(rawTz) {
  if (!rawTz) return 'UTC';
  const cleaned = rawTz.slice(0, 200).replace(/^"|"$/g, '').trim();
  if (WINDOWS_TZ_MAP[cleaned]) return WINDOWS_TZ_MAP[cleaned];
  // Handle path-prefixed zones like /mozilla.org/20050126_1/Europe/Rome
  const ianaMatch = cleaned.match(/([A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)$/);
  return ianaMatch ? ianaMatch[1] : cleaned;
}

function parseIcsDate(value, params = {}) {
  const v = value.trim();
  if (/^\d{8}$/.test(v) || params.VALUE === 'DATE') {
    const y = Number(v.slice(0, 4));
    const m = Number(v.slice(4, 6));
    const d = Number(v.slice(6, 8));
    return { ms: Date.UTC(y, m - 1, d, 0, 0, 0), isDate: true };
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!m) return null;
  const [, yr, mo, dy, hr, mi, sc, z] = m;
  if (z === 'Z') {
    return { ms: Date.UTC(+yr, +mo - 1, +dy, +hr, +mi, +sc), isDate: false };
  }
  const tz = resolveIcsTimezone(params.TZID || 'UTC');
  return {
    ms: zonedWallClockToUtcMs({ year: +yr, month: +mo, day: +dy, hour: +hr, minute: +mi, second: +sc }, tz),
    isDate: false,
    tz,
  };
}

function parseTriggerMinutes(trigger) {
  const t = trigger.trim().toUpperCase();
  if (t === 'PT0S' || t === 'PT0M' || t === 'P0D' || t === '-PT0S') return 0;
  const m = t.match(/^-P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const weeks = Number(m[1] || 0);
  const days = Number(m[2] || 0);
  const hours = Number(m[3] || 0);
  const mins = Number(m[4] || 0);
  const secs = Number(m[5] || 0);
  return weeks * 10080 + days * 1440 + hours * 60 + mins + Math.round(secs / 60);
}

export async function decodeIcs(icsText) {
  // Unfold RFC 5545 folded lines (CRLF/LF followed by space or tab)
  const unfolded = String(icsText || '').replace(/\r?\n[ \t]/g, '');
  const rawLines = unfolded.split(/\r?\n/);

  const imported = [];
  let inEvent = false;
  let inAlarm = false;
  let cur = null;
  let recurrencesSimplified = 0;

  for (const line of rawLines) {
    if (line === 'BEGIN:VEVENT') {
      inEvent = true;
      inAlarm = false;
      cur = { reminders: [], isAstraeaOrigin: false, simplified: false };
      continue;
    }
    if (line === 'END:VEVENT' && inEvent && cur) {
      inEvent = false;
      if (cur.startMs != null) {
        let id;
        const uid = cur.uid || '';
        const astraeaMatch = uid.match(/^(.+)@(astraea|epochs)$/i);
        if (astraeaMatch) {
          id = astraeaMatch[1];
          cur.isAstraeaOrigin = true;
        } else {
          const seed = cur.recurrenceId ? `astraea:ics-import:${uid}|${cur.recurrenceId}` : `astraea:ics-import:${uid || `${cur.summary}:${cur.startMs}`}`;
          id = await uuidV5(UUID_NAMESPACE_URL, seed);
        }

        let endMs = cur.endMs ?? (cur.isAllDay ? cur.startMs : cur.startMs + 3_600_000);
        if (cur.isAllDay && cur.endMs != null && cur.endMs > cur.startMs) {
          endMs = cur.endMs - 86_400_000;
        }
        if (endMs < cur.startMs) endMs = cur.startMs;

        if (cur.simplified) recurrencesSimplified++;

        const ev = eventFromJson({
          id,
          title: cur.summary || 'Untitled event',
          description: cur.description || '',
          startTimeUtc: new Date(cur.startMs).toISOString(),
          endTimeUtc: new Date(endMs).toISOString(),
          timezone: cur.tz || 'UTC',
          isAllDay: Boolean(cur.isAllDay),
          recurrence: cur.recurrence || null,
          recurrenceEnd: cur.recurrenceEnd || null,
          reminders: cur.reminders,
          color: cur.color || '0xFF6A35F0',
          location: cur.location || null,
          place: cur.place || null,
          synced: false,
          deleted: false,
          createdAt: cur.createdAt ?? cur.dtstamp ?? Date.now(),
          updatedAt: cur.lastModified ?? cur.dtstamp ?? Date.now(),
        });
        imported.push({ event: ev, isAstraeaOrigin: cur.isAstraeaOrigin });
      }
      cur = null;
      continue;
    }
    if (!inEvent || !cur) continue;

    if (line === 'BEGIN:VALARM') { inAlarm = true; continue; }
    if (line === 'END:VALARM') { inAlarm = false; continue; }

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const head = line.slice(0, colonIdx);
    const val = line.slice(colonIdx + 1);
    const [propNameRaw, ...paramParts] = head.split(';');
    const prop = propNameRaw.toUpperCase();
    const params = {};
    for (const p of paramParts) {
      const eq = p.indexOf('=');
      if (eq !== -1) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1);
    }

    if (inAlarm) {
      if (prop === 'TRIGGER') {
        const mins = parseTriggerMinutes(val);
        if (mins != null) cur.reminders.push({ minutesBefore: mins });
      }
      continue;
    }

    switch (prop) {
      case 'UID': cur.uid = val.trim(); break;
      case 'RECURRENCE-ID': cur.recurrenceId = val.trim(); break;
      case 'SUMMARY': cur.summary = unescapeIcsText(val); break;
      case 'DESCRIPTION': cur.description = unescapeIcsText(val); break;
      case 'LOCATION': cur.location = unescapeIcsText(val); break;
      case 'X-ASTRAEA-TZ':
      case 'X-EPOCHS-TZ':
        cur.tz = resolveIcsTimezone(val);
        break;
      case 'X-ASTRAEA-COLOR':
      case 'X-EPOCHS-COLOR':
        cur.color = val.trim();
        break;
      case 'X-ASTRAEA-SIMPLIFIED':
        cur.simplified = true;
        break;
      case 'GEO': {
        const [latS, lonS] = val.split(';');
        const lat = Number(latS);
        const lon = Number(lonS);
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          cur.place = { schema: PLACE_SCHEMA_ID, latitude: lat, longitude: lon, source: 'icalendar' };
        }
        break;
      }
      case 'DTSTART': {
        const parsed = parseIcsDate(val, params);
        if (parsed) {
          cur.startMs = parsed.ms;
          cur.isAllDay = parsed.isDate;
          if (!cur.tz && parsed.tz) cur.tz = parsed.tz;
        }
        break;
      }
      case 'DTEND': {
        const parsed = parseIcsDate(val, params);
        if (parsed) cur.endMs = parsed.ms;
        break;
      }
      case 'DTSTAMP': {
        const parsed = parseIcsDate(val, params);
        if (parsed) cur.dtstamp = parsed.ms;
        break;
      }
      case 'CREATED': {
        const parsed = parseIcsDate(val, params);
        if (parsed) cur.createdAt = parsed.ms;
        break;
      }
      case 'LAST-MODIFIED': {
        const parsed = parseIcsDate(val, params);
        if (parsed) cur.lastModified = parsed.ms;
        break;
      }
      case 'RRULE': {
        const pairs = Object.fromEntries(
          val.split(';').map((kv) => kv.split('=').map((x) => x.trim().toUpperCase()))
        );
        const freq = pairs.FREQ?.toLowerCase();
        const hasComplex =
          (pairs.INTERVAL && pairs.INTERVAL !== '1') ||
          pairs.COUNT ||
          Object.keys(pairs).some((k) => k.startsWith('BY'));
        if (hasComplex || !freq || !VALID_RECURRENCES.has(freq)) {
          cur.recurrence = null;
          cur.simplified = true;
        } else {
          cur.recurrence = freq;
          if (pairs.UNTIL) {
            const u = parseIcsDate(pairs.UNTIL);
            if (u) cur.recurrenceEnd = new Date(u.ms).toISOString();
          }
        }
        break;
      }
    }
  }

  return { items: imported, recurrencesSimplified };
}

export async function exportCalendarData(events, password = '') {
  const ics = encodeIcs(events);
  if (password && password.length > 0) {
    const env = await encryptExportEnvelope(ics, password);
    return { filename: `echoes-calendar-${formatUtcDate(Date.now())}.ics.json`, mime: 'application/json', content: JSON.stringify(env, null, 2) };
  }
  return { filename: `echoes-calendar-${formatUtcDate(Date.now())}.ics`, mime: 'text/calendar', content: ics };
}

export async function importCalendarData(rawText, password = '') {
  const trimmed = String(rawText || '').trim();
  let icsText = trimmed;
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    if (parsed.encrypted) {
      if (!password) throw new Error('PASSWORD_REQUIRED');
      icsText = await decryptExportEnvelope(parsed, password);
    }
  }
  return decodeIcs(icsText);
}
