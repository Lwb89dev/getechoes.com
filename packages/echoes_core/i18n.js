/**
 * Internationalization manager supporting all 27 upstream locales
 * (24 official EU languages + Chinese, Japanese, Russian).
 * Loads compiled JSON bundles generated from upstream ARB files.
 */

export const SUPPORTED_LOCALES = Object.freeze([
  { code: 'bg', label: 'Български' },
  { code: 'cs', label: 'Čeština' },
  { code: 'da', label: 'Dansk' },
  { code: 'de', label: 'Deutsch' },
  { code: 'el', label: 'Ελληνικά' },
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Español' },
  { code: 'et', label: 'Eesti' },
  { code: 'fi', label: 'Suomi' },
  { code: 'fr', label: 'Français' },
  { code: 'ga', label: 'Gaeilge' },
  { code: 'hr', label: 'Hrvatski' },
  { code: 'hu', label: 'Magyar' },
  { code: 'it', label: 'Italiano' },
  { code: 'ja', label: '日本語' },
  { code: 'lt', label: 'Lietuvių' },
  { code: 'lv', label: 'Latviešu' },
  { code: 'mt', label: 'Malti' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'pl', label: 'Polski' },
  { code: 'pt', label: 'Português' },
  { code: 'ro', label: 'Română' },
  { code: 'ru', label: 'Русский' },
  { code: 'sk', label: 'Slovenčina' },
  { code: 'sl', label: 'Slovenščina' },
  { code: 'sv', label: 'Svenska' },
  { code: 'zh', label: '中文' },
]);

const SUPPORTED_SET = new Set(SUPPORTED_LOCALES.map((l) => l.code));

export function resolveLocaleCode(preferred) {
  const candidates = [];
  if (preferred && preferred !== 'system') candidates.push(preferred);
  if (typeof navigator !== 'undefined') {
    if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
    if (navigator.language) candidates.push(navigator.language);
  }
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const base = raw.toLowerCase().split(/[-_]/)[0];
    if (SUPPORTED_SET.has(base)) return base;
  }
  return 'en';
}

export class I18n {
  constructor(baseUrl = './locales') {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.locale = 'en';
    this.fallbackStrings = {};
    this.strings = {};
    this.listeners = new Set();
  }

  async init(preferredLocale = null) {
    this.fallbackStrings = await this._fetchLocale('en');
    const target = resolveLocaleCode(preferredLocale);
    await this.setLocale(target);
  }

  async setLocale(code) {
    const resolved = resolveLocaleCode(code);
    this.locale = resolved;
    this.strings = resolved === 'en' ? this.fallbackStrings : await this._fetchLocale(resolved);
    if (typeof document !== 'undefined') {
      document.documentElement.lang = resolved;
    }
    for (const fn of this.listeners) fn(resolved);
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async _fetchLocale(code) {
    try {
      if (typeof fetch !== 'function') return {};
      const res = await fetch(`${this.baseUrl}/${code}.json`);
      if (!res.ok) return {};
      return await res.json();
    } catch {
      return {};
    }
  }

  t(key, params = null, fallback = null) {
    let template = this.strings[key] ?? this.fallbackStrings[key] ?? fallback ?? key;
    if (params && typeof template === 'string') {
      for (const [k, v] of Object.entries(params)) {
        template = template.replaceAll(`{${k}}`, String(v));
      }
    }
    return template;
  }

  formatDate(date, options = { dateStyle: 'medium' }, timeZone = undefined) {
    const d = date instanceof Date ? date : new Date(date);
    try {
      return new Intl.DateTimeFormat(this.locale, { ...options, ...(timeZone ? { timeZone } : {}) }).format(d);
    } catch {
      return new Intl.DateTimeFormat('en', options).format(d);
    }
  }

  formatTime(date, timeZone = undefined) {
    return this.formatDate(date, { hour: '2-digit', minute: '2-digit' }, timeZone);
  }

  formatDateTime(date, timeZone = undefined) {
    return this.formatDate(date, { dateStyle: 'medium', timeStyle: 'short' }, timeZone);
  }
}
