# Upstream Technical Audit

Audited on **2026-12-30** directly from read-only clones in `upstream/`. Every finding below is verified against source code rather than READMEs alone.

## 1. Repository & Version Summary

| Metric | Echoes Calendar (`astraea`) | Echoes Tasks (`kairos`) | Echoes Notes (`echoes`) |
|---|---|---|---|
| Repository | `https://github.com/Lwb89dev/astraea` | `https://github.com/Lwb89dev/kairos` | `https://github.com/Lwb89dev/echoes` |
| Branch | `main` | `main` | `main` |
| Commit SHA | `0b1893240203f6a73f4ae6ce6636b76756f3f28f` | `bccf588a128c6a144ecb214df521e40e4e7b42f9` | `4c2df5d8f5d404a9c0fd9bb2cda31d2e80db4e6a` |
| Latest Stable Tag | `v1.3.0` (`1.3.0+12`) | `v1.2.1` (`1.2.1+8`) | `v1.2.1` (`1.2.1+2020`) |
| License | GPL-3.0 | GPL-3.0 | GPL-3.0 |
| Framework / SDK | Flutter 3.44+ / Dart `^3.12.2` | Flutter 3.44+ / Dart `^3.12.2` | Flutter 3.44+ / Dart `^3.12.2` |
| Build Targets | Android (`com.example.epochs`) | Android (`dev.echoes.checkmarks`), Linux | Android (`com.echoes.echoes`) |
| Existing Web Support | None (`web: false`, no `web/`) | None (`web: false`, no `web/`) | None (`web: false`, no `web/`) |
| State Management | `flutter_riverpod ^3.3.2` | `flutter_riverpod ^3.3.2` | `flutter_riverpod ^3.3.2` |
| Navigation | Imperative `Navigator.push` | Imperative `Navigator.push` | Imperative `Navigator.push` |
| Local DB | Hive (`epochs_events`, plaintext) | Hive (`kairos_tasks_v1`, AES-256) | Hive (`echoes_notes`, optional PBKDF2+AES-GCM) |
| Localizations | 27 locales (24 EU + ja, ru, zh) | 27 locales (24 EU + ja, ru, zh) | 27 locales (24 EU + ja, ru, zh) |
| Automated Tests | 18 test files (145 test cases) | 13 test files (~161 cases) | 16 test files |

## 2. Shared Upstream Patterns

1. **Nostr & Crypto Stack**: All three apps use `dart_nostr ^10.0.1` plus an identical pure-Dart NIP-44 v2 implementation (`lib/utils/nip44.dart`) built directly on `pointycastle ^3.9.1` and tested against paulmillr's official `nip44.vectors.json`. NIP-04 is never used.
2. **Manual JSON Serialization**: None of the apps use `build_runner` or `hive_generator`; every model has explicit `toJson`/`fromJson` methods.
3. **Signers**:
   - All three support local private key (`nsec`/hex) and Amber NIP-55 (`amberflutter ^0.0.9`, Android-only).
   - `astraea` and `echoes` also ship a custom NIP-46 remote signer (`bunker://`) client (`lib/services/nip46_client.dart`). `kairos` does not yet include NIP-46.
   - **Echoes Web security invariant**: Raw `nsec`/hex private key login/generation/import is strictly forbidden on web; only NIP-07 and NIP-46 are permitted.
4. **Shared Visual Identity**: All three share the Echoes aurora glass palette (`#F6EEFF` light / `#160C28` dark backdrop, `#6A35F0` / `#C4A6FF` iris primary, `#FF4F78` / `#FF8AA8` coral secondary, `#FCF8F0` parchment icon base).

## 3. Application-Specific Findings

### Echoes Calendar (`upstream/astraea`)
- **Storage**: Plaintext Hive box `epochs_events` + `SharedPreferences` + `flutter_secure_storage` (`epochs.privkey`, `astraea.nip46_session`).
- **Views**: Month (`TableCalendar` + Day Agenda), Week (7-day strip + 24h timeline), Day (24h timeline), List (60-day upcoming). No Year view.
- **Features**: All-day & multi-day events, simple recurrence (`daily`/`weekly`/`monthly`/`yearly` + `recurrenceEnd`), reminders (`0..1440` min presets), IANA timezones, 7 event colors, 3 app accents (`bitcoin` default, `navy`, `nostr`), OSM Nominatim structured places (`lwb.place/1`), attendee search (`npub`/NIP-05/NIP-02/NIP-50) + outbound ADR-007 invites (`astraea-invite:v1:<id>`), Formstr private calendar bidirectional sync (`kind: 32123`, `kind: 32678`) + read-only NIP-52 (`31922`, `31923`), ICS import/export + PBKDF2-HMAC-SHA256 / AES-256-GCM `.ics.json` encrypted backups, Android device calendar import, Android home widgets, Kairos mirror receiver.
- **Verified Upstream Bugs / Gaps**:
  1. Single global Hive box leaks events across account switch / logout.
  2. Inbound ADR-007 invites and RSVP responses are not implemented (outbound only).
  3. `CalendarScreen` ignores `settings.timezone` override and uses device `.toLocal()`.
  4. `RecurrenceExpander` steps occurrences in UTC rather than `event.timezone`, causing ±1h DST drift.
  5. Toggling `isAllDay` in editor does not normalize time-of-day before UTC conversion.
  6. Week view lacks prev/next week controls and multi-day spans in the strip.
  7. Formstr codec encodes `start`/`end` as ints despite docs saying strings, and drops attendee `p` tags on decode.

### Echoes Tasks (`upstream/kairos`)
- **Storage**: AES-256 encrypted Hive box `kairos_tasks_v1` (key in `flutter_secure_storage`) + `SharedPreferences`.
- **Views**: Single flat task list (pending first, sorted by due date ascending then created descending, followed by collapsible `Completed` section), Task Details, Task Editor, Onboarding, Settings.
- **Features**: Title, description, due date/time, status (`pending`/`done`), comma-separated tags (up to 32), priority (`1..5`), 7 `TaskColor` swatches, reminders (up to 8 per task, default 60m when due date added), `localOnly` per-task privacy pin, opt-in one-way mirror to Echoes Calendar (`kind: 30078`, `d: epochs:<taskId>`, `endTimeUtc = dueDateUtc + 1ms`, plus Android Intent / Linux Unix socket local bridge).
- **Features NOT present upstream**: No user-created lists/folders, no subtasks, no recurring tasks, no search/filter/sort controls, no JSON/CSV export, no NIP-46.
- **Verified Upstream Bugs / Gaps**:
  1. `ProfileNotifier.build()` reads `syncConfigProvider.value?.relays` synchronously (misses home relay & cold-start load).
  2. Offline `localOnly` retraction is never retried and never clears `nostrEventId`/`calendarNostrEventId`.
  3. `TaskDetailsScreen` shows "Published to relays" whenever `mirrorToCalendar` is true, even if unsynced.
  4. `linkedEventId` is modeled and displayed but never set by any UI.
  5. Single local Hive box shows previous account's tasks after logout/switch (sync skips foreign `syncOwnerPubkey`, UI does not filter).

### Echoes Notes (`upstream/echoes`)
- **Storage**: Hive box `echoes_notes` with optional user-password at-rest encryption (PBKDF2-HMAC-SHA256 210k + AES-256-GCM; verifier string `'echoes-note-encryption-verifier'`).
- **Views**: Notes tab (masonry grid or list, drag-to-reorder, swipe-to-pin/archive, multi-select, search bar) + Diary tab (month-sticky chronological timeline) + Archive toggle + full-screen Markdown Editor (read-only preview by default for prose, tap-to-edit, `++underline++`, `[[wikilinks]]`, backlinks/constellation graph, checklists, inline images & voice recordings, stationery colors + custom photo backgrounds).
- **Features**: Opt-in per-note sync (notes stay local-only until synced or shared), hub-and-spoke per-recipient E2EE sharing (`sha256("echoes-share:v1:<recipient>:<id>")` and `sha256("echoes-share-edit:v1:<owner>:<id>")`, `_echoesControl: "leave"`), client-side AES-256-GCM encrypted attachments on Blossom (BUD-01/02/11 `kind: 24242`) and NIP-96 (`kind: 27235`) with GC repair via `HEAD`, encrypted JSON export/import (`echoes-notes-YYYY-MM-DD.json`).
- **Features NOT present upstream**: No folders/notebooks, no tags, no trash/recycle bin, no inbound NIP-09 deletion subscription.
- **Verified Upstream Bugs / Gaps**:
  1. Single global Hive box with no account isolation on logout/switch.
  2. No inbound kind-5 deletion listener and no local tombstones for deleted own notes (only `echoes.abandoned_shares` for shared-in notes).
  3. Decrypted cached attachments and custom background photos remain plaintext on disk even when local note encryption is enabled.
  4. Auto-lock on backgrounding is not implemented.
