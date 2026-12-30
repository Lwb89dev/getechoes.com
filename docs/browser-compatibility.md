# Browser Compatibility Report

| Capability | Chromium / Brave / Chrome / Edge | Firefox (Desktop & Android) | Safari (macOS & iOS/iPadOS) |
|---|---|---|---|
| Core ES Modules, WebCrypto (PBKDF2 + AES-GCM + SHA-256), IndexedDB | **Verified (Brave/Chromium headless)** | Supported (standards-based) | Supported (standards-based) |
| Strict CSP (`script-src 'self'`) | **Verified (0 violations)** | Supported | Supported |
| NIP-07 Browser Extensions (`window.nostr` + NIP-44) | Supported (Alby, nos2x, etc.) | Supported (nos2x-fox, Alby) | Supported (Nostore on iOS/macOS) |
| NIP-46 Remote Signer (`bunker://` & `nostrconnect://` QR) | **Verified over live WebSocket** | Supported | Supported |
| Independent PWA Installation | `beforeinstallprompt` install button + standalone window | Bookmark / offline web app (desktop lacks native PWA install prompt) | Manual `Share → Add to Home Screen` (iOS) / `File → Add to Dock` (macOS) |
| Offline Shell & IndexedDB Persistence Across Reload | **Verified** | Supported | Supported (OS may evict inactive origins after extended disuse) |
| Voice Note Recording (`MediaRecorder`) | `audio/webm` / `audio/mp4` | `audio/webm` / `audio/ogg` | `audio/mp4` |
| Active-Tab Browser Notifications | Supported (opt-in permission) | Supported (opt-in permission) | Supported (requires Home Screen PWA on iOS 16.4+) |
| Responsive Viewports (`320px` – `2560px`, 200% zoom) | **Verified at 1440×900, 768×1024, 390×844, 320×568 (0 overflow)** | Supported (CSS Grid/Flex) | Supported (`viewport-fit=cover` + `env(safe-area-inset-*)`) |

### Local Verification Note
Automated browser execution on this workstation ran against `/usr/bin/brave` (Chromium engine) via Chrome DevTools Protocol across all four independent origins under strict production CSP headers. Firefox and WebKit engines were not installed on this host and should be verified in CI or on target devices prior to public launch.
