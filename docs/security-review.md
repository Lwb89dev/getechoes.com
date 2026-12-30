# Security Architecture & Threat Model Review

Status: **Audited 2026-12-30. No known Critical or High finding is open.** This was an internal review by reading and testing the code, not an independent audit. See section 4 for the findings and section 5 for what remains.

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
- [x] Regression tests for the December 2026 findings (`tests/security/hardening.test.js`), each confirmed to fail on the code before the fix
- [x] Encryption switch, locking and wipe with several tabs open, and offline start of Calendar, Tasks and Notes, in a real browser

## 4. Findings of December 2026 (all fixed)

| Severity | Finding | Fix |
|---|---|---|
| High | Anyone who knew the id of a note shared with a user, such as another recipient, could overwrite it, become its owner and receive the user's later edits | Only the recorded owner can update a shared note |
| Medium | A collaborator's edit proposal could name a blob on the owner's device, which was then uploaded and shared with them | `localPath` is dropped from everything received; only blobs added on this device are uploaded |
| Medium | A crafted note body could freeze the tab (exponential and quadratic regular expressions) | Bounded, unambiguous expressions |
| Medium | One relay could hide genuine records behind forged ones, because duplicates were dropped before signatures were checked | Newest event per relay is tried in turn until one is authentic, and an id seen before must still match its event; one relay cannot fill the whole fetch budget |
| Medium | With several tabs open, another tab kept writing plaintext after local encryption was enabled; attachments were never encrypted; queued note deletions held the whole note | State is checked in the transaction of every write; attachments are encrypted; the queue holds ids only |
| Medium | Closing the tab while encryption was being disabled made records unreadable | Records and encryption state change in one transaction; attachments already decrypted are encrypted again at the next unlock |
| Medium | "Delete Local Data" left the data in place while another tab was open, and kept the signer session | Other tabs release the database and reload; the session is removed; a blocked deletion is reported |
| Medium | Deletions and share revocations were reported as done even if no relay accepted them | They stay queued and are retried |
| Medium | An edit made while the same item was being published could be dropped from the sync queue | Queue entries carry a revision |
| Medium | A Portal refresh still running during an account switch could write one account's data into the other's cache | A refresh stops when its account is no longer active |
| Medium | While switching accounts, the signer of the new account could publish the previous account's queued notes, or drop its queued events and tasks | Sync stops unless the signer belongs to the open account |
| Medium | A Formstr event by another author could replace one of the user's own events | Records of another author are never replaced |
| Low | Relays, home relay, upload server and an open edit conflict carried over to the next account signed in | They are reset on an account switch |
| Low | One own calendar event with an impossible date aborted every later pull | Dates are range-checked |
| Low | Opening a note contacted servers chosen by another person, revealing the reader's IP address, even after the sharing had ended | Attachments load after a click unless they are on a built-in host or the user's own upload server |
| Low | Tasks and Notes did not cache their modules, so they did not start offline; the Nginx example served scripts with the wrong type; deployment scripts and the release workflow did not validate or quote their inputs | Fixed |

## 5. Residual risks

- Local encryption does not cover settings, sync metadata (ids and times), or the Portal's dashboard cache.
- A NIP-46 client key is stored unencrypted in IndexedDB. It can ask the remote signer to act until the user signs out or revokes it there.
- The secp256k1 code is not independently audited and not constant-time. It only handles ephemeral keys.
- Relays can withhold events, and a hostile relay can still use up part of the limits on inbound shares and coordinates.
- Whoever serves the site can change its code. Published checksums only help people who compare them.
- If sending an update to one recipient of a shared note fails, it is not retried until the next edit.
- Calendar and Tasks count an item as published once one relay accepts it. The other relays get the same signed event later, while the app is open, for up to 7 days; after that they lack that version until the next edit.
- The Nginx and Caddy examples were reviewed but not run.
