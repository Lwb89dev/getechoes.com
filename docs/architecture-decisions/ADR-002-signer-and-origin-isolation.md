# ADR-002: Signer Architecture & Cross-Origin Identity Isolation

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

Echoes Web runs four independent origins (`echoes.<TLD>`, `calendar.echoes.<TLD>`, `tasks.echoes.<TLD>`, `notes.echoes.<TLD>`). Users expect one Nostr identity across the suite without weakening browser same-origin security boundaries or ever exposing their account private key (`nsec`).

## Decision

1. **Unified Signer Interface (`packages/echoes_signer`)**:
   - Exposes `getCapabilities()`, `getPublicKey()`, `signEvent(unsigned)`, `nip44Encrypt(pubkey, plaintext)`, `nip44Decrypt(pubkey, ciphertext)`, `disconnect()`, and status events.
   - **NIP-07 (`Nip07Signer`)**: Detects `window.nostr`, explicitly verifies `nip44.encrypt` and `nip44.decrypt` support before accepting login, detects lock/rejection/account-switch, and directs users lacking NIP-44 to NIP-46.
   - **NIP-46 (`Nip46Signer`)**: Supports both `bunker://` URIs and `nostrconnect://` QR/URI flows, requests minimal per-app permissions, uses an ephemeral per-origin client session keypair stored in origin-scoped IndexedDB (never `localStorage`), validates every returned signed event against the original unsigned request, enforces `https://` on `auth_url`, and clears single-use secrets immediately after `connect`.
   - **Strictly forbidden**: No raw `nsec`/hex input, key generation, import, storage, logging, or fallback mode exists anywhere in production code.

2. **Origin-Scoped Sessions & Account Isolation**:
   - No domain-wide auth cookies, no credentials in URL query/fragment, no hidden cross-origin iframes, and no wildcard `postMessage`.
   - NIP-07 naturally resolves the same identity across all four origins when authorized by the user's extension.
   - NIP-46 sessions are origin-scoped by default (each origin holds its own independent client session keypair with the user's remote signer).
   - IndexedDB databases are named `echoes_<app>_<pubkeyHex.slice(0, 16)>` (plus `echoes_<app>_local` for explicit unauthenticated local mode), preventing cross-account data leakage on account switch or logout.
   - UI clearly separates four distinct actions: **Switch Account**, **Lock Workspace**, **Disconnect Signer (Sign Out)**, and **Delete Local Data**.

## Consequences

- Compromising one subdomain origin cannot steal another origin's NIP-46 client key or IndexedDB database.
- Users on NIP-46 authorize each subdomain separately once — a deliberate security trade-off over an insecure cross-origin SSO broker.
