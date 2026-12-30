<p align="center">
  <img src="docs/media/hero.webp" alt="Echoes: the dashboard, calendar, tasks and notes side by side" width="100%">
</p>

<h1 align="center">Echoes for the web</h1>

<p align="center">
  A calendar, a task list and a notebook that belong to you.<br>
  Encrypted on your device, synced over <a href="https://nostr.com">Nostr</a>, usable offline.
</p>

<p align="center">
  <a href="https://github.com/Lwb89dev/getechoes.com/actions/workflows/ci.yml"><img src="https://github.com/Lwb89dev/getechoes.com/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-7C4DFF" alt="License: GPL-3.0"></a>
  <img src="https://img.shields.io/badge/runtime_dependencies-0-00A896" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/languages-27-FF4F78" alt="27 languages">
</p>

This repository holds the source of **getechoes.one**: a home page with a personal dashboard, and three web apps that match the Echoes apps for Android. You sign in with your Nostr identity. There is no Echoes account and no Echoes server holding your data: the apps encrypt your events, tasks and notes in the browser and store them on the Nostr relays you choose.

> **Status:** version 0.1.0, before the first public release. The code has automated tests but has not had an independent security audit.

## The apps

### Portal

The home page introduces the suite. Once you sign in, it becomes a dashboard with today's events, tasks that are due, recent notes and one search box for all of them.

<img src="docs/media/portal.webp" alt="Portal dashboard with today's events, pending tasks and recent notes" width="100%">

### Calendar

Month, week, day and agenda views, with recurring events, reminders, time zones, locations and invitations. It imports and exports `.ics` files and works with [Calendar by Formstr](https://calendar.formstr.app).

<img src="docs/media/calendar.webp" alt="Month view in Echoes Calendar with an event selected" width="100%">

### Tasks

Smart lists, tags, priorities, due dates and batch actions. A task with a due date can also appear in your calendar.

<img src="docs/media/tasks.webp" alt="Task list in Echoes Tasks with one task open" width="100%">

### Notes

Markdown notes, checklists and a diary, connected with `[[wikilinks]]`. You can share a note with another Nostr user and add encrypted attachments.

<img src="docs/media/notes-editor.webp" alt="Echoes Notes with a Markdown note open next to the list" width="100%">

### On your phone

Each app is a separate PWA, so you can install only the ones you want.

<p align="center">
  <img src="docs/media/portal-mobile.webp" alt="Portal on a phone" width="30%">
  <img src="docs/media/calendar-mobile.webp" alt="Calendar agenda on a phone" width="30%">
  <img src="docs/media/tasks-mobile.webp" alt="Tasks on a phone" width="30%">
</p>

<sub>All screenshots show made-up data from a throwaway demo identity.</sub>

## How your data is protected

- **Your private key stays in your signer.** Sign in with a browser extension (NIP-07) or a remote signer such as Amber (NIP-46). Echoes never asks for an `nsec`, and has no way to enter one.
- **Relays see only ciphertext.** Events, tasks and notes are encrypted with NIP-44 v2 before they leave the browser. Relays can still see your public key, when you publish, how large each record is, and whom you share with.
- **It works offline.** Data is kept in IndexedDB, separately for each app and account. In Calendar, Tasks and Notes you can add a passphrase that encrypts the local copy of your records and attachments. Settings, and the dashboard cache of the home page, are not covered.
- **No third-party code at runtime.** The apps are plain JavaScript modules with no runtime dependencies, served under a strict Content Security Policy.

See the [security review](docs/security-review.md) and [known limitations](docs/known-limitations.md) for the details, and [SECURITY.md](SECURITY.md) to report a vulnerability.

## Works with the Android apps

The web apps use the same formats as their Android counterparts, so both stay in sync through your relays.

| Web app | Android app | Nostr event kind |
|---|---|---|
| Calendar | [astraea](https://github.com/Lwb89dev/astraea) | `30078`, plus Formstr `32123` / `32678` and read-only NIP-52 |
| Tasks | [kairos](https://github.com/Lwb89dev/kairos) | `30789` |
| Notes | [echoes](https://github.com/Lwb89dev/echoes) | `30078` |

## Run it locally

You need Node.js 22 or later. There is nothing to install.

```bash
git clone https://github.com/Lwb89dev/getechoes.com.git
cd getechoes.com
npm run dev
```

| App | Address |
|---|---|
| Portal | http://localhost:4170 |
| Calendar | http://localhost:4171 |
| Tasks | http://localhost:4172 |
| Notes | http://localhost:4173 |

Run the tests with `npm test`. If you have Brave at `/usr/bin/brave`, `node tests/browser/verify_browser.mjs` also checks the built apps in a real browser.

## Build and host it yourself

The build produces four static sites, so any web server can host them. Set your own domain when you build:

```bash
ECHOES_ENV=production ECHOES_ROOT_DOMAIN=example.com npm run build
```

The output goes to `dist/`, with checksums and a software bill of materials. The [deployment guide](docs/deployment-guide.md) covers DNS, Caddy, Nginx and rollbacks.

## Project layout

```text
apps/            portal, calendar, tasks, notes
packages/        shared code: crypto, Nostr, signers, storage, sync, design
integrations/    data formats shared with the Android apps
tests/           unit, integration, interoperability, security and browser tests
deployment/      Caddy and Nginx examples, deploy and rollback scripts
docs/            protocol, security, architecture and deployment documentation
```

Good places to start reading: the [protocol specification](docs/protocol-specification.md), the [architecture decisions](docs/architecture-decisions/) and the [feature comparison with Android](docs/feature-parity-matrix.md).

## License

[GNU General Public License v3.0](LICENSE)
