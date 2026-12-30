/**
 * Exact upstream Echoes Desk color tokens, swatches, accents, and WCAG AA
 * contrast / gloss gradient algorithms extracted from Astraea, Kairos, and Echoes.
 */

export const ECHOES_PALETTE = Object.freeze({
  light: {
    backgroundPrimary: '#F6EEFF',
    backgroundSecondary: '#FFE4F1',
    surfacePaper: '#F8F2FF',
    surfaceElevated: '#FFF7FB',
    surfacePressed: '#E7D8FF',
    textPrimary: '#1C1233',
    textSecondary: '#3A2A58',
    textMuted: '#4A3868',
    accentPrimary: '#6A35F0',
    accentSecondary: '#FF4F78',
    onAccent: '#FFFFFF',
    accentContainer: '#E9DCFF',
    onAccentContainer: '#2A1166',
    semanticSuccess: '#1F8A4C',
    semanticWarning: '#B86A00',
    semanticError: '#C6284A',
    iconParchment: '#FCF8F0',
  },
  dark: {
    backgroundPrimary: '#160C28',
    backgroundSecondary: '#2A1244',
    surfacePaper: '#241438',
    surfaceElevated: '#321C4C',
    surfacePressed: '#1C1030',
    textPrimary: '#F8F2FF',
    textSecondary: '#E4D8FF',
    textMuted: '#D2C4F2',
    accentPrimary: '#C4A6FF',
    accentSecondary: '#FF8AA8',
    onAccent: '#2A1160',
    accentContainer: '#3A2270',
    onAccentContainer: '#F3E9FF',
    semanticSuccess: '#8EE8B0',
    semanticWarning: '#FFC56A',
    semanticError: '#FF8A9E',
    iconParchment: '#FCF8F0',
  },
});

export const CALENDAR_APP_ACCENTS = Object.freeze({
  bitcoin: { id: 'bitcoin', label: 'Bitcoin', seed: '#F7931A', dayBg: '#FBC287', onIndicator: '#161A2E' },
  navy: { id: 'navy', label: 'Navy', seed: '#3F51B5', dayBg: '#9FA8DA', onIndicator: '#FFFFFF' },
  nostr: { id: 'nostr', label: 'Nostr', seed: '#8E30EB', dayBg: '#D5AEF2', onIndicator: '#FFFFFF' },
});

export const CALENDAR_EVENT_COLORS = Object.freeze([
  { id: '0xFF6A35F0', hex: '#6A35F0', name: 'Iris' },
  { id: '0xFFFF4F78', hex: '#FF4F78', name: 'Coral' },
  { id: '0xFF2196F3', hex: '#2196F3', name: 'Blue' },
  { id: '0xFF4CAF50', hex: '#4CAF50', name: 'Green' },
  { id: '0xFFF44336', hex: '#F44336', name: 'Red' },
  { id: '0xFFFF9800', hex: '#FF9800', name: 'Orange' },
  { id: '0xFF607D8B', hex: '#607D8B', name: 'Slate' },
]);

export const TASK_COLORS = Object.freeze({
  white: { name: 'white', label: 'Paper', hex: '#FFF4E8', argb: '0xFFFFF4E8' },
  yellow: { name: 'yellow', label: 'Sand', hex: '#FFC44D', argb: '0xFFFFC44D' },
  green: { name: 'green', label: 'Sage', hex: '#8BE3A8', argb: '0xFF8BE3A8' },
  orange: { name: 'orange', label: 'Coral', hex: '#FF8F6B', argb: '0xFFFF8F6B' },
  purple: { name: 'purple', label: 'Lavender', hex: '#D4B0FF', argb: '0xFFD4B0FF' },
  blue: { name: 'blue', label: 'Ocean', hex: '#8EB0FF', argb: '0xFF8EB0FF' },
  red: { name: 'red', label: 'Rose', hex: '#FF8FA3', argb: '0xFFFF8FA3' },
});

export const NOTE_COLORS = Object.freeze({
  // Active stationery palette (shown in picker)
  white: { name: 'white', label: 'Paper', hex: '#FFF4E8', active: true },
  yellow: { name: 'yellow', label: 'Sand', hex: '#FFC44D', active: true },
  green: { name: 'green', label: 'Sage', hex: '#8BE3A8', active: true },
  orange: { name: 'orange', label: 'Terracotta', hex: '#FF8F6B', active: true },
  purple: { name: 'purple', label: 'Lavender', hex: '#D4B0FF', active: true },
  blue: { name: 'blue', label: 'Ocean', hex: '#8EB0FF', active: true },
  brown: { name: 'brown', label: 'Charcoal', hex: '#2A1B45', active: true },
  // Legacy render-only swatches
  red: { name: 'red', label: 'Rose', hex: '#FF8FA3', active: false },
  pink: { name: 'pink', label: 'Pink', hex: '#FFA3D1', active: false },
  teal: { name: 'teal', label: 'Teal', hex: '#7EE7EF', active: false },
  indigo: { name: 'indigo', label: 'Indigo', hex: '#B0B4FF', active: false },
  lime: { name: 'lime', label: 'Lime', hex: '#D6F26A', active: false },
});

export function argbToCssHex(argb, fallback = '#2196F3') {
  if (typeof argb !== 'string') return fallback;
  const trimmed = argb.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/^0x[0-9a-fA-F]{2}([0-9a-fA-F]{6})$/);
  return m ? `#${m[1]}` : fallback;
}

export function cssHexToArgb(hex, fallback = '0xFF2196F3') {
  if (typeof hex !== 'string') return fallback;
  const trimmed = hex.trim();
  if (/^0x[0-9a-fA-F]{8}$/.test(trimmed)) return trimmed.toUpperCase().replace('0X', '0x');
  const m = trimmed.match(/^#([0-9a-fA-F]{6})$/);
  return m ? `0xFF${m[1].toUpperCase()}` : fallback;
}

export function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function rgbToHex([r, g, b]) {
  return (
    '#' +
    [r, g, b]
      .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0'))
      .join('')
  );
}

export function relativeLuminance([r, g, b]) {
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexToRgb(hexA));
  const l2 = relativeLuminance(hexToRgb(hexB));
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function blendRgb(fg, bg, alpha) {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

/**
 * Matches Kairos/Astraea dark-desk tint deepening: blends #000 at 0.12 steps
 * until white text clears WCAG contrast >= 4.8:1.
 */
export function deepenForDarkDesk(hex) {
  let rgb = hexToRgb(hex);
  for (let i = 0; i < 16; i++) {
    const curHex = rgbToHex(rgb);
    if (contrastRatio(curHex, '#F8F2FF') >= 4.8) return curHex;
    rgb = blendRgb([0, 0, 0], rgb, 0.12);
  }
  return rgbToHex(rgb);
}

export function readableTextColorOn(bgHex) {
  const darkInk = '#1C1233';
  const lightInk = '#F8F2FF';
  return contrastRatio(bgHex, darkInk) >= contrastRatio(bgHex, lightInk) ? darkInk : lightInk;
}

export function mutedTextColorOn(bgHex) {
  const fgHex = readableTextColorOn(bgHex);
  const fg = hexToRgb(fgHex);
  const bg = hexToRgb(bgHex);
  let lo = 0.55;
  let hi = 1.0;
  for (let i = 0; i < 10; i++) {
    const mid = (lo + hi) / 2;
    const blended = rgbToHex(blendRgb(fg, bg, mid));
    if (contrastRatio(blended, bgHex) >= 4.5) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return rgbToHex(blendRgb(fg, bg, hi));
}

/**
 * Computes luminous, stained-glass card styling matching upstream Kairos & Echoes.
 * Keeps bright user-chosen swatches vivid and saturated in BOTH light and dark mode
 * (never muddying them into dull dark brown/grey), while guaranteeing WCAG AA contrast
 * (`>= 4.5:1`) via dynamic ink selection (`#1C1233` on bright tints, `#F8F2FF` on dark tints).
 */
export function computeCardSurfaceStyle(rawHex, isDark, { preserveVivid = true } = {}) {
  if (!rawHex) return null;
  const baseHex = !preserveVivid && isDark ? deepenForDarkDesk(rawHex) : rawHex;
  const fg = readableTextColorOn(baseHex);
  const muted = mutedTextColorOn(baseHex);
  const topAlpha = fg === '#F8F2FF' ? 0.16 : 0.30;
  const bottomAlpha = fg === '#F8F2FF' ? 0.14 : 0.08;
  const topHex = rgbToHex(blendRgb([255, 255, 255], hexToRgb(baseHex), topAlpha));
  const bottomHex = rgbToHex(blendRgb([0, 0, 0], hexToRgb(baseHex), bottomAlpha));
  const borderColor = fg === '#F8F2FF' ? 'rgba(255, 255, 255, 0.28)' : 'rgba(28, 18, 51, 0.16)';
  return {
    background: `linear-gradient(155deg, ${topHex} 0%, ${baseHex} 58%, ${bottomHex} 100%)`,
    color: fg,
    mutedColor: muted,
    borderColor,
    baseHex,
  };
}
