# Design System Audit

Extracted directly from `upstream/echoes/lib/theme/echoes_theme.dart`, `upstream/astraea/lib/widgets/astraea_ui.dart`, `upstream/astraea/lib/utils/app_accent.dart`, `upstream/astraea/lib/utils/event_color.dart`, `upstream/kairos/lib/utils/kairos_theme.dart`, `upstream/kairos/lib/utils/task_colors.dart`, and `upstream/echoes/lib/utils/note_colors.dart`.

## 1. Shared Echoes Desk Palette (Exact Upstream Hex Tokens)

All three upstream applications share the same core aurora desk palette, with dark mode as the default.

| Token | Light Mode | Dark Mode (Default) |
|---|---|---|
| `--bg-primary` | `#F6EEFF` | `#160C28` |
| `--bg-secondary` | `#FFE4F1` | `#2A1244` |
| `--surface-paper` | `#F8F2FF` | `#241438` |
| `--surface-elevated` | `#FFF7FB` | `#321C4C` |
| `--surface-pressed` | `#E7D8FF` | `#1C1030` |
| `--text-primary` | `#1C1233` | `#F8F2FF` |
| `--text-secondary` | `#3A2A58` | `#E4D8FF` |
| `--text-muted` | `#4A3868` | `#D2C4F2` |
| `--accent-primary` | `#6A35F0` | `#C4A6FF` |
| `--accent-secondary` (`coral`) | `#FF4F78` | `#FF8AA8` |
| `--on-accent` | `#FFFFFF` | `#2A1160` |
| `--accent-container` | `#E9DCFF` | `#3A2270` |
| `--on-accent-container` | `#2A1166` | `#F3E9FF` |
| `--secondary-container` | `#FFD6E4` | `#4A2040` |
| `--on-secondary-container` | `#5A1830` | `#FFE4EE` |
| `--semantic-success` | `#1F8A4C` | `#8EE8B0` |
| `--semantic-warning` | `#B86A00` | `#FFC56A` |
| `--semantic-error` | `#C6284A` | `#FF8A9E` |
| `--border-subtle` | `rgba(255, 255, 255, 0.40)` (`#66FFFFFF`) | `rgba(255, 255, 255, 0.33)` (`#55FFFFFF`) |
| `--glass-fill` | `rgba(255, 255, 255, 0.75)` (`#BFFFFFFF`) | `rgba(36, 20, 56, 0.80)` (`#CC241438`) |
| `--glass-border` | `rgba(255, 255, 255, 0.93)` (`#EEFFFFFF`) | `rgba(255, 255, 255, 0.33)` (`#55FFFFFF`) |
| `--shadow-soft` | `#3A1870` | `#000000` |
| `--icon-parchment-bg` | `#FCF8F0` | `#FCF8F0` |

### Aurora Backdrop Gradient (Top-Left → Bottom-Right)
- **Light**: `linear-gradient(135deg, #FFD0E6 0%, #E4D0FF 35%, #FFE0C4 70%, #D4E2FF 100%)`
- **Dark**: `linear-gradient(135deg, #2A0E44 0%, #4A1868 35%, #6A2458 70%, #1A1860 100%)`

## 2. Application-Specific Color Accents & Swatches

### Calendar (`astraea`) User-Selectable App Accents
| Accent | Seed | Day Highlight | On-Indicator |
|---|---|---|---|
| `bitcoin` (default) | `#F7931A` | `#FBC287` | `#161A2E` |
| `navy` | `#3F51B5` | `#9FA8DA` | `#FFFFFF` |
| `nostr` | `#8E30EB` | `#D5AEF2` | `#FFFFFF` |

### Calendar Event Swatches (`kEventColorPalette`)
`#6A35F0` (Iris, new-event default), `#FF4F78` (Coral), `#2196F3` (Blue, model fallback), `#4CAF50` (Green), `#F44336` (Red), `#FF9800` (Orange), `#607D8B` (Blue Grey).

### Tasks Swatches (`TaskColor`)
`white`: `#FFF4E8`, `yellow`: `#FFC44D`, `green`: `#8BE3A8`, `orange`: `#FF8F6B`, `purple`: `#D4B0FF`, `blue`: `#8EB0FF`, `red`: `#FF8FA3`.

### Notes Swatches (`NoteColor`)
- **Active picker (`stationeryPalette`)**: `white` `#FFF4E8` (Paper), `yellow` `#FFC44D` (Sand), `green` `#8BE3A8` (Sage), `orange` `#FF8F6B` (Terracotta), `purple` `#D4B0FF` (Lavender), `blue` `#8EB0FF` (Ocean), `brown` `#2A1B45` (Charcoal).
- **Legacy render-only**: `red` `#FF8FA3`, `pink` `#FFA3D1`, `teal` `#7EE7EF`, `indigo` `#B0B4FF`, `lime` `#D6F26A`.

### Contrast & Gloss Rules
- Tinted surfaces compute a subtle vertical gloss gradient (`top` blended slightly lighter over `tint`) and in dark mode iteratively deepen bright tints until white text clears **WCAG ≥ 4.8:1**.
- Foreground ink is chosen dynamically (`#1C1233` vs `#F8F2FF`) for maximum contrast, and muted text clears **WCAG AA ≥ 4.5:1**.
- Frosted blur (`backdrop-filter: blur(18px)`) is reserved for chrome surfaces (top/bottom nav bars, floating search bar, modals) — never stacked onto dense scrolling cards.

## 3. Typography, Spacing, Radii, Motion

- **Fonts**: Zero external web fonts (privacy rule). Platform UI sans-serif stack (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`) for body/UI; editorial serif stack (`Georgia, "Iowan Old Style", "Palatino Linotype", serif`, weight 600, tracking `-0.03em`) for `headlineMedium` / `headlineSmall` display headings (matching Echoes & Kairos); system monospace for `npub`, event IDs, and Markdown code blocks.
- **Spacing scale**: `4px`, `8px`, `12px`, `16px`, `24px`, `32px`.
- **Corner radii**: `sm: 12px` (`14px` in Calendar), `md: 18px` (`22px` in Calendar), `lg: 24px` (`30px` in Calendar), `pill: 999px`.
- **Motion**: `quick: 180ms`, `standard: 280ms`, easing `cubic-bezier(0.22, 1, 0.36, 1)` (`easeOutCubic`). Honors `@media (prefers-reduced-motion: reduce)` by setting durations to `0ms`.

## 4. Branding Assets

Original GPL-3.0 icons copied directly from upstream `assets/icon/icon.png` and `icon_squircle.png` and resized for PWA icon matrices (`192x192`, `512x512`, maskable with `#FCF8F0` safe padding, and `favicon`):
- **Calendar**: Ring-bound parchment calendar sheet with radiating echo arcs and highlighted day cell.
- **Tasks**: Clipboard parchment sheet with sun-echo dot and teal-to-indigo checkmark.
- **Notes**: Parchment note sheet with radiating echo arcs over stacked orange/teal/blue sheets.
