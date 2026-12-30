# Echoes Web — Verified Nostr Protocol Specification

Every constant, event kind, tag layout, JSON field, and cryptographic primitive below was verified directly against the pinned upstream commits in `upstream.lock.json`.

## 1. Cryptographic Primitives

### 1.1 NIP-44 v2 (Payload Encryption)
- **Curve / ECDH**: secp256k1 x-only pubkey (64 hex) prefixed with `0x02` (even Y), multiplied by 32-byte scalar `0 < d < n`; shared secret = 32-byte X coordinate.
- **Conversation key**: `HMAC-SHA256(key = UTF8("nip44-v2"), data = sharedX)`.
- **Message keys**: 32-byte CSPRNG `nonce`; `HKDF-Expand(PRK = conversationKey, info = nonce, L = 76)` → `chachaKey[0..32]`, `chachaNonce[32..44]`, `hmacKey[44..76]`.
- **Padding**: Plaintext UTF-8 byte length `1..65535`; 2-byte big-endian length prefix + plaintext + zero padding to NIP-44 bucket size (`min 32`, `chunk = nextPow2 <= 256 ? 32 : nextPow2 / 8`).
- **Cipher & MAC**: IETF ChaCha20 (`ChaCha7539`, counter = 0) + `HMAC-SHA256(hmacKey, nonce || ciphertext)`.
- **Framing**: `base64(0x02 || nonce(32) || ciphertext || mac(32))`; valid base64 lengths `132..87472`, must not start with `#`.
- **NIP-04**: Strictly unused across the entire ecosystem.

### 1.2 Event Verification & Signing (NIP-01 / BIP-340)
- Canonical serialization: `[0, pubkey, created_at, kind, tags, content]`.
- `id = lowercaseHex(SHA256(UTF8(JSON)))`.
- `sig`: 64-byte BIP-340 Schnorr signature verified against `pubkey` and `id`.
- Every inbound event from any relay MUST pass structural shape bounds, ID recomputation, BIP-340 signature verification, expected `kind`/`pubkey` checks, and `d`-tag-to-payload ID consistency before acceptance.

### 1.3 Export & Local At-Rest Encryption
- KDF: `PBKDF2-HMAC-SHA256`, `210,000` iterations, `256`-bit key, `16`-byte random salt.
- Cipher: `AES-256-GCM` (`12`-byte random nonce, `16`-byte authentication tag).
- Export JSON envelope (`version: 1`): `{ version, exportedAt, encrypted: true, salt, ciphertext, nonce, mac }` (all binary fields base64).

---

## 2. Authentication Protocols (Web-Only Signers)

Echoes Web permits **exclusively** NIP-07 and NIP-46. Raw private key (`nsec`/hex) input, generation, storage, or fallback is strictly forbidden.

### 2.1 NIP-07 (`window.nostr`)
- Required methods: `getPublicKey()`, `signEvent(unsignedEvent)`, `nip44.encrypt(pubkey, plaintext)`, `nip44.decrypt(pubkey, ciphertext)`.
- Explicit capability probe checks `typeof window.nostr?.nip44?.encrypt === 'function'` and `typeof window.nostr?.nip44?.decrypt === 'function'`. If missing, Echoes Web explains the limitation clearly and offers NIP-46.

### 2.2 NIP-46 Remote Signer (`kind: 24133`)
- Supports both `bunker://<64-hex-signer-pub>?relay=<wss/ws>&secret=<opt>` and `nostrconnect://<client-pub>?relay=<wss/ws>&secret=<secret>&perms=<perms>&name=<appName>` (with QR code).
- Uses an ephemeral per-origin client keypair (connection credential only, never the user's account key).
- Outer tags: `[["p", remoteSignerPubHex]]` (request) / `[["p", clientPubHex]]` (response).
- `content`: NIP-44 v2 encrypted JSON-RPC `{ id, method, params }` / `{ id, result, error }`.
- Requested permissions are minimal per app (`get_public_key`, `sign_event:<kinds>`, `nip44_encrypt`, `nip44_decrypt`).
- Supports `auth_url` challenge (strictly `https://` only).
- Signed events returned by `sign_event` are strictly verified against the original unsigned request (`kind`, `content`, `tags`, `created_at`, `pubkey`, recomputed `id`, BIP-340 `sig`).

---

## 3. Echoes Calendar (`astraea`) Wire Contract

| Kind | Role | Public Tags | Encrypted `content` | `created_at` |
|---|---|---|---|---|
| `30078` | Native Calendar Event | `[["d", "epochs:<event.id>"]]` ONLY | NIP-44 v2 self-encrypted `Event` JSON | `Math.floor(updatedAtMs / 1000)` (monotonic) |
| `5` | Native Event Deletion | `[["e", prevNostrEventId]]` ONLY | `""` | UTC Unix sec |
| `30078` | Outbound Invite (ADR-007) | `[["d", "astraea-invite:v1:<event.id>"], ["p", recipientPubHex]]` | NIP-44 v2 (author → recipient) invite JSON | UTC Unix sec |
| `32123` | Formstr Private Calendar List | `[["d", "<calendarId>"]]` | NIP-44 v2 self-encrypted JSON array of tag tuples | Monotonic UTC sec |
| `32678` | Formstr Private Event | `[["d", "<eventId>"]]` | NIP-44 v2 self-encrypted using per-event `viewKey` | Monotonic UTC sec |
| `31922` / `31923` | NIP-52 Public Calendar (read-only) | Standard NIP-52 tags | Plaintext description | Event timestamp |

### Native `Event` JSON Schema (`kind: 30078`, `d: epochs:<id>`)
```json
{
  "id": "uuid-v4",
  "title": "string",
  "description": "string",
  "startTimeUtc": "ISO-8601 UTC",
  "endTimeUtc": "ISO-8601 UTC",
  "timezone": "IANA zone (default UTC)",
  "isAllDay": false,
  "recurrence": "null | daily | weekly | monthly | yearly",
  "recurrenceEnd": "null | ISO-8601 UTC",
  "reminders": [{ "minutesBefore": 15 }],
  "color": "0xFF6A35F0",
  "location": "null | string",
  "place": "optional lwb.place/1 object (omitted when null)",
  "attendees": "optional array of EventAttendee (omitted when empty)",
  "synced": true,
  "nostrEventId": null,
  "syncOwnerPubkey": null,
  "formstrViewKey": "optional nsec1...",
  "formstrEventId": "optional hex",
  "formstrCalendarId": "optional string",
  "deleted": false,
  "createdAt": 1784448000000,
  "updatedAt": 1784449800000
}
```
- `createdAt`/`updatedAt`: serialized as integer UTC epoch milliseconds; parser also accepts historical ISO-8601 strings.
- Unknown recurrence values degrade to `none`; unknown future JSON fields are ignored without rejecting the payload (verified against `wire_payloads.json`).
- **Deletion**: Publish encrypted `kind: 30078` tombstone (`deleted: true`, bumped `updatedAt`) under `epochs:<id>`, then publish `kind: 5` referencing `["e", previousNostrEventId]` only (never deleting the `a` coordinate so stale relays preserve the tombstone).
- **Conflict resolution**: Strict LWW on `updatedAt` (`incoming.updatedAt > local.updatedAt`).

---

## 4. Echoes Tasks (`kairos`) Wire Contract

| Kind | Role | Public Tags | Encrypted `content` | `created_at` |
|---|---|---|---|---|
| `30789` | Native Task | `[["d", "checkmarks:<task.id>"]]` ONLY | NIP-44 v2 self-encrypted `Task.toSyncJson()` | `Math.floor(updatedAtMs / 1000)` (monotonic) |
| `5` | Task Deletion / Retract | `[["e", prevNostrEventId]]` ONLY | `""` | UTC Unix sec |
| `30078` | Calendar Mirror (Kairos → Astraea) | `[["d", "epochs:<task.id>"]]` ONLY | NIP-44 v2 self-encrypted Astraea `Event` JSON | `task.updatedAt` (UTC Unix sec) |

### `Task.toSyncJson()` Schema (14 synced fields)
```json
{
  "id": "uuid-v4",
  "title": "string (1..512)",
  "description": "null | string (<=16384)",
  "dueDate": "null | ISO-8601 UTC",
  "status": "pending | done",
  "tags": ["<=32 tags, <=64 chars each"],
  "linkedEventId": "null | string",
  "priority": "null | 1..5",
  "color": "null | yellow|red|purple|blue|green|orange|white",
  "createdAt": "ISO-8601 UTC",
  "updatedAt": "ISO-8601 UTC",
  "deleted": false,
  "reminders": [{ "minutesBefore": 60 }],
  "mirrorToCalendar": false
}
```
- **Invariant**: When `dueDate == null`, `reminders = []` and `mirrorToCalendar = false`.
- **Calendar Mirroring (`shouldMirror`)**: `mirrorToCalendar && !localOnly && !deleted && dueDate != null`.
  - Publishes Astraea `Event` (`kind: 30078`, `d: epochs:<task.id>`) with `startTimeUtc = dueDate`, `endTimeUtc = dueDate + 1ms`, `isAllDay = false`, `description = "Task from Echoes Tasks"` (or `"Task from Echoes Tasks\n\n<desc>"`), `color` mapped from `TaskColor` ARGB (default `0xFF2196F3`), `createdAt`/`updatedAt` in integer epoch ms.
  - On task deletion, un-mirroring, clearing due date, or pinning `localOnly`: publishes `kind: 30078` tombstone (`deleted: true`) under `epochs:<task.id>` AND sends `kind: 5` `["e", calendarNostrEventId]` if present.
- **Deletion**: Publishes encrypted `kind: 30789` tombstone (`deleted: true`, bumped `updatedAt`) under `checkmarks:<task.id>`, then sends `kind: 5` `["e", prevNostrEventId]`.

---

## 5. Echoes Notes (`echoes`) Wire Contract

| Kind | Role | Public Tags | Encrypted `content` | `created_at` |
|---|---|---|---|---|
| `30078` | Self-Encrypted Note | `[["d", "<note.id>"]]` (raw UUID v4, no prefix) | NIP-44 v2 self-encrypted `Note` JSON | `note.updatedAt` (within ±2s tolerance) |
| `30078` | Shared Note (Owner → Recipient) | `[["d", sha256("echoes-share:v1:<recipientHex>:<noteId>")], ["p", recipientHex]]` | NIP-44 v2 (`owner` → `recipient`) `toShareJson()` | `note.updatedAt` |
| `30078` | Edit Proposal (Recipient → Owner) | `[["d", sha256("echoes-share-edit:v1:<ownerHex>:<noteId>")], ["p", ownerHex]]` | NIP-44 v2 (`recipient` → `owner`) `toShareJson()` | `note.updatedAt` |
| `30078` | Leave Control (Recipient → Owner) | `[["d", sha256("echoes-share-edit:v1:<ownerHex>:<noteId>")], ["p", ownerHex]]` | NIP-44 v2 `{"_echoesControl": "leave", "id": "<noteId>"}` | UTC Unix sec |
| `5` | Note Deletion | `[["e", nostrEventId], ["a", "30078:<authorHex>:<noteId>"]]` | `""` | UTC Unix sec |
| `5` | Share Revocation | `[["a", "30078:<ownerHex>:<shareDTag>"]]` | `""` | UTC Unix sec |
| `24242` | Blossom Upload Auth (BUD-01/11) | `[["t", "upload"], ["expiration", "<now+300>"], ["x", "<sha256Hex>"]]` | `"Echoes Notes: upload attachment"` | UTC Unix sec |
| `27235` | NIP-98 HTTP Auth (NIP-96) | `[["u", apiUrl], ["method", "POST"], ["payload", "<sha256Hex>"]]` | `""` | UTC Unix sec |

### `Note` JSON Schema
```json
{
  "id": "uuid-v4",
  "title": "string",
  "body": "Markdown string (+ ++underline++, [[wikilinks]], attachment://<uuid>)",
  "items": [{ "text": "string", "done": false }],
  "isChecklist": false,
  "attachments": [{
    "id": "uuid-v4",
    "type": "image | audio",
    "url": "https://...",
    "decryptionKeyBase64": "base64(32B)",
    "decryptionNonceBase64": "base64(12B)",
    "encryptionAlgorithm": "aes-gcm",
    "mimeType": "image/jpeg | image/png | image/webp | image/gif | audio/mp4 | audio/webm",
    "sizeBytes": 12345,
    "sha256OfEncrypted": "64-hex",
    "durationSeconds": null,
    "width": null,
    "height": null,
    "recordedAt": null
  }],
  "createdAt": "ISO-8601 UTC",
  "updatedAt": "ISO-8601 UTC",
  "synced": true,
  "nostrEventId": "64-hex | null",
  "isDiaryEntry": false,
  "entryDate": "ISO-8601 UTC | null",
  "color": "white|yellow|green|orange|purple|blue|brown|red|pink|teal|indigo|lime | null",
  "ownerPubkey": "64-hex | null",
  "sharedWith": ["64-hex"]
}
```
- **Attachments**: Encrypted client-side with AES-256-GCM (random 32B key + 12B nonce); wire blob = `ciphertext || mac(16B)`; `sha256OfEncrypted = sha256(ciphertext || mac)` verified BEFORE decryption on download.
- **Timestamp validation**: Reject inbound note/share events with `created_at > now + 10 min` or `|parsed.updatedAt - event.created_at| > 2 seconds`.
- **Conflict resolution**: Strict LWW on `updatedAt`, preserving active local editor drafts with an explicit conflict prompt instead of silently clobbering cursor/text.

---

## 6. Shared Profile & Contacts (`kind: 0`, `kind: 3`)

- **Profile (`kind: 0`)**: Read-only fetch from configured relays + fallback metadata relays (`wss://purplepag.es`, `wss://relay.damus.io`, `wss://nos.lol`). Parsed fields: `name`, `display_name`, `nip05`, `picture`, `about`. Display labels strip control/bidi/zero-width characters and cap length at 48 chars.
- **Contacts (`kind: 3`)**: Read-only fetch of `["p", 64-hex]` tags (capped at 500) for attendee & share recipient autocomplete.
