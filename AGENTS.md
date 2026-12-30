# AGENTS.md — Echoes Web Engineering Guidelines

## Architecture & Invariants
- Upstream repositories (`Lwb89dev/astraea`, `Lwb89dev/kairos`, `Lwb89dev/echoes`) are authoritative for protocol wire formats and are tracked in `upstream.lock.json`. Never mutate `upstream/` clones or push upstream without explicit authorization.
- **Never** add raw `nsec`/hex private key login, import, generation, storage, or fallback modes.
- **Never** store secrets or session keys in `localStorage`, URLs, or domain-wide cookies.
- **Never** hardcode production domains into application logic; all origins come from validated build/runtime configuration.
- **Never** add unnecessary third-party runtime dependencies; preserve zero-dependency core packages and strict CSP (`script-src 'self'`).
- Maintain `docs/implementation-status.md`, `docs/architecture-decisions/`, `docs/known-limitations.md`, and `docs/security-review.md` as changes land.

## Verification
- Run `./scripts/test-all` and `./scripts/build-all` before committing.
- Verify protocol compatibility tests (NIP-44 v2 vectors, Astraea `wire_payloads.json`, Kairos→Astraea calendar mirror, Echoes sharing & attachment encryption) pass with zero skipped assertions.
