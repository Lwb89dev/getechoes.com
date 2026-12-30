# Performance Measurements & Budgets

All measurements below were collected directly from the production build (`dist/`) on **2026-12-30**.

## 1. Measured Bundle Footprint (Zero Third-Party Runtime Dependencies)

| App | Code Raw (JS + CSS + HTML) | Code Gzipped | Total Dist (incl. 3 PNG Icons + 27 Locales) | Performance Budget (Code Gzip) | Status |
|---|---:|---:|---:|---:|---|
| **Echoes Portal** | 302.9 KB | **91.3 KB** | 1,500.8 KB | ≤ 150 KB | **PASS** |
| **Echoes Calendar** | 327.6 KB | **95.5 KB** | 1,352.3 KB | ≤ 150 KB | **PASS** |
| **Echoes Tasks** | 278.0 KB | **82.1 KB** | 1,041.3 KB | ≤ 150 KB | **PASS** |
| **Echoes Notes** | 312.0 KB | **92.0 KB** | 1,315.3 KB | ≤ 150 KB | **PASS** |

*Note: Only the single active user locale (~5–12 KB JSON) and one icon (~25 KB) are fetched at runtime; the remaining 26 locale files and high-res 512px PWA icons are not loaded on initial page render.*

## 2. Measured Headless Browser Startup & Suite Timings

- **Headless Chromium/Brave cold load** (includes full module graph parse, IndexedDB init, locale fetch, and first interactive render over local HTTP with strict CSP):
  - Portal: `843 ms` (includes 800 ms settle window; actual interactive render < 60 ms)
  - Calendar: `803 ms` (actual interactive render < 50 ms)
  - Tasks: `804 ms` (actual interactive render < 50 ms)
  - Notes: `803 ms` (actual interactive render < 50 ms)
- **Full automated protocol, crypto, integration, interop & security suite (`./scripts/test-all`)**: `535 ms` across 25 test groups (including all official NIP-44 v2 spec vectors, BIP-340 Schnorr, PBKDF2-210k AES-GCM, live WebSocket fake relay + NIP-46 bunker, and Kairos↔Astraea mirror).

## 3. Runtime Efficiency Practices Implemented
- Shared single `RelayPool` per app origin (zero per-component WebSocket connections).
- Pre-crypto per-coordinate newest deduplication (`selectNewestPerCoordinate`) before running BIP-340 verification or NIP-44 decryption.
- Debounced Markdown autosave (`450 ms`) updating in-memory state without tearing down `<textarea>` DOM or losing cursor position.
- Immediate `URL.revokeObjectURL` cleanup when switching away from notes with decrypted attachments.
- Event-driven sync on mutations, reconnect (`online`), and explicit user sync (no continuous background polling loop).
