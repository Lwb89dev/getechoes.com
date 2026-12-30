# Platform & Web Limitations

This document transparently records browser, protocol, and environment constraints that affect Echoes Web relative to the native Android apps.

## 1. Notifications & Scheduled Reminders
- **Limitation**: Browsers do **not** provide a cross-browser API equivalent to Android's `AlarmManager` / `SCHEDULE_EXACT_ALARM` to wake a closed PWA or dormant Service Worker at an arbitrary future timestamp.
- **Echoes Web behavior**:
  - Reminders are preserved verbatim in the synced Nostr event/task payloads (100% compatible with Android).
  - While an Echoes Web app is open (foreground or active tab), an in-app reminder scheduler fires visible in-app banners and, if explicitly granted by the user, native Browser Notifications (`Notification` API).
  - No mandatory centralized Web Push backend is introduced, preserving zero-server privacy.
  - Users who require reliable background/closed-app alarms should keep Android notifications enabled on Astraea/Kairos or opt into a future self-hosted encrypted Web Push relay (documented separately).

## 2. Browser Storage & Local Encryption Threat Model
- **Origin isolation**: IndexedDB is strictly scoped per origin (`calendar.`, `tasks.`, `notes.`, root portal). Subdomains cannot read each other's IndexedDB databases.
- **Eviction**: Even after calling `navigator.storage.persist()`, browsers (especially Safari/iOS when unused for extended periods or under storage pressure) may still evict origin storage. Users should treat Nostr relays and encrypted exports as durable backups.
- **Local encryption limit**: Optional password encryption (PBKDF2-HMAC-SHA256 210k + AES-256-GCM) protects stored records at rest in IndexedDB when locked. Once unlocked, the derived `CryptoKey` resides in browser memory; it does **not** protect against arbitrary malicious JavaScript or compromised browser extensions executing inside an unlocked origin.

## 3. Remote Signers (NIP-46) While Offline
- A NIP-46 bunker signer requires live WebSocket connectivity to its bunker relay(s).
- While offline, Echoes Web allows viewing cached data and creating/editing permitted local drafts (queued persistently in IndexedDB as `Awaiting signer authorization`), and resumes signing + publishing once connectivity returns. It never fabricates signatures or caches the user's account private key.

## 4. CORS on Third-Party Endpoints (NIP-05, Blossom, NIP-96, Avatars)
- Unlike native Android `http.Client`, browser `fetch()` enforces Cross-Origin Resource Sharing (CORS).
- **NIP-05 lookups**: Work directly in the browser for domains returning `Access-Control-Allow-Origin: *` (required by NIP-05 spec), but fail cleanly with an actionable error for misconfigured domains lacking CORS headers.
- **Blossom / NIP-96 media servers**: Built-in Blossom hosts (`cdn.hzrd149.com`, `nostr.download`) and standard Blossom servers support CORS `PUT`/`GET`/`HEAD`; custom servers without CORS headers cannot be reached directly from browser JS.
- **Mixed content (`ws://` from `https://`)**: Browsers block insecure `ws://` connections from `https://` pages except `ws://localhost` / `ws://127.0.0.1` (varies by browser). LAN home relays (`ws://192.168.x.x`) used over HTTPS require a local TLS proxy (`wss://`).

## 5. Audio Recording Codec Variance
- Android Echoes Notes records AAC-LC `.m4a` (`audio/mp4`).
- Browsers expose `MediaRecorder` with platform-dependent codecs: Safari supports `audio/mp4`, while Chromium/Firefox typically record `audio/webm;codecs=opus` (or `audio/mp4` on newer Chromium). Echoes Web negotiates `audio/mp4` first when supported, falling back to `audio/webm`, and stores the exact `mimeType` in the encrypted `Attachment` metadata.

## 6. PWA Installation Variance Across Browsers
- **Chromium (Chrome, Brave, Edge, Android Chrome)**: Supports `beforeinstallprompt` for an in-app Install button + standalone display mode.
- **Safari / iOS**: Does not emit `beforeinstallprompt`; requires manual `Share → Add to Home Screen` (Echoes Web shows tailored iOS instructions).
- **Firefox Desktop**: Limited native PWA install support; works fully as an offline-capable web app.

## 7. Web Deployment Trust Model
- Unlike signed Android APKs verified by OS signature pinning, a web operator serving static files could theoretically serve modified JavaScript on a subsequent page load.
- Mitigations implemented in Echoes Web: reproducible zero-dependency builds, public source code, SHA-256 release checksums, SBOM generation, strict CSP (`script-src 'self'`), minimal CI/CD deploy permissions, and full support for self-hosting on user-controlled infrastructure.

## 8. Network Metadata Privacy
- Even with NIP-44 v2 end-to-end encryption and AES-256-GCM attachments, Nostr relays and Blossom/NIP-96 media servers observe client IP addresses, connection timing, event kinds (`30078`, `30789`, `5`), ciphertext sizes, and `p`/`d` tags. Echoes Web does not claim anonymity; users requiring network-layer anonymity should connect via Tor/VPN.
