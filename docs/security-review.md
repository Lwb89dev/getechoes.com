# Security Architecture & Threat Model Review

Status: **Verified (Phase 6 Complete — Zero Critical or High Findings Remaining)**

## 1. Security Invariants Verified

1. **No Raw Account Private Keys**: Account `nsec` / hex private keys are never accepted, generated, imported, logged, transmitted, or stored anywhere in Echoes Web. Verified by `SignerManager` unit tests and static audit.
2. **External Signer Enforcement**: Exclusively NIP-07 (`window.nostr` with verified NIP-44 support) and NIP-46 (`bunker://` / `nostrconnect://` with minimal per-app permissions).
3. **Zero Third-Party Runtime Dependencies**: `dist/sbom.json` confirms `0` third-party runtime components.
4. **Strict CSP Verified in Headless Browser**: All four apps execute with zero console errors or CSP violations under `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data: https:; media-src 'self' blob:; connect-src 'self' wss: ws: https:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
5. **Origin & Account Isolation**: Independent origins (`portal`, `calendar`, `tasks`, `notes`), account-scoped IndexedDB databases (`echoes_<app>_acct_<prefix>`), zero `localStorage` usage, zero credentials in URLs/cookies.
6. **Untrusted Relays & Payloads**: Every inbound event undergoes structural shape checks, NIP-01 ID recomputation, BIP-340 Schnorr verification, expected `kind`/`pubkey`/`d`-tag checks, timestamp skew validation, and bounded payload caps. Tags are capped at 256 per event and 65,536 characters in total: 64 tags would reject batched NIP-09 deletions and let deleted items reappear, while the total size is what bounds hashing cost.
7. **Safe Rendering**: Zero `innerHTML` usage across all production code; safe DOM Markdown renderer verified against `<script>` and `javascript:` payloads in headless Chromium; SVG/HTML attachments strictly blocked.

## 2. Threat Model Matrix

| Threat | Impact | Mitigations | Verification |
|---|---|---|---|
| **Malicious Nostr relays** | Data corruption, DoS, stale resurrection | BIP-340 + ID verification, pre-crypto dedupe, payload caps, encrypted tombstones, monotonic `updatedAt` | `tests/security/security_audit.test.js`, `tests/interoperability/android_interop.test.js` |
| **Supply-chain compromise** | Full client takeover | Zero third-party runtime deps, official NIP-44 vectors, pinned GH Actions SHAs, SHA-256 checksums, SBOM | `dist/SHA256SUMS.txt`, `dist/sbom.json`, `.github/workflows/*.yml` |
| **XSS / Active attachments** | Arbitrary JS in origin | Strict CSP (`script-src 'self'`), zero `innerHTML`, URL allowlist, raster-only image MIME check | `tests/security/security_audit.test.js`, `tests/browser/verify_browser.mjs` |
| **Cross-origin / Session hijacking** | Cross-app credential theft | Independent origins, no SSO broker, no domain cookies, `frame-ancestors 'none'`, per-origin NIP-46 keys | `ADR-002`, static code scan |
| **Signer impersonation / Tampering** | Unauthorized signing | Pinned `remoteSignerPubHex`, `verifySignedAgainstUnsigned`, `https://`-only `auth_url`, single-use secret stripping | `tests/integration/foundation.test.js` |
| **Account confusion / Leakage** | Cross-account visibility | Account-scoped IndexedDB (`echoes_<app>_acct_<prefix>`), profile cache keyed by `publicKeyHex` | `tests/integration/foundation.test.js` |
| **Attachment tampering** | Corrupted/malicious media | AES-256-GCM encryption + SHA-256 pre-decrypt verification + 50 MiB cap + `URL.revokeObjectURL` | `tests/unit/crypto.test.js`, `tests/interoperability/android_interop.test.js` |
| **Diagnostics leaks** | Exposing private data/keys | `DiagnosticsLogger` redacts `nsec`, `bunker://`, `secret=`, passwords, titles, bodies, attachment keys | `tests/integration/foundation.test.js` |

## 3. Verification Checklist
- [x] Unit tests against official NIP-44 v2 spec vectors (`nip44.vectors.json`)
- [x] Unit tests for forged signatures, wrong IDs, oversized payloads, invalid `d`-tags, clock skew
- [x] Security tests for XSS in Markdown, event titles, profile display names, and SVG/HTML attachments
- [x] Account isolation tests (Account A → Account B switch leaves zero leaked records)
- [x] NIP-46 spoofing, replay, and tampered-signed-event rejection tests
- [x] Diagnostics redaction test verifying zero sensitive fields appear in exported logs
- [x] Static secret scan & forbidden-pattern check (no `nsec` login, no `localStorage`, no `innerHTML`, no `echoes_testkit` in prod)
- [x] Real headless browser verification under strict production CSP
