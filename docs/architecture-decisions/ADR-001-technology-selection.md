# ADR-001: Web Application Technology Selection

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

All three upstream Echoes Android applications (`astraea`, `kairos`, `echoes`) are written in Flutter/Dart (`sdk ^3.12.2`, `flutter_riverpod ^3.3.2`, `dart_nostr ^10.0.1`, `hive_flutter`, `pointycastle`). The project brief prefers Flutter Web to maximize code reuse *unless* the upstream audit reveals significant architectural limitations, in which case alternatives must be evaluated objectively against:

1. Protocol compatibility
2. Security
3. Data integrity
4. Maintainability
5. Native-quality user experience
6. Runtime performance
7. Maximum reasonable code reuse

## Audit Findings on Flutter Web Viability

Direct source inspection of all three upstream repositories revealed critical web blockers:

1. **Zero Existing Web Support**: None of `astraea`, `kairos`, or `echoes` has a `web/` directory; all three set `flutter_native_splash: web: false`.
2. **Pervasive `dart:io` Coupling**: Core services and utilities directly import `dart:io` (`InternetAddress` in `kairos/lib/utils/relay_url.dart`, `WebSocket.connect` in `echoes/lib/providers/relay_status_provider.dart`, `Isolate.run` in `echoes/lib/services/nostr_service.dart`, `File`/`Directory`/`Platform`/`Socket` across `file_cache_service.dart`, `profile_provider.dart`, `astraea_local_bridge.dart`, `device_calendar_service.dart`, `attachment_upload_service.dart`). Reusing them on Flutter Web would require invasive refactoring of all three upstream repos.
3. **Incompatible / Insecure Web Plugin Behavior**:
   - `flutter_secure_storage` on web stores values in `localStorage`, violating the hard requirement against storing secrets in `localStorage`.
   - `amberflutter`, `home_widget`, `flutter_local_notifications`, `audio_waveforms`, and `path_provider` do not function on web.
   - Upstream Hive storage uses a single unpartitioned global box that leaks records across account switches.
4. **CSP & Bundle Footprint Constraints**:
   - Flutter Web CanvasKit/Skwasm requires ~3–4 MB of WASM/JS runtime **per independent subdomain origin** (`calendar.`, `tasks.`, `notes.`), because modern browsers partition HTTP caches by origin.
   - CanvasKit requires `'wasm-unsafe-eval'` in CSP, weakening browser XSS hardening compared to strict `script-src 'self'`.
5. **Web Accessibility & Editor Quality**:
   - Canvas-rendered Flutter Web UIs lag native DOM in WCAG 2.2 AA screen reader semantics, 200% browser zoom reflow, mobile virtual keyboard resizing, native clipboard/IME, and cursor-stable Markdown text editing.
6. **Build Environment Reality**:
   - Neither `flutter` nor `dart` SDK is installed on this host, while Node.js v26 (with native WebCrypto, `WebSocket`, `node:test`, and native TypeScript stripping), Python 3, Brave, and `playwright-cli` are installed and ready.

## Objective Comparison of Alternatives

| Criterion | Flutter Web | React/Vue/Svelte SPA (npm) | Zero-Dependency Standards-Based TypeScript/ESM Web Apps |
|---|---|---|---|
| Protocol compatibility | High (after `dart:io` rewrite) | High | **High** (exact wire codecs verified against upstream `nip44.vectors.json` & `wire_payloads.json`) |
| Security & CSP | Medium (`'wasm-unsafe-eval'`, `localStorage` plugin risk, large transitive Dart tree) | Medium (large npm supply chain) | **Highest** (strict `script-src 'self'`, **zero** third-party runtime dependencies, WebCrypto + IndexedDB) |
| Data integrity | Medium (needs new web DB layer anyway) | High | **High** (account-isolated IndexedDB with atomic transactions & persistent sync queue) |
| Maintainability | Low without mutating upstream repos | Medium (framework churn) | **High** (clean shared packages, pinned `upstream.lock.json`, automated upstream diff CI) |
| Native-quality web UX & WCAG 2.2 AA | Medium (canvas semantics, zoom/IME quirks) | High | **High** (native DOM semantics, 200% zoom, native Markdown editor cursor stability, true responsive CSS) |
| Runtime performance & cold start | Poor on low-end mobile (~3–4 MB/origin) | Good (~150–300 KB) | **Best** (<80 KB per independent app, instant TTI, shared CSS design tokens) |
| Reproducible zero-external-dep build | Blocked locally (no Flutter SDK) | Blocked locally (no npm) | **Immediate** (builds & tests locally on Node v26 + Playwright CLI with zero external downloads) |

## Decision

Implement **Echoes Web** as **four independent, zero-dependency, standards-based TypeScript / ES Module web applications** (`apps/portal`, `apps/calendar`, `apps/tasks`, `apps/notes`) backed by clean shared packages (`packages/echoes_*`), using:
- **Native WebCrypto** (`AES-256-GCM`, `PBKDF2-HMAC-SHA256`, `SHA-256`, `HMAC-SHA256`, `crypto.getRandomValues`) + audited pure-ESM secp256k1 / BIP-340 Schnorr / ChaCha20 / NIP-44 v2 verified directly against upstream's official `nip44.vectors.json`.
- **Account-isolated IndexedDB** with optional PBKDF2+AES-GCM at-rest encryption and `BroadcastChannel` multi-tab coordination.
- **Direct reuse of upstream assets**: all 27 upstream ARB localization files compiled into JSON locale packs + original upstream app icons.
- **Deterministic Node v26 static build pipeline** producing independently deployable, self-hosted PWA bundles in `dist/{portal,calendar,tasks,notes}`.

## Consequences

- Zero third-party runtime dependencies (`0` npm packages), eliminating supply-chain vulnerabilities and enabling the strictest possible CSP (`script-src 'self'`).
- Upstream Dart repos remain completely untouched and authoritative; `upstream.lock.json` + `scripts/check-upstream` + wire-compatibility tests guard against protocol drift.
- If a future Flutter Web migration is ever desired on a Flutter-equipped workstation, `docs/upstream-compatibility.md` documents the exact `dart:io` extractions required upstream first.
