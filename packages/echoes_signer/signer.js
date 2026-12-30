/**
 * Unified Echoes Web Signer abstraction.
 *
 * SECURITY INVARIANT:
 * Echoes Web supports EXCLUSIVELY:
 *  - NIP-07 browser extension (`window.nostr`) with verified NIP-44 support
 *  - NIP-46 remote signer (`bunker://` and `nostrconnect://`)
 *
 * Raw account private key (`nsec`/hex) login, import, generation, storage,
 * or fallback is strictly forbidden and does not exist in this package.
 */

export const SIGNER_TYPES = Object.freeze({
  NIP07: 'nip07',
  NIP46: 'nip46',
});

export class SignerError extends Error {
  constructor(code, message, { recoverable = true, suggestNip46 = false } = {}) {
    super(message);
    this.name = 'SignerError';
    this.code = code;
    this.recoverable = recoverable;
    this.suggestNip46 = suggestNip46;
  }
}

export class SignerManager {
  constructor() {
    this.activeSigner = null;
    this.pubkeyHex = null;
    this.status = 'disconnected'; // disconnected | connecting | ready | locked | error
    this.lastError = null;
    this.listeners = new Set();
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    const snap = this.getState();
    for (const fn of this.listeners) fn(snap);
  }

  getState() {
    return {
      status: this.status,
      signerType: this.activeSigner?.type || null,
      pubkeyHex: this.pubkeyHex,
      capabilities: this.activeSigner?.capabilities || null,
      lastError: this.lastError,
      isConnected: this.status === 'ready' && Boolean(this.pubkeyHex),
    };
  }

  async connect(signer) {
    if (!signer || (signer.type !== SIGNER_TYPES.NIP07 && signer.type !== SIGNER_TYPES.NIP46)) {
      throw new SignerError(
        'UNSUPPORTED_SIGNER',
        'Only NIP-07 browser extensions and NIP-46 remote signers are permitted.'
      );
    }
    if (this.activeSigner && this.activeSigner !== signer) {
      await this.activeSigner.disconnect?.();
    }
    this.status = 'connecting';
    this.lastError = null;
    this._emit();

    try {
      const caps = await signer.probeCapabilities();
      if (!caps.nip44Encrypt || !caps.nip44Decrypt) {
        throw new SignerError(
          'MISSING_NIP44',
          'This signer does not support mandatory NIP-44 encryption/decryption. Please upgrade your extension or connect via NIP-46 remote signer.',
          { suggestNip46: true }
        );
      }
      const pubkeyHex = await signer.connect();
      this.activeSigner = signer;
      this.pubkeyHex = pubkeyHex.toLowerCase();
      this.status = 'ready';
      this.lastError = null;
      this._emit();
      return this.pubkeyHex;
    } catch (err) {
      this.status = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      this._emit();
      throw err;
    }
  }

  async verifyActiveAccount() {
    if (!this.activeSigner || !this.pubkeyHex) return null;
    const current = (await this.activeSigner.getPublicKey()).toLowerCase();
    if (current !== this.pubkeyHex) {
      const previous = this.pubkeyHex;
      this.pubkeyHex = current;
      this._emit();
      return { changed: true, previous, current };
    }
    return { changed: false, previous: current, current };
  }

  async signEvent(unsignedEvent) {
    if (!this.activeSigner || this.status !== 'ready') {
      throw new SignerError('SIGNER_UNAVAILABLE', 'No active signer connected');
    }
    return this.activeSigner.signEvent(unsignedEvent);
  }

  async nip44Encrypt(recipientPubkeyHex, plaintext) {
    if (!this.activeSigner || this.status !== 'ready') {
      throw new SignerError('SIGNER_UNAVAILABLE', 'No active signer connected');
    }
    return this.activeSigner.nip44Encrypt(recipientPubkeyHex, plaintext);
  }

  async nip44Decrypt(senderPubkeyHex, ciphertext) {
    if (!this.activeSigner || this.status !== 'ready') {
      throw new SignerError('SIGNER_UNAVAILABLE', 'No active signer connected');
    }
    return this.activeSigner.nip44Decrypt(senderPubkeyHex, ciphertext);
  }

  async disconnect() {
    const prev = this.activeSigner;
    this.activeSigner = null;
    this.pubkeyHex = null;
    this.status = 'disconnected';
    this.lastError = null;
    this._emit();
    if (prev?.disconnect) await prev.disconnect();
  }
}
