# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Echoes Web**, please report it privately rather than opening a public issue:

- Open a GitHub Security Advisory on the repository, or contact the maintainer privately via GitHub (`@Lwb89dev`).
- Include reproduction steps, affected app (`portal`, `calendar`, `tasks`, `notes`, or shared package), and impact assessment.

## Security Guarantees & Non-Goals

### Guaranteed by Architecture
- **No raw private keys (`nsec`/hex)**: Echoes Web never requests, generates, imports, transmits, or stores account private keys. Authentication uses NIP-07 browser extensions or NIP-46 remote signers exclusively.
- **End-to-end encryption**: Calendar events, tasks, notes, and attachments are encrypted client-side (NIP-44 v2 and AES-256-GCM) before leaving the browser.
- **Zero centralized database & zero telemetry**: No analytics, no tracking scripts, no external fonts, and no Echoes backend storing user data.

### Explicit Limitations
- **Network metadata**: Nostr relays and Blossom/NIP-96 media servers observe IP addresses, timestamps, event kinds, ciphertext sizes, and public tags (`d`, `p`, `e`, `a`).
- **Web hosting trust**: A web server operator can theoretically serve modified client JavaScript. Mitigate by verifying published release checksums or self-hosting from source.
- **Unlocked browser context**: Optional local password encryption protects data at rest when locked, but cannot protect an already-unlocked session against malicious JavaScript or compromised browser extensions running in the same origin.
