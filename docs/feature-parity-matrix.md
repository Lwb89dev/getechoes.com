# Feature Parity Matrix

Every discovered feature across all three upstream Android applications is classified below as one of:
- **Supported** — Implemented in Echoes Web with full semantic parity.
- **Requires web adaptation** — Implemented using web-native APIs/patterns while preserving upstream data contracts.
- **Requires upstream compatibility work** — Upstream itself lacks the counterpart or has a documented gap.
- **Browser limitation** — Constrained by web platform security/lifecycle rules.
- **Not yet implemented** — Deferred beyond initial release and explicitly tracked.
- **Not applicable to web** — Android OS-specific integration with no browser equivalent.

---

## 1. Shared Ecosystem & Authentication

| Feature | Upstream Status | Echoes Web Classification | Notes |
|---|---|---|---|
| NIP-07 Browser Extension (`window.nostr`) | Not on Android | **Supported** | Explicit NIP-44 capability verification; graceful fallback to NIP-46. |
| NIP-46 Remote Signer (`bunker://`, `nostrconnect://`, QR) | Astraea & Echoes (`bunker://`); absent in Kairos | **Supported** | Full `bunker://` + `nostrconnect://` + QR code across all 3 web apps. |
| Amber NIP-55 External Signer | Android only (all 3) | **Not applicable to web** | Android Intent protocol; replaced by NIP-07 and NIP-46 on web. |
| Raw `nsec`/hex private key import/generation | Present in all 3 Android apps | **Not applicable to web** | **Strictly forbidden** on web by security policy (Section 7). |
| Kind-0 Profile (avatar, display name, npub) | All 3 | **Supported** | Fetched from relays with fallback metadata relays; sanitized labels. |
| Account-isolated persistent local storage | Single global Hive box upstream | **Requires web adaptation** | Per-origin, per-account IndexedDB databases (`echoes_<app>_<pubkeyPrefix>`), fixing upstream cross-account leak. |
| Optional local password encryption (PBKDF2+AES-GCM) | Notes only upstream | **Requires web adaptation** | Supported in IndexedDB envelope with explicit lock/unlock; browser JS threat model documented. |
| Multi-tab coordination | N/A on Android | **Requires web adaptation** | `BroadcastChannel` per origin to synchronize local DB mutations and lock/logout state across tabs. |
| Offline-first queue & retry with backoff | All 3 | **Supported** | Persistent IndexedDB outgoing queue with distinct sync states & exponential backoff + jitter. |
| 27-language localization (24 EU + ja, ru, zh) | All 3 (`lib/l10n/*.arb`) | **Supported** | Compiled directly from upstream ARB files into per-locale JSON bundles. |
| Light / Dark theme & Echoes aurora glass palette | All 3 | **Supported** | Exact upstream hex tokens + WCAG AA contrast helpers + reduced-motion support. |
| Independently installable PWAs | N/A on Android | **Requires web adaptation** | Distinct manifest, icons, start_url, scope, and versioned service worker per app origin. |
| Android `FLAG_SECURE` / `setRecentsScreenshotEnabled` | Android native | **Not applicable to web** | Browsers cannot block OS screenshots or app-switcher previews. |

---

## 2. Echoes Calendar (`astraea`)

| Feature | Upstream Status | Echoes Web Classification | Notes |
|---|---|---|---|
| Month / Week / Day / Agenda (List) views | Supported (no Year view) | **Supported** | Desktop multi-pane (mini calendar + workspace + detail inspector + drag/resize/click-to-create); mobile preserves Astraea hierarchy. |
| Event CRUD (title, desc, start/end, all-day, multi-day, color) | Supported | **Supported** | Exact `kind: 30078` (`d: epochs:<id>`) JSON wire format; fixes all-day time normalization. |
| Simple recurrence (`daily`/`weekly`/`monthly`/`yearly` + `recurrenceEnd`) | Supported (UTC drift bug upstream) | **Supported** | Expanded with timezone-aware DST preservation while keeping exact wire schema. |
| Complex RRULE (`INTERVAL>1`, `BYDAY`, `EXDATE`) | Phase-2 TODO upstream | **Requires upstream compatibility work** | Preserved as non-recurring on ICS import (`recurrenceSimplified`), matching Astraea. |
| IANA Timezone per event + display timezone override | Modeled; CalendarScreen ignores override | **Supported** | Web honors display timezone override and per-event timezone using `Intl.DateTimeFormat`. |
| Reminders (presets `0..1440m`) | OS `zonedSchedule` | **Requires web adaptation** | In-app reminders + Web Notification API while app is active; background OS wake is a **Browser limitation**. |
| User-selectable App Accent (`bitcoin`, `navy`, `nostr`) | Supported | **Supported** | Preserved in Settings & CSS tokens. |
| Structured Places (`lwb.place/1`) & OSM Nominatim lookup | Supported | **Requires web adaptation** | Explicit opt-in OSM Nominatim lookup with privacy notice + `geo:` / OpenStreetMap link. |
| Attendee Search (`npub`, NIP-05, NIP-02, NIP-50) | Supported | **Supported** | Client-side NIP-05 lookup (subject to server CORS headers — **Browser limitation** if host omits CORS) + NIP-02/NIP-50 relay search. |
| Outbound ADR-007 Event Invites (`astraea-invite:v1:<id>`) | Outbound only | **Supported** | Exact NIP-44 `kind: 30078` invite wire format. |
| Inbound Event Invites & RSVP (`accepted`/`declined`) | Not implemented upstream | **Requires upstream compatibility work** | Status enum preserved in model; inbound flow requires upstream spec alignment. |
| Formstr Private Calendar Sync (`32123`, `32678`) + NIP-52 (`31922`, `31923`) | Supported | **Supported** | Codec + bidirectional `32123`/`32678` + read-only NIP-52 pull implemented with full wire compatibility. |
| ICS Import / Export & Encrypted `.ics.json` Backup | Supported | **Supported** | Full RFC 5545 codec + PBKDF2-HMAC-SHA256 / AES-256-GCM `.ics.json` interoperable with Android. |
| Android Device Calendar Import (`CalendarContract`) | Android native | **Not applicable to web** | Browsers have no access to OS `CalendarContract`; users import `.ics` files instead. |
| Android Home Screen Widgets (`Day`/`Week`/`Month`) | Android `AppWidgetProvider` | **Not applicable to web** | Replaced by installable PWA + Portal authenticated overview. |
| Kairos Local Android Intent / Linux Socket Bridge | Native IPC | **Not applicable to web** | On web, Kairos → Astraea syncs via the durable Nostr `kind: 30078` (`epochs:<taskId>`) mirror (and optional BroadcastChannel/sync prompt). |

---

## 3. Echoes Tasks (`kairos`)

| Feature | Upstream Status | Echoes Web Classification | Notes |
|---|---|---|---|
| Task CRUD (title, description, due date/time, priority `1..5`, tags, 7 `TaskColor` swatches) | Supported | **Supported** | Exact `kind: 30789` (`d: checkmarks:<id>`) 14-field `toSyncJson()` wire format. |
| Completion / Reopening & Collapsible Completed Section | Supported | **Supported** | Instant optimistic local feedback + monotonic `updatedAt` sync. |
| Smart Lists (Today, Upcoming, Overdue, All, Completed) & Search/Sort/Filter | Not in Kairos UI (derived client-side) | **Requires web adaptation** | Pure client-side derived views on desktop sidebar/mobile chips without altering upstream data format. |
| User-created Lists / Subtasks / Recurring Tasks | Not present upstream | **Requires upstream compatibility work** | Not invented unilaterally; tags remain the upstream grouping mechanism to preserve 100% Android compatibility. |
| `localOnly` per-task privacy pin & retraction | Supported (offline retry bug upstream) | **Supported** | Web queues retraction persistently so offline `localOnly` pins complete on reconnect. |
| Reminders (up to 8 per task, default 60m on due date) | OS `zonedSchedule` | **Requires web adaptation** | In-app + Web Notification API while active; arbitrary background wake is a **Browser limitation**. |
| Kairos → Astraea Calendar Mirror (`kind: 30078`, `d: epochs:<taskId>`) | Supported | **Supported** | Exact payload (`endTimeUtc = dueDateUtc + 1ms`, `Task from Echoes Tasks`, ARGB color, tombstone + NIP-09 retraction). |
| Deletion with Encrypted Tombstone + NIP-09 | Supported | **Supported** | Publishes `kind: 30789` tombstone + `kind: 5` `["e", prevId]`, plus calendar mirror retraction. |
| Multi-select batch actions & keyboard workflows | Desktop web enhancement | **Requires web adaptation** | Preserves upstream per-task semantics. |
| Local JSON export/import | Not in Kairos | **Requires web adaptation** | Local data portability export/import (per Section 11) in Kairos JSON format. |

---

## 4. Echoes Notes (`echoes`)

| Feature | Upstream Status | Echoes Web Classification | Notes |
|---|---|---|---|
| Prose Notes (Markdown + `++underline++` + `[[wikilinks]]`) | Supported | **Supported** | Exact Markdown body preserved; safe sanitized HTML preview (no raw script/HTML injection); reliable cursor-preserving autosave & draft conflict warning. |
| Checklists (`isChecklist`, `items`) | Supported | **Supported** | Full interactive checklist editor & card preview. |
| Diary Mode (`isDiaryEntry`, `entryDate`, month-sticky timeline) | Supported | **Supported** | Dedicated Notes / Diary views matching Echoes Android. |
| Masonry Grid & List Layouts + Manual Drag Reorder | Supported | **Supported** | Desktop multi-pane (sidebar + list/grid + immersive editor) & mobile masonry/list with drag reorder. |
| Pin / Archive (device-local `NoteDesk`) & Multi-Select | Supported | **Supported** | Swipe/action pin & archive, archive view, multi-select batch sync/export/delete. |
| Per-Note Stationery Colors (`NoteColor`, 7 active + 5 legacy) | Supported | **Supported** | Exact hex swatches + WCAG AA contrast calculation. |
| Custom Note Background Photo | Supported (local app support dir) | **Requires web adaptation** | Stored locally in IndexedDB blob store per account. |
| Wikilinks, Backlinks & Constellation Graph | Supported | **Supported** | `[[Title]]`, `[[Title|id]]`, `[Title](echoes:id)` resolution + backlink/outgoing inspector. |
| Opt-in Sync (`nostrEventId == null && sharedWith.isEmpty` stays local) | Supported | **Supported** | Exact opt-in sync semantics + Auto-Sync on Save toggle. |
| Hub-and-Spoke E2EE Note Sharing (`echoes-share:v1:` / `echoes-share-edit:v1:`) | Supported | **Supported** | Owner publish, recipient edit proposals, revocation (`kind: 5`), recipient leave (`_echoesControl: "leave"`), `abandoned_shares` tombstones. |
| Encrypted Image Attachments (AES-256-GCM + Blossom BUD-01/02/11 & NIP-96) | Supported | **Supported** | Client-side AES-256-GCM, SHA-256 pre-decrypt verification, object URL revocation, safe non-SVG/active rendering, GC repair via `HEAD` (subject to upload server CORS — **Browser limitation** if custom host lacks CORS). |
| Encrypted Voice Notes (`record` + `audio_waveforms`) | Android-only upstream | **Requires web adaptation** | Uses Web `MediaRecorder` API (when mic explicitly authorized) + Web Audio playback & waveform bars; codec is `audio/webm` or `audio/mp4` depending on browser (**Browser limitation** for AAC-LC on some browsers). |
| Encrypted JSON Export/Import (`echoes-notes-YYYY-MM-DD.json`) | Supported | **Supported** | Interoperable PBKDF2-HMAC-SHA256 (210k) + AES-256-GCM envelope. |
| Password Lock for Local Notes | Supported | **Supported** | Same PBKDF2-HMAC-SHA256 + AES-256-GCM verifier (`'echoes-note-encryption-verifier'`). |
| Folders / Tags / Trash | Not present upstream | **Not applicable to web** | Omitted to avoid inventing incompatible non-upstream metadata. |
