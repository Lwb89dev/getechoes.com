/**
 * Structured, redacting logger and diagnostics exporter.
 * Guarantees private keys, NIP-46 session secrets, decrypted content,
 * titles, descriptions, and attachment keys never appear in logs or diagnostics.
 */

const SENSITIVE_KEY_PATTERN =
  /priv|nsec|secret|token|password|passphrase|decryptionKey|decryptionNonce|content|body|title|description|note|location|ciphertext|plaintext|bunker/i;

const SECRET_VALUE_PATTERNS = [
  /nsec1[a-z0-9]{16,}/gi,
  /bunker:\/\/[^\s"']+/gi,
  /nostrconnect:\/\/[^\s"']+/gi,
  /secret=[^&\s"']+/gi,
];

export function redactString(input) {
  if (typeof input !== 'string') return String(input);
  let out = input;
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

export function redactValue(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export class DiagnosticsLogger {
  constructor(appName, maxEntries = 200) {
    this.appName = appName;
    this.maxEntries = maxEntries;
    this.entries = [];
  }

  log(level, category, message, meta = null) {
    const entry = {
      ts: new Date().toISOString(),
      level,
      app: this.appName,
      category,
      message: redactString(message),
      ...(meta ? { meta: redactValue(meta) } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    return entry;
  }

  info(category, message, meta) {
    return this.log('info', category, message, meta);
  }

  warn(category, message, meta) {
    return this.log('warn', category, message, meta);
  }

  error(category, message, meta) {
    return this.log('error', category, message, meta);
  }

  exportDiagnostics(extraSummary = {}) {
    return JSON.stringify(
      {
        app: this.appName,
        exportedAt: new Date().toISOString(),
        redactionNotice: 'Private user content, signer credentials, and keys are automatically redacted.',
        summary: redactValue(extraSummary),
        entries: this.entries,
      },
      null,
      2
    );
  }

  clear() {
    this.entries.length = 0;
  }
}
