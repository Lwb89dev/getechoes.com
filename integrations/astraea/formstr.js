/**
 * Formstr Private Calendar (`kind: 32123`, `kind: 32678`) and NIP-52
 * (`kind: 31922`, `kind: 31923`) interoperability codecs matching
 * `upstream/astraea/lib/utils/formstr_calendar_codec.dart`.
 */

import { getDTag, getTagValue, getTagValues } from '../../packages/echoes_nostr/event.js';
import {
  generateEphemeralKeyPair,
  formstrViewKeyEncode,
  formstrViewKeyDecode,
  getPublicKeyHex,
  nip44Encrypt,
  nip44Decrypt,
} from '../../packages/echoes_crypto/index.js';
import { MAX_DATE_MS, eventFromJson, VALID_RECURRENCES } from './model.js';
import { cssHexToArgb } from '../../packages/echoes_design/colors.js';

export const FORMSTR_CALENDAR_LIST_KIND = 32123;
export const FORMSTR_PRIVATE_EVENT_KIND = 32678;
export const NIP52_DATE_EVENT_KIND = 31922;
export const NIP52_TIME_EVENT_KIND = 31923;

export function decodeFormstrCalendarList(dTag, decryptedJson, eventId, createdAtSec) {
  let tags;
  try {
    tags = JSON.parse(decryptedJson);
  } catch {
    return null;
  }
  if (!Array.isArray(tags)) return null;

  let title = 'My Calendar';
  let description = '';
  let color = '#4285f4';
  const eventRefs = [];
  const extraTags = [];

  for (const tag of tags) {
    if (!Array.isArray(tag) || tag.length < 2) continue;
    const [k, v] = tag;
    if (k === 'title') title = String(v);
    else if (k === 'content' || k === 'description') description = String(v);
    else if (k === 'color') color = String(v);
    else if (k === 'a' && typeof v === 'string') {
      const parts = v.split(':');
      if (parts.length >= 3) {
        eventRefs.push({
          kind: Number(parts[0]),
          authorPubkey: parts[1].toLowerCase(),
          eventDTag: parts.slice(2).join(':'),
          relayUrl: typeof tag[2] === 'string' ? tag[2] : '',
          viewKey: typeof tag[3] === 'string' ? tag[3] : null,
        });
      }
    } else {
      extraTags.push(tag);
    }
  }

  return {
    id: dTag,
    title,
    description,
    color,
    eventRefs,
    extraTags,
    eventId,
    createdAt: createdAtSec * 1000,
  };
}

export function encodeFormstrCalendarListTags(list) {
  const tags = [
    ['title', list.title || 'My Calendar'],
    ['content', list.description || ''],
    ['color', list.color || '#4285f4'],
    ...(list.extraTags || []),
  ];
  for (const ref of list.eventRefs || []) {
    const coord = `${ref.kind}:${ref.authorPubkey}:${ref.eventDTag}`;
    const entry = ['a', coord, ref.relayUrl || ''];
    if (ref.viewKey) entry.push(ref.viewKey);
    tags.push(entry);
  }
  return JSON.stringify(tags);
}

export function encodeFormstrPrivateEventTags(ev, authorPubkeyHex) {
  let startSec = Math.floor(Date.parse(ev.startTimeUtc) / 1000);
  let endSec = Math.floor(Date.parse(ev.endTimeUtc) / 1000);
  if (ev.isAllDay) {
    const sd = new Date(ev.startTimeUtc);
    const ed = new Date(ev.endTimeUtc);
    startSec = Math.floor(Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth(), sd.getUTCDate()) / 1000);
    endSec = Math.floor(Date.UTC(ed.getUTCFullYear(), ed.getUTCMonth(), ed.getUTCDate() + 1) / 1000);
  }

  const tags = [
    ['title', ev.title || ''],
    ['description', ev.description || ''],
    ['start', startSec],
    ['end', endSec],
    ['image', ''],
    ['d', ev.id],
  ];
  if (ev.recurrence && VALID_RECURRENCES.has(ev.recurrence)) {
    let rrule = `FREQ=${ev.recurrence.toUpperCase()}`;
    if (ev.recurrenceEnd) {
      const d = new Date(ev.recurrenceEnd);
      const p = (n) => String(n).padStart(2, '0');
      rrule += `;UNTIL=${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
    }
    tags.push(['L', 'rrule']);
    tags.push(['l', rrule]);
  }
  if (ev.location) tags.push(['location', ev.location]);
  tags.push(['p', authorPubkeyHex.toLowerCase()]);
  for (const att of ev.attendees || []) {
    if (att.pubkeyHex && att.pubkeyHex !== authorPubkeyHex.toLowerCase()) {
      tags.push(['p', att.pubkeyHex]);
    }
  }
  return JSON.stringify(tags);
}

export async function encryptFormstrPrivateEvent(ev, authorPubkeyHex) {
  let viewKey = ev.formstrViewKey;
  let viewPrivHex;
  if (viewKey) {
    viewPrivHex = formstrViewKeyDecode(viewKey);
  } else {
    const kp = generateEphemeralKeyPair();
    viewPrivHex = kp.privateKeyHex;
    viewKey = formstrViewKeyEncode(viewPrivHex);
  }
  const viewPubHex = getPublicKeyHex(viewPrivHex);
  const innerJson = encodeFormstrPrivateEventTags(ev, authorPubkeyHex);
  const ciphertext = await nip44Encrypt(innerJson, viewPrivHex, viewPubHex);
  return { viewKey, ciphertext };
}

function decodeViewKeyHexFlexible(viewKey) {
  const trimmed = String(viewKey || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.toLowerCase();
  return formstrViewKeyDecode(trimmed);
}

function parseUnixSecOrMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return NaN;
  return Math.abs(n) > 1e12 ? Math.round(n) : Math.round(n * 1000);
}

export async function decryptFormstrPrivateEvent(
  nostrEvent,
  viewKeyBech32,
  fallbackTz = 'UTC',
  calendarColorHex = null
) {
  const viewPrivHex = decodeViewKeyHexFlexible(viewKeyBech32);
  const viewPubHex = getPublicKeyHex(viewPrivHex);
  const innerJson = await nip44Decrypt(nostrEvent.content, viewPrivHex, viewPubHex);
  const tags = JSON.parse(innerJson);
  if (!Array.isArray(tags)) return null;

  const find = (k) => tags.find((t) => Array.isArray(t) && t[0] === k)?.[1];
  const id = String(find('d') || getDTag(nostrEvent) || '');
  if (!id) return null;
  const startMs = parseUnixSecOrMs(find('start'));
  if (!Number.isFinite(startMs)) return null;
  const rawEndMs = parseUnixSecOrMs(find('end'));
  const endMsRaw = Number.isFinite(rawEndMs) ? rawEndMs : startMs + 3_600_000;

  const isAllDay =
    startMs % 86_400_000 === 0 && endMsRaw % 86_400_000 === 0 && endMsRaw > startMs;
  const endMs = isAllDay ? endMsRaw - 1000 : endMsRaw;

  let recurrence = null;
  const rrule = tags.find((t) => t[0] === 'l' && typeof t[1] === 'string' && t[1].includes('FREQ='))?.[1];
  if (rrule) {
    const m = rrule.match(/FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)/i);
    if (m) recurrence = m[1].toLowerCase();
  }

  return eventFromJson({
    id,
    title: String(find('title') || find('name') || ''),
    description: String(find('description') || ''),
    startTimeUtc: new Date(startMs).toISOString(),
    endTimeUtc: new Date(Math.max(startMs, endMs)).toISOString(),
    timezone: String(find('start_tzid') || fallbackTz),
    isAllDay,
    recurrence,
    color: calendarColorHex ? cssHexToArgb(calendarColorHex, '0xFF2196F3') : '0xFF2196F3',
    location: find('location') ? String(find('location')) : null,
    formstrViewKey: viewKeyBech32,
    formstrEventId: nostrEvent.id,
    synced: true,
    syncOwnerPubkey: nostrEvent.pubkey,
    createdAt: nostrEvent.created_at * 1000,
    updatedAt: nostrEvent.created_at * 1000,
  });
}

export function decodeNip52Event(nostrEvent, fallbackTz = 'UTC') {
  const id = getDTag(nostrEvent);
  if (!id) return null;
  const title = getTagValue(nostrEvent, 'title') || getTagValue(nostrEvent, 'name') || '';
  const isDate = nostrEvent.kind === NIP52_DATE_EVENT_KIND;
  const rawStart = getTagValue(nostrEvent, 'start');
  const rawEnd = getTagValue(nostrEvent, 'end');
  if (!rawStart) return null;

  let startMs;
  let endMs;
  if (isDate) {
    startMs = Date.parse(`${rawStart}T00:00:00.000Z`);
    endMs = rawEnd ? Date.parse(`${rawEnd}T00:00:00.000Z`) : startMs;
  } else {
    startMs = Number(rawStart) * 1000;
    endMs = rawEnd ? Number(rawEnd) * 1000 : startMs + 3_600_000;
  }
  // Written so that NaN is rejected too
  if (!(Math.abs(startMs) <= MAX_DATE_MS && Math.abs(endMs) <= MAX_DATE_MS)) return null;

  const rrule = getTagValues(nostrEvent, 'l').find((v) => v.includes('FREQ='));
  const freqMatch = rrule?.match(/FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)/i);

  return eventFromJson({
    id,
    title,
    description: nostrEvent.content || '',
    startTimeUtc: new Date(startMs).toISOString(),
    endTimeUtc: new Date(Math.max(startMs, endMs)).toISOString(),
    timezone: getTagValue(nostrEvent, 'start_tzid') || fallbackTz,
    isAllDay: isDate,
    recurrence: freqMatch ? freqMatch[1].toLowerCase() : null,
    location: getTagValue(nostrEvent, 'location') || null,
    synced: true,
    syncOwnerPubkey: nostrEvent.pubkey,
    createdAt: nostrEvent.created_at * 1000,
    updatedAt: nostrEvent.created_at * 1000,
  });
}
