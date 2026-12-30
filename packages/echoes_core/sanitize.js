/**
 * Safe HTML escaping, URL scheme validation, profile label sanitization,
 * and safe DOM construction helpers. Never passes untrusted data to innerHTML.
 */

const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g;

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Matches Echoes Notes `NostrProfile.label` sanitization:
 * strips control/zero-width/bidi characters, collapses whitespace, caps at 48 chars.
 */
export function sanitizeDisplayLabel(raw, maxLen = 48) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, '').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

const SAFE_LINK_SCHEMES = new Set(['https:', 'http:', 'mailto:', 'geo:', 'lightning:']);

export function sanitizeHref(raw, { allowEchoesScheme = false } = {}) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (allowEchoesScheme && (trimmed.startsWith('echoes:') || trimmed.startsWith('echoes-title:'))) {
    return trimmed;
  }
  try {
    const u = new URL(trimmed);
    if (SAFE_LINK_SCHEMES.has(u.protocol.toLowerCase())) {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Safe image MIME allowlist — explicitly excludes SVG/HTML/XML active content.
 */
export const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

export const SAFE_AUDIO_MIMES = new Set([
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/webm',
  'audio/wav',
  'audio/aac',
]);

export function isSafeRasterImageMime(mime) {
  if (typeof mime !== 'string') return false;
  return SAFE_RASTER_IMAGE_MIMES.has(mime.split(';')[0].trim().toLowerCase());
}

export function isSafeAudioMime(mime) {
  if (typeof mime !== 'string') return false;
  return SAFE_AUDIO_MIMES.has(mime.split(';')[0].trim().toLowerCase());
}

/**
 * Safe DOM builder — sets text via textContent and attributes safely (never innerHTML).
 */
export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val == null || val === false) continue;
      if (key === 'className' || key === 'class') {
        node.className = String(val);
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv != null) node.style.setProperty(sk.startsWith('--') ? sk : sk.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`), String(sv));
        }
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv != null) node.dataset[dk] = String(dv);
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'open' || key === 'readOnly' || key === 'required') {
        node[key] = Boolean(val);
      } else if (key === 'value' && ('value' in node)) {
        node.value = String(val);
      } else if (val === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}
