/**
 * NIP-07 browser extension adapter (`window.nostr`).
 * Explicitly probes NIP-44 support, verifies every signed event returned by the
 * extension, and detects missing/locked/rejected/account-switched states.
 */

import { isHex64 } from '../echoes_core/ids.js';
import { verifySignedAgainstUnsigned } from '../echoes_nostr/event.js';
import { SIGNER_TYPES, SignerError } from './signer.js';

export function detectNip07Extension(win = typeof window !== 'undefined' ? window : null) {
  const nostr = win?.nostr;
  if (!nostr || typeof nostr !== 'object') {
    return {
      available: false,
      getPublicKey: false,
      signEvent: false,
      nip44Encrypt: false,
      nip44Decrypt: false,
    };
  }
  return {
    available: true,
    getPublicKey: typeof nostr.getPublicKey === 'function',
    signEvent: typeof nostr.signEvent === 'function',
    nip44Encrypt: typeof nostr.nip44?.encrypt === 'function',
    nip44Decrypt: typeof nostr.nip44?.decrypt === 'function',
  };
}

function classifyExtensionError(err) {
  const msg = String(err?.message || err || '');
  if (/reject|denied|cancel|refuse|disallowed/i.test(msg)) {
    return new SignerError('PERMISSION_REJECTED', 'Permission request was rejected in your Nostr extension.');
  }
  if (/lock|unlock|password|pin/i.test(msg)) {
    return new SignerError('EXTENSION_LOCKED', 'Your Nostr browser extension is locked. Please unlock it and retry.');
  }
  return new SignerError('EXTENSION_ERROR', msg || 'NIP-07 extension operation failed.');
}

export class Nip07Signer {
  constructor({ win = typeof window !== 'undefined' ? window : null, timeoutMs = 60_000 } = {}) {
    this.type = SIGNER_TYPES.NIP07;
    this.win = win;
    this.timeoutMs = timeoutMs;
    this.pubkeyHex = null;
    this.capabilities = detectNip07Extension(win);
  }

  async probeCapabilities() {
    this.capabilities = detectNip07Extension(this.win);
    if (!this.capabilities.available) {
      throw new SignerError(
        'EXTENSION_UNAVAILABLE',
        'No NIP-07 browser extension detected (such as Alby, nos2x, or Nostore). Install a NIP-44-capable extension or use a NIP-46 remote signer.',
        { suggestNip46: true }
      );
    }
    if (!this.capabilities.getPublicKey || !this.capabilities.signEvent) {
      throw new SignerError(
        'INCOMPLETE_EXTENSION',
        'The detected browser extension does not expose standard NIP-07 signing methods.',
        { suggestNip46: true }
      );
    }
    return this.capabilities;
  }

  _withTimeout(promise, label) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new SignerError('TIMEOUT', `Extension timed out waiting for ${label}`)),
        this.timeoutMs
      );
      timer.unref?.();
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
  }

  async connect() {
    await this.probeCapabilities();
    if (!this.capabilities.nip44Encrypt || !this.capabilities.nip44Decrypt) {
      throw new SignerError(
        'MISSING_NIP44',
        'Your NIP-07 extension does not support NIP-44 encryption/decryption, which Echoes requires to protect your private data. Switch to a NIP-44-capable extension or connect via NIP-46 remote signer.',
        { suggestNip46: true }
      );
    }
    const pub = await this.getPublicKey();
    this.pubkeyHex = pub;
    return pub;
  }

  async getPublicKey() {
    const nostr = this.win?.nostr;
    if (!nostr || typeof nostr.getPublicKey !== 'function') {
      throw new SignerError('EXTENSION_UNAVAILABLE', 'NIP-07 extension is unavailable.', { suggestNip46: true });
    }
    try {
      const raw = await this._withTimeout(Promise.resolve(nostr.getPublicKey()), 'public key');
      const clean = String(raw || '').trim().toLowerCase();
      if (!isHex64(clean)) {
        throw new SignerError('INVALID_PUBKEY', 'Extension returned an invalid Nostr public key.');
      }
      return clean;
    } catch (err) {
      if (err instanceof SignerError) throw err;
      throw classifyExtensionError(err);
    }
  }

  async signEvent(unsignedEvent) {
    const nostr = this.win?.nostr;
    if (!nostr || typeof nostr.signEvent !== 'function') {
      throw new SignerError('EXTENSION_UNAVAILABLE', 'NIP-07 extension is unavailable.');
    }
    const expectedPubkey = this.pubkeyHex || (await this.getPublicKey());
    const payload = {
      kind: unsignedEvent.kind,
      created_at: unsignedEvent.created_at,
      tags: unsignedEvent.tags,
      content: unsignedEvent.content,
    };
    try {
      const signed = await this._withTimeout(Promise.resolve(nostr.signEvent(payload)), 'event signature');
      const valid = await verifySignedAgainstUnsigned(signed, payload, expectedPubkey);
      if (!valid) {
        throw new SignerError(
          'SIGNER_MISMATCH',
          'Signed event returned by extension did not match the unsigned request or failed signature verification.'
        );
      }
      return signed;
    } catch (err) {
      if (err instanceof SignerError) throw err;
      throw classifyExtensionError(err);
    }
  }

  async nip44Encrypt(recipientPubkeyHex, plaintext) {
    const nostr = this.win?.nostr;
    if (typeof nostr?.nip44?.encrypt !== 'function') {
      throw new SignerError('MISSING_NIP44', 'Extension does not support NIP-44 encryption.', { suggestNip46: true });
    }
    if (!isHex64(recipientPubkeyHex?.toLowerCase())) {
      throw new SignerError('INVALID_PUBKEY', 'Invalid recipient public key.');
    }
    try {
      const ct = await this._withTimeout(
        Promise.resolve(nostr.nip44.encrypt(recipientPubkeyHex.toLowerCase(), plaintext)),
        'NIP-44 encryption'
      );
      if (typeof ct !== 'string' || ct.length < 132) {
        throw new SignerError('INVALID_CIPHERTEXT', 'Extension returned invalid NIP-44 ciphertext.');
      }
      return ct;
    } catch (err) {
      if (err instanceof SignerError) throw err;
      throw classifyExtensionError(err);
    }
  }

  async nip44Decrypt(senderPubkeyHex, ciphertext) {
    const nostr = this.win?.nostr;
    if (typeof nostr?.nip44?.decrypt !== 'function') {
      throw new SignerError('MISSING_NIP44', 'Extension does not support NIP-44 decryption.', { suggestNip46: true });
    }
    if (!isHex64(senderPubkeyHex?.toLowerCase())) {
      throw new SignerError('INVALID_PUBKEY', 'Invalid sender public key.');
    }
    try {
      const pt = await this._withTimeout(
        Promise.resolve(nostr.nip44.decrypt(senderPubkeyHex.toLowerCase(), ciphertext)),
        'NIP-44 decryption'
      );
      if (typeof pt !== 'string') {
        throw new SignerError('DECRYPT_FAILED', 'Extension returned invalid decrypted plaintext.');
      }
      return pt;
    } catch (err) {
      if (err instanceof SignerError) throw err;
      throw classifyExtensionError(err);
    }
  }

  async disconnect() {
    this.pubkeyHex = null;
  }
}
