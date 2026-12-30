# Echoes Web — Decentralized Productivity Suite

**One identity. Your data. Your workspace.**

Echoes Web is the local-first, privacy-first, Nostr-powered web counterpart to the Echoes Android ecosystem:

- **Echoes Portal** (`https://echoes.<TLD>`) — Lightweight public homepage & optional authenticated overview.
- **Echoes Calendar** (`https://calendar.echoes.<TLD>`) — Web counterpart to [Astraea](https://github.com/Lwb89dev/astraea) (`kind: 30078`, `d: epochs:<id>`, Formstr `32123`/`32678`, NIP-52 `31922`/`31923`, `.ics` / encrypted `.ics.json`).
- **Echoes Tasks** (`https://tasks.echoes.<TLD>`) — Web counterpart to [Kairos](https://github.com/Lwb89dev/kairos) (`kind: 30789`, `d: checkmarks:<id>`, one-way Astraea Calendar mirror).
- **Echoes Notes** (`https://notes.echoes.<TLD>`) — Web counterpart to [Echoes Notes](https://github.com/Lwb89dev/echoes) (`kind: 30078`, Markdown + `++underline++`, Checklists, Diary timeline, `[[wikilinks]]`, hub-and-spoke E2EE sharing, Blossom/NIP-96 AES-256-GCM attachments).

## Security & Architecture Highlights

- **Zero raw private keys**: Authenticates exclusively via **NIP-07** browser extensions (with explicit NIP-44 capability verification) and **NIP-46** remote signers (`bunker://` and `nostrconnect://` QR). No raw `nsec`/hex input, generation, storage, or developer bypass mode exists.
- **Zero third-party runtime dependencies**: Audited pure-ESM secp256k1 / BIP-340 Schnorr / ChaCha20 / NIP-44 v2 (verified against official `nip44.vectors.json`) + native WebCrypto AES-256-GCM & PBKDF2-HMAC-SHA256.
- **Strict CSP**: Runs under `script-src 'self'` with zero `innerHTML` and zero `localStorage` secrets.
- **Independent PWAs & account isolation**: Each app has its own origin, manifest, service worker, and account-scoped IndexedDB databases (`echoes_<app>_acct_<prefix>`), plus optional local passphrase encryption and 27 upstream languages.

## Quick Start (Development & Testing)

Requires **Node.js >= 22** (tested on Node v26.13.1). Zero `npm install` step needed.

```bash
# 1. Verify upstream lock, 27-language locales, and static security invariants
./scripts/check-upstream

# 2. Run all unit, integration, Android interoperability, and security tests
./scripts/test-all

# 3. Build all 4 independent production apps into dist/ (+ SHA256SUMS.txt & sbom.json)
ECHOES_ENV=staging ECHOES_ROOT_DOMAIN=echoes.lwb.one ./scripts/build-all

# 4. Run headless browser verification (Chromium/Brave)
node tests/browser/verify_browser.mjs

# 5. Dry-run atomic deployment
./scripts/deploy all
```

## Repository Layout

```text
echoes-web/
├── apps/               # portal, calendar, tasks, notes (independent PWAs)
├── packages/           # echoes_{core,crypto,nostr,signer,storage,sync,design,platform,testkit}
├── integrations/       # upstream wire codecs: astraea, kairos, echoes
├── assets/             # resized upstream icons & compiled 27-language JSON locales
├── tests/              # unit, integration, interoperability, security, browser, fixtures
├── deployment/         # Caddy, Nginx, staging config, atomic deploy & rollback scripts
├── scripts/            # build-all, test-all, audit-upstream, check-upstream, deploy
├── docs/               # audits, protocol spec, parity matrix, ADRs, screenshots, guides
└── upstream.lock.json  # pinned upstream commits & protocol versions
```

## Documentation

- [Upstream Technical Audit](docs/upstream-audit.md) & [Upstream Compatibility](docs/upstream-compatibility.md)
- [Verified Nostr Protocol Specification](docs/protocol-specification.md)
- [Feature Parity Matrix](docs/feature-parity-matrix.md)
- [Design System Audit](docs/design-system-audit.md)
- [Architecture Decision Records](docs/architecture-decisions/) (`ADR-001`, `ADR-002`)
- [Security Review & Threat Model](docs/security-review.md) & [SECURITY.md](SECURITY.md)
- [Platform Limitations](docs/platform-limitations.md) & [Known Limitations](docs/known-limitations.md)
- [Browser Compatibility](docs/browser-compatibility.md) & [Performance Report](docs/performance-report.md)
- [Deployment Guide](docs/deployment-guide.md)

## License

GNU General Public License v3.0 — see [LICENSE](LICENSE).
