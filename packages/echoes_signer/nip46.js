/**
 * NIP-46 Remote Signer client (`bunker://` and `nostrconnect://`).
 *
 * Security & protocol guarantees (aligned with upstream Astraea/Echoes Nip46Client):
 * - Ephemeral per-origin client session keypair (connection credential only, NOT user account key).
 * - Requests minimal per-app permissions (never unrestricted signing by default).
 * - Encrypted RPC over kind: 24133 using NIP-44 v2.
 * - Strict verification of response author (pinned remoteSignerPubHex), p-tag, BIP-340 sig,
 *   request ID correlation, replay prevention (seen response IDs), and bounded payload (256 KiB).
 * - Strict verification of signed events returned by `sign_event` against the original request.
 * - `auth_url` strictly validated as `https://`.
 * - Single-use connection `secret` stripped immediately after handshake.
 */

import { bytesToHex, hexToBytes, isHex64, randomBytes } from '../echoes_core/ids.js';
import { normalizeSecureRelayUrl, requireHttpsUrl } from '../echoes_core/relay_url.js';
import {
  generateEphemeralKeyPair,
  getPublicKeyHex,
  schnorrSign,
  nip44Encrypt,
  nip44Decrypt,
} from '../echoes_crypto/index.js';
import {
  computeEventId,
  getTagValue,
  isAuthenticNostrEvent,
  verifySignedAgainstUnsigned,
} from '../echoes_nostr/event.js';
import { RelayPool } from '../echoes_nostr/relay_pool.js';
import { SIGNER_TYPES, SignerError } from './signer.js';

export const NIP46_RPC_KIND = 24133;
export const NIP46_MAX_RELAYS = 4;
export const NIP46_MAX_RESPONSE_CHARS = 256 * 1024;
export const NIP46_MAX_PENDING = 32;
export const NIP46_DEFAULT_TIMEOUT_MS = 90_000;
export const NIP46_SUB_SKEW_SEC = 120;

export const APP_MINIMAL_PERMS = Object.freeze({
  calendar: 'get_public_key,nip44_encrypt,nip44_decrypt,sign_event:30078,sign_event:5,sign_event:32123,sign_event:32678',
  tasks: 'get_public_key,nip44_encrypt,nip44_decrypt,sign_event:30789,sign_event:30078,sign_event:5',
  notes: 'get_public_key,nip44_encrypt,nip44_decrypt,sign_event:30078,sign_event:5,sign_event:24242,sign_event:27235',
  portal: 'get_public_key,nip44_decrypt',
});

export function parseBunkerUri(rawUri) {
  if (typeof rawUri !== 'string') throw new SignerError('INVALID_BUNKER_URI', 'Bunker URI must be a string.');
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('bunker://')) {
    throw new SignerError('INVALID_BUNKER_URI', 'URI must start with bunker://');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SignerError('INVALID_BUNKER_URI', 'Malformed bunker:// URI.');
  }
  const remoteSignerPubHex = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase();
  if (!isHex64(remoteSignerPubHex)) {
    throw new SignerError('INVALID_BUNKER_URI', 'Bunker URI must specify a valid 64-char hex signer pubkey.');
  }
  const rawRelays = parsed.searchParams.getAll('relay');
  const relays = [...new Set(rawRelays.map(normalizeSecureRelayUrl).filter(Boolean))].slice(0, NIP46_MAX_RELAYS);
  if (relays.length === 0) {
    throw new SignerError('INVALID_BUNKER_URI', 'Bunker URI must contain at least one valid relay URL.');
  }
  const secret = parsed.searchParams.get('secret') || null;
  return { remoteSignerPubHex, relays, secret };
}

export function buildNostrConnectUri({
  clientPubHex,
  relays,
  secret,
  appName = 'Echoes Web',
  appUrl = null,
  perms = APP_MINIMAL_PERMS.portal,
}) {
  const validRelays = [...new Set(relays.map(normalizeSecureRelayUrl).filter(Boolean))].slice(0, NIP46_MAX_RELAYS);
  if (!isHex64(clientPubHex) || validRelays.length === 0 || !secret) {
    throw new SignerError('INVALID_NOSTRCONNECT', 'Missing required nostrconnect parameters.');
  }
  const params = new URLSearchParams();
  for (const r of validRelays) params.append('relay', r);
  params.set('secret', secret);
  if (perms) params.set('perms', perms);
  if (appName) params.set('name', appName);
  if (appUrl && requireHttpsUrl(appUrl)) params.set('url', appUrl);
  return `nostrconnect://${clientPubHex}?${params.toString()}`;
}

export class Nip46Signer {
  constructor({
    session = null,
    pool = null,
    WebSocketImpl = globalThis.WebSocket,
    perms = APP_MINIMAL_PERMS.portal,
    timeoutMs = NIP46_DEFAULT_TIMEOUT_MS,
    onAuthUrl = null,
    onSessionUpdate = null,
  } = {}) {
    this.type = SIGNER_TYPES.NIP46;
    this.ownsPool = !pool;
    this.pool = pool || new RelayPool({ WebSocketImpl, maxRelays: NIP46_MAX_RELAYS });
    this.perms = perms;
    this.timeoutMs = timeoutMs;
    this.onAuthUrl = onAuthUrl;
    this.onSessionUpdate = onSessionUpdate;
    this.session = session ? { ...session } : null;
    this.capabilities = {
      available: true,
      getPublicKey: true,
      signEvent: true,
      nip44Encrypt: true,
      nip44Decrypt: true,
    };
    this.pending = new Map(); // reqId -> { resolve, reject, timer }
    this.seenEventIds = new Set();
    this.unsubscribe = null;
  }

  static fromBunkerUri(bunkerUri, opts = {}) {
    const { remoteSignerPubHex, relays, secret } = parseBunkerUri(bunkerUri);
    const kp = generateEphemeralKeyPair();
    return new Nip46Signer({
      ...opts,
      session: {
        version: 1,
        clientPrivateKeyHex: kp.privateKeyHex,
        clientPublicKeyHex: kp.publicKeyHex,
        remoteSignerPubHex,
        relays,
        secret,
        userPubHex: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      },
    });
  }

  /**
   * Starts a client-initiated `nostrconnect://` flow (for QR scanning / deep link).
   * Returns `{ uri, secret, waitForConnection() }`.
   */
  static createNostrConnect({ relays, appName, appUrl, perms, pool, WebSocketImpl, timeoutMs = 120_000, onAuthUrl, onSessionUpdate }) {
    const validRelays = [...new Set(relays.map(normalizeSecureRelayUrl).filter(Boolean))].slice(0, NIP46_MAX_RELAYS);
    if (validRelays.length === 0) {
      throw new SignerError('INVALID_RELAYS', 'At least one valid relay is required for nostrconnect://');
    }
    const kp = generateEphemeralKeyPair();
    const secret = bytesToHex(randomBytes(16));
    const uri = buildNostrConnectUri({
      clientPubHex: kp.publicKeyHex,
      relays: validRelays,
      secret,
      appName,
      appUrl,
      perms,
    });
    const signer = new Nip46Signer({
      pool,
      WebSocketImpl,
      perms,
      timeoutMs,
      onAuthUrl,
      onSessionUpdate,
      session: {
        version: 1,
        clientPrivateKeyHex: kp.privateKeyHex,
        clientPublicKeyHex: kp.publicKeyHex,
        remoteSignerPubHex: null,
        relays: validRelays,
        secret,
        userPubHex: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      },
    });
    return {
      signer,
      uri,
      secret,
      waitForHandshake: () => signer.awaitNostrConnectHandshake(timeoutMs),
    };
  }

  exportSession() {
    if (!this.session) return null;
    // Strip single-use secret on export
    return {
      version: 1,
      clientPrivateKeyHex: this.session.clientPrivateKeyHex,
      clientPublicKeyHex: this.session.clientPublicKeyHex || getPublicKeyHex(this.session.clientPrivateKeyHex),
      remoteSignerPubHex: this.session.remoteSignerPubHex,
      relays: [...this.session.relays],
      userPubHex: this.session.userPubHex,
      createdAt: this.session.createdAt || Date.now(),
      expiresAt: this.session.expiresAt || Date.now() + 30 * 24 * 60 * 60 * 1000,
    };
  }

  async probeCapabilities() {
    return this.capabilities;
  }

  _startSubscription() {
    if (this.unsubscribe) return;
    const clientPub = this.session.clientPublicKeyHex || getPublicKeyHex(this.session.clientPrivateKeyHex);
    this.session.clientPublicKeyHex = clientPub;
    const since = Math.floor(Date.now() / 1000) - NIP46_SUB_SKEW_SEC;
    this.unsubscribe = this.pool.subscribeLive(
      this.session.relays,
      [{ kinds: [NIP46_RPC_KIND], '#p': [clientPub], since }],
      { onEvent: (ev) => this._handleIncomingEvent(ev) }
    );
  }

  async awaitNostrConnectHandshake(timeoutMs = 120_000) {
    if (!this.session || !this.session.secret) {
      throw new SignerError('INVALID_STATE', 'No pending nostrconnect handshake');
    }
    this._startSubscription();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._handshakeWaiter = null;
        reject(new SignerError('TIMEOUT', 'Timed out waiting for remote signer to scan QR / connect.'));
      }, timeoutMs);
      this._handshakeWaiter = {
        secret: this.session.secret,
        resolve: async (remoteSignerPubHex) => {
          clearTimeout(timer);
          this._handshakeWaiter = null;
          this.session.remoteSignerPubHex = remoteSignerPubHex;
          this.session.secret = null;
          try {
            const userPub = await this.getPublicKey();
            this.session.userPubHex = userPub;
            if (this.onSessionUpdate) this.onSessionUpdate(this.exportSession());
            resolve(userPub);
          } catch (err) {
            reject(err);
          }
        },
        reject: (err) => {
          clearTimeout(timer);
          this._handshakeWaiter = null;
          reject(err);
        },
      };
    });
  }

  async _handleIncomingEvent(ev) {
    if (!this.session || !ev || typeof ev.id !== 'string') return;
    if (this.seenEventIds.has(ev.id)) return;

    const clientPub = this.session.clientPublicKeyHex;
    if (getTagValue(ev, 'p') !== clientPub) return;

    // When remoteSignerPubHex is already pinned, reject events from any other pubkey
    const expectedAuthor = this.session.remoteSignerPubHex || null;
    const authentic = await isAuthenticNostrEvent(ev, {
      expectedPubkey: expectedAuthor,
      expectedKind: NIP46_RPC_KIND,
      maxContentChars: NIP46_MAX_RESPONSE_CHARS,
    });
    // Remember ids only once authentic: a forged copy must not suppress the real response
    if (!authentic || this.seenEventIds.has(ev.id)) return;
    if (this.seenEventIds.size > 2000) this.seenEventIds.clear();
    this.seenEventIds.add(ev.id);

    let plaintext;
    try {
      plaintext = await nip44Decrypt(ev.content, this.session.clientPrivateKeyHex, ev.pubkey);
    } catch {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(plaintext);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // Handle nostrconnect handshake response (signer echoes our secret or "ack")
    if (this._handshakeWaiter && !this.session.remoteSignerPubHex) {
      if (msg.result === this._handshakeWaiter.secret) {
        this._handshakeWaiter.resolve(ev.pubkey);
      }
      return;
    }

    const reqId = typeof msg.id === 'string' ? msg.id : null;
    if (!reqId) return;
    const waiter = this.pending.get(reqId);
    if (!waiter) return;

    // Handle out-of-band auth_url challenge (strictly https://)
    if (msg.result === 'auth_url' && typeof msg.error === 'string') {
      const safeUrl = requireHttpsUrl(msg.error);
      if (safeUrl && this.onAuthUrl) {
        this.onAuthUrl(safeUrl);
      }
      return; // Keep waiting for the actual RPC response with the same reqId
    }

    clearTimeout(waiter.timer);
    this.pending.delete(reqId);
    if (msg.error) {
      const errText = String(msg.error);
      const isRejected = /reject|denied|cancel|unauthoriz/i.test(errText);
      waiter.reject(
        new SignerError(isRejected ? 'PERMISSION_REJECTED' : 'REMOTE_SIGNER_ERROR', errText)
      );
    } else {
      waiter.resolve(msg.result);
    }
  }

  async _rpc(method, params = []) {
    if (!this.session || !isHex64(this.session.remoteSignerPubHex)) {
      throw new SignerError('SIGNER_UNAVAILABLE', 'NIP-46 session is not established.');
    }
    if (this.session.expiresAt && Date.now() > this.session.expiresAt) {
      throw new SignerError('SESSION_EXPIRED', 'NIP-46 session expired. Please reconnect your remote signer.');
    }
    if (this.pending.size >= NIP46_MAX_PENDING) {
      throw new SignerError('QUEUE_FULL', 'Too many concurrent NIP-46 requests.');
    }

    this._startSubscription();
    const reqId = bytesToHex(randomBytes(16));
    const rpcPayload = JSON.stringify({ id: reqId, method, params });
    const encrypted = await nip44Encrypt(
      rpcPayload,
      this.session.clientPrivateKeyHex,
      this.session.remoteSignerPubHex
    );

    const unsigned = {
      pubkey: this.session.clientPublicKeyHex,
      created_at: Math.floor(Date.now() / 1000),
      kind: NIP46_RPC_KIND,
      tags: [['p', this.session.remoteSignerPubHex]],
      content: encrypted,
    };
    const id = await computeEventId(unsigned);
    const sig = await schnorrSign(hexToBytes(id), this.session.clientPrivateKeyHex);
    const signedRpcEvent = { ...unsigned, id, sig };

    const responsePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new SignerError('TIMEOUT', `Remote signer timed out on ${method}`));
      }, this.timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
    });

    const pubRes = await this.pool.publishEvent(this.session.relays, signedRpcEvent, { mode: 'any' });
    if (!pubRes.ok) {
      const waiter = this.pending.get(reqId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(reqId);
      }
      throw new SignerError('RELAY_UNREACHABLE', 'Could not reach any NIP-46 bunker relay.');
    }

    return responsePromise;
  }

  async connect() {
    if (!this.session) throw new SignerError('INVALID_STATE', 'Missing NIP-46 session.');
    this._startSubscription();

    // If this is a brand-new bunker:// session (not yet connected), run NIP-46 connect handshake
    if (!this.session.userPubHex) {
      const connectParams = [
        this.session.remoteSignerPubHex,
        this.session.secret || '',
        this.perms || '',
      ];
      await this._rpc('connect', connectParams);
      // Strip single-use secret immediately after successful connect
      this.session.secret = null;
    }

    const userPub = await this.getPublicKey();
    this.session.userPubHex = userPub;
    if (this.onSessionUpdate) this.onSessionUpdate(this.exportSession());
    return userPub;
  }

  async getPublicKey() {
    const res = await this._rpc('get_public_key', []);
    const clean = String(res || '').trim().toLowerCase();
    if (!isHex64(clean)) {
      throw new SignerError('INVALID_PUBKEY', 'Remote signer returned an invalid public key.');
    }
    return clean;
  }

  async signEvent(unsignedEvent) {
    const payload = {
      kind: unsignedEvent.kind,
      created_at: unsignedEvent.created_at,
      tags: unsignedEvent.tags,
      content: unsignedEvent.content,
    };
    const res = await this._rpc('sign_event', [JSON.stringify(payload)]);
    let signed;
    try {
      signed = typeof res === 'string' ? JSON.parse(res) : res;
    } catch {
      throw new SignerError('INVALID_RESPONSE', 'Remote signer returned non-JSON signed event.');
    }
    const expectedPubkey = this.session.userPubHex || (await this.getPublicKey());
    const valid = await verifySignedAgainstUnsigned(signed, payload, expectedPubkey);
    if (!valid) {
      throw new SignerError(
        'SIGNER_MISMATCH',
        'Remote signer returned a tampered or invalidly signed event.'
      );
    }
    return signed;
  }

  async nip44Encrypt(recipientPubkeyHex, plaintext) {
    if (!isHex64(recipientPubkeyHex?.toLowerCase())) {
      throw new SignerError('INVALID_PUBKEY', 'Invalid recipient public key.');
    }
    const res = await this._rpc('nip44_encrypt', [recipientPubkeyHex.toLowerCase(), plaintext]);
    if (typeof res !== 'string' || res.length < 132) {
      throw new SignerError('INVALID_CIPHERTEXT', 'Remote signer returned invalid NIP-44 ciphertext.');
    }
    return res;
  }

  async nip44Decrypt(senderPubkeyHex, ciphertext) {
    if (!isHex64(senderPubkeyHex?.toLowerCase())) {
      throw new SignerError('INVALID_PUBKEY', 'Invalid sender public key.');
    }
    const res = await this._rpc('nip44_decrypt', [senderPubkeyHex.toLowerCase(), ciphertext]);
    if (typeof res !== 'string') {
      throw new SignerError('DECRYPT_FAILED', 'Remote signer failed to decrypt NIP-44 payload.');
    }
    return res;
  }

  async disconnect() {
    for (const [, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new SignerError('DISCONNECTED', 'NIP-46 signer disconnected.'));
    }
    this.pending.clear();
    if (this._handshakeWaiter) {
      this._handshakeWaiter.reject(new SignerError('DISCONNECTED', 'Handshake cancelled.'));
      this._handshakeWaiter = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    if (this.ownsPool) {
      this.pool.closeAll();
    }
  }
}
