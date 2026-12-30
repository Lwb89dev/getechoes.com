# ADR-003: Extensible Portal Life Dashboard, IndexedDB Caching & Future Echoes Mail (Nostr)

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

The Echoes Portal (`getechoes.com`) serves both as the lightweight unauthenticated landing page and, once signed in via NIP-07 or NIP-46, as the user's unified daily workspace dashboard across Calendar (Astraea), Tasks (Kairos), and Notes (Echoes).

Two architectural needs emerged from real usage:
1. Navigating between Portal and the independent app origins (`calendar.*`, `tasks.*`, `notes.*`) previously forced Portal to re-fetch and re-decrypt every event, task, and note on each return.
2. The ecosystem is planned to expand with **Echoes Mail** — a decentralized, end-to-end encrypted email client over Nostr shipping both as a native Android application and as an independent web application (`mail.getechoes.com`).

## Decision

1. **Account-Isolated IndexedDB Caching in Portal**:
   - Portal persists decrypted dashboard state (`calEvents`, `tasks`, `notes`, `nip65Relays`, `customRelays`, `profile`, `lastSyncedAt`, `module_prefs`) inside `AccountStorage('portal', pubkeyHex)` (`echoes_portal_acct_<prefix>`).
   - On sign-in or page return, Portal hydrates and renders cached data immediately (zero blank state) before establishing signer or relay round-trips.
   - Automatic background refresh runs only when the cache is absent or older than `CACHE_TTL_MS` (120 seconds); manual `↻ Refresh` forces an immediate pull.
   - Separate per-protocol Nostr REQ filters prevent high-volume `kind: 5` deletions or other `kind: 30078` events from truncating Calendar events under relay default per-filter limits.

2. **Extensible Module Registry (`SUITE_MODULES`) & Future Echoes Mail Slot**:
   - `packages/echoes_core/config.js` reserves the optional `mail` subdomain (`mail.<rootDomain>`) cleanly alongside `calendar`, `tasks`, and `notes`, without breaking existing 4-origin configs.
   - `apps/portal/main.js` registers ecosystem pillars declaratively in `SUITE_MODULES`, displaying active apps with live counts and Android APK links alongside the planned **Echoes Mail (Nostr)** module.
   - Planned Echoes Mail protocol boundary:
     - Same single Nostr identity (NIP-07 / NIP-46 on web, Amber / local key on Android; zero raw `nsec` in browser).
     - NIP-17 / NIP-59 gift-wrapped encrypted messages + NIP-44 v2 payloads for Nostr-native mail, plus an optional self-hostable Nostr↔SMTP/IMAP bridge for legacy email interoperability.
     - Independent origin (`mail.getechoes.com`), independent service worker, independent `AccountStorage('mail', pubkeyHex)`, and a plug-in Dashboard column + global search integration when implemented.

## Consequences

- Returning to Portal from Calendar, Tasks, or Notes is instantaneous and offline-capable.
- Users can inspect/manage custom relays and cache directly inside Portal without duplicating credentials across origins.
- Adding Echoes Mail later requires zero redesign of the Portal shell, origin configuration, or account-isolation model.
