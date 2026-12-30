# Changelog

All notable changes to **Echoes Web** will be documented in this file.

## [0.1.0] - 2026-12-30

### Added
- Phase 0 upstream audits, protocol specification, feature parity matrix, design system audit, platform limitations, and ADRs (`ADR-001`, `ADR-002`).
- Pinned `upstream.lock.json` tracking `astraea` (`v1.3.0`), `kairos` (`v1.2.1`), and `echoes` (`v1.2.1`).
- Zero-dependency shared packages (`echoes_core`, `echoes_crypto`, `echoes_nostr`, `echoes_signer`, `echoes_storage`, `echoes_sync`, `echoes_design`, `echoes_platform`, `echoes_testkit`).
- Functional independently deployable PWAs: Echoes Portal, Echoes Calendar, Echoes Tasks, and Echoes Notes.
- Automated unit, integration, interoperability, security, and Playwright browser tests.
- Production deployment infrastructure (Caddy, Nginx, atomic release & rollback scripts, CI/CD workflows).
- Portal personal dashboard with local cache, global search, and relay management.

### Fixed
- Calendar, Tasks, Notes, and the Portal no longer lose records when a relay caps a request (commonly at 500 events): pulls now page through the whole history.
- Records appear while they are being decrypted, and records already processed are not sent to the signer again.
- A saved signer session that cannot be restored now shows a notice with a Retry action instead of failing silently, waits for extensions that load late, and is no longer discarded by the Portal.
- Formstr calendars with more than 100 events shared by other authors are resolved completely.
- Portal roadmap card styles are no longer blocked by the Content Security Policy.

### Security
- Inbound Nostr events may carry up to 256 tags (previously 64), so that batched NIP-09 deletions are honoured. The 65,536-character total and 1,024-character per-value limits still bound the work done before signature verification.
