# Upstream Compatibility & Maintenance Strategy

## 1. Authority & Ownership Boundaries

- **`Lwb89dev/astraea`** is authoritative for Calendar data models, `kind: 30078` (`epochs:<id>`), Formstr (`32123`/`32678`), NIP-52 (`31922`/`31923`), ADR-007 invites, and `.ics`/`.ics.json` semantics.
- **`Lwb89dev/kairos`** is authoritative for Task data models, `kind: 30789` (`checkmarks:<id>`), and Kairos-to-Astraea calendar mirroring (`epochs:<taskId>`).
- **`Lwb89dev/echoes`** is authoritative for Note/Checklist/Diary data models, `kind: 30078` (raw UUID `d` tag), per-recipient sharing (`echoes-share:v1:` / `echoes-share-edit:v1:`), Blossom/NIP-96 encrypted attachments, and `.json` export/import semantics.
- **`echoes-web`** owns the web platform runtime, NIP-07/NIP-46 web signer adapters, account-isolated IndexedDB storage, responsive desktop/tablet/mobile web UI, Portal, PWAs, browser tests, and static VPS deployment.

## 2. Evaluation of Code-Sharing Strategies

| Strategy | Assessment |
|---|---|
| Direct Flutter Web compilation of upstream repos | **Not viable without invasive upstream refactoring.** All 3 repos lack `web/`, import `dart:io` directly in core services/utils, depend on non-web plugins (`amberflutter`, `home_widget`, `audio_waveforms`, `path_provider`, `flutter_local_notifications`), and rely on `flutter_secure_storage` (which uses `localStorage` on web, violating Echoes Web security rules). Furthermore, Flutter/Dart SDKs are not installed in this environment. |
| Git submodules / subtrees of Dart source | Fragile coupling to Android-specific Flutter codebases; cannot execute or test Dart directly on web-only CI without full Flutter toolchains. |
| **Pinned Upstream Lock + Automated Wire-Contract & Asset Sync (Chosen)** | `upstream.lock.json` pins exact repository URLs, commit SHAs, tags, and protocol versions. Shared test fixtures (`nip44.vectors.json`, `wire_payloads.json`), upstream ARB localization bundles (27 languages), and upstream icons are synchronized via `scripts/audit-upstream` and `scripts/check-upstream` and validated by automated interoperability tests before any release. |

## 3. Upstream Compatibility Workflow

1. `scripts/audit-upstream` inspects `upstream/{astraea,kairos,echoes}` (or fetches tags/commits when explicitly invoked with network access) and compares HEAD SHAs, tags, model schemas, protocol constants, and ARB keys against `upstream.lock.json`.
2. `scripts/check-upstream` verifies that all pinned protocol invariants, test fixtures, and compiled l10n bundles remain in sync with the locked upstream commits.
3. `.github/workflows/upstream-monitor.yml` runs on a weekly schedule (and manual dispatch), checks upstream repositories for new commits/releases, diffs protocol-critical files (`lib/models/`, `lib/services/`, `lib/utils/`, `lib/l10n/`), runs the full compatibility test suite, and generates a human-readable report artifact / reviewable PR proposal without ever auto-merging or auto-deploying.

## 4. Isolated Future Upstream Proposals (No Upstream Mutations Made)

None of the three upstream repositories have been modified. Recommended future upstream improvements (for separate, user-approved PRs):
1. **All 3 apps**: Partition local Hive storage by `publicKeyHex` (or filter UI by `syncOwnerPubkey`) to eliminate cross-account visibility after logout/switch.
2. **Astraea**: Fix DST drift in `RecurrenceExpander` by stepping in `event.timezone`; honor `settings.timezone` in `CalendarScreen`; normalize `isAllDay` times before UTC conversion; implement inbound ADR-007 invite handling.
3. **Kairos**: Add NIP-46 remote signer support (reusing `Nip46Client` from Astraea/Echoes); retry offline `localOnly` retractions; fix `ProfileNotifier` home-relay/cold-start fetch.
4. **Echoes Notes**: Add own-note tombstone support or kind-5 deletion reconciliation so deleted notes cannot be resurrected by stale relays.
