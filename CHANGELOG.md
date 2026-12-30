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
