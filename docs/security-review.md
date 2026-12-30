# Security Architecture & Threat Model Review

Status: **Initial Threat Model (Phase 0)** — updated continuously through Phase 6 security testing.

## 1. Security Invariants

1. **No Raw Account Private Keys**: Account `nsec` / hex private keys are never accepted, generated, imported, logged, transmitted, or stored anywhere in Echoes Web.
2. **External Signer Enforcement**: Exclusively NIP-07 (`window.nostr` with verified NIP-44 support) and NIP-46 (`bunker://` / `nostrconnect://` with minimal requested permissions).
3. **Zero Third-Party Runtime Dependencies**: Eliminates npm supply-chain compromise in browser bundles.
4. **Strict CSP**: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data: https:; media-src 'self' blob:; connect-src 'self' wss: ws: https:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
5. **Origin & Account Isolation**: Independent origins (`portal`, `calendar`, `tasks`, `notes`), account-scoped IndexedDB databases (`echoes_<app>_<pubkeyPrefix>`), no credentials in `localStorage`/URLs/cookies.
6. **Untrusted Relays & Payloads**: Every Nostr event undergoes structural shape bounds, canonical NIP-01 ID recomputation, BIP-340 Schnorr verification, expected `kind`/`pubkey`/`d`-tag consistency checks, timestamp skew validation, and bounded payload size checks before decryption or state mutation.
7. **Safe Rendering**: Markdown preview and all UI templates escape HTML entities strictly; no `innerHTML` with untrusted markup; SVG/HTML attachments are never rendered as active inline documents; object URLs are revoked on unmount.

## 2. Threat Model Matrix

| Threat | Impact | Mitigations |
|---|---|---|
| **Malicious Nostr relays** (forged events, flooding, stale replay, oversized payloads) | Data corruption, DoS, resurrection of deleted items | BIP-340 signature + ID verification, per-coordinate newest dedupe before crypto, `maxBufferedEvents`, `maxEventContentBytes`, monotonic `updatedAt`, encrypted tombstones (`deleted: true`), clock-skew rejection, exponential backoff + relay cap (`12`/`16`). |
| **Compromised dependencies / Supply chain** | Full account/data theft in browser | **Zero** third-party runtime dependencies; audited pure-ESM crypto tested against official NIP-44 v2 vectors; pinned GitHub Actions SHAs; release SHA-256 checksums & SBOM. |
| **XSS / Malicious Markdown / Malicious HTML or SVG attachments** | Arbitrary JS execution in origin | Strict CSP (`script-src 'self'`), pure DOM node construction / strict HTML escaping in Markdown renderer, allowlisted URL schemes (`https:`, `http:`, `mailto:`, `echoes:`), non-active attachment rendering (images allowlisted to raster MIME types, SVG/HTML served as download-only with `sandbox`/no inline execution). |
| **Cross-origin attacks & session hijacking** | Cross-app credential theft | No cross-origin SSO broker, no domain cookies, no credentials in URL query/fragment, `frame-ancestors 'none'`, per-origin NIP-46 ephemeral keys. |
| **Signer impersonation / Malicious NIP-46 response** | Signing unauthorized events or tampering content | Pinned `remoteSignerPubHex`, strict `p`-tag check, BIP-340 verification of every RPC response, strict comparison of returned signed event (`kind`, `tags`, `content`, `created_at`, `pubkey`) against original request, `https://`-only `auth_url`. |
| **Account confusion / Cross-account leakage** | Showing Account A's notes/events under Account B | Account-scoped IndexedDB databases, profile cache keyed by `publicKeyHex`, full in-memory state wipe on account switch / sign-out, `BroadcastChannel` sign-out sync across tabs. |
| **Malicious / Tampered Attachments** | Malware, memory exhaustion, integrity bypass | Client-side AES-256-GCM encryption before upload; HTTPS-only downloads; 50 MiB cap; SHA-256 check of ciphertext **before** decryption; MIME validation; object URL revocation. |
| **Browser storage exposure** | Local inspection on shared device | Optional PBKDF2-HMAC-SHA256 (210k) + AES-256-GCM IndexedDB encryption with explicit Lock action and clear disclosure of browser JS threat limits; zero secrets in `localStorage`. |
| **Service Worker compromise / Stale caching of private data** | Serving stale/private data from shared cache | SW caches **only** versioned static app shell assets (`GET`, same-origin); never caches WebSockets, signer traffic, external APIs, or decrypted user payloads; safe update prompt never interrupts active unsaved edits. |
| **Operator / Hosting Trust** | Server serving modified JS | Reproducible builds, open source, published release SHA-256 checksums, documented self-hosting with Caddy/Nginx. |
| **Diagnostics & Logging Leaks** | Exposing private titles, bodies, or session keys | Structured logger and diagnostics export explicitly redact NIP-46 secrets, keys, decrypted titles/descriptions/notes, and attachment keys. |

## 3. Verification Checklist (To Complete in Phase 6)
- [ ] Unit tests against official NIP-44 v2 spec vectors (`nip44.vectors.json`)
- [ ] Unit tests for forged signatures, wrong IDs, oversized payloads, invalid `d`-tags, clock skew
- [ ] Security tests for XSS in Markdown, event titles, task descriptions, profile display names, and SVG/HTML attachments
- [ ] Account isolation tests (Account A → Account B switch leaves zero leaked records)
- [ ] NIP-46 spoofing, replay, and tampered-signed-event rejection tests
- [ ] Diagnostics redaction test verifying zero sensitive fields appear in exported logs
- [ ] Static secret scan & forbidden-pattern check (no `nsec` login, no `localStorage` secrets, no `innerHTML` on untrusted data)
