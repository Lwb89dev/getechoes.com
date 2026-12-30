/**
 * Synthetic test signers (Mock NIP-07 window.nostr + real NIP-46 mock bunker over WebSocket).
 * STRICTLY TEST-ONLY — never imported by production web applications.
 */

import { hexToBytes, isHex64 } from '../echoes_core/ids.js';
import {
  generateEphemeralKeyPair,
  schnorrSign,
  nip44Encrypt,
  nip44Decrypt,
} from '../echoes_crypto/index.js';
import { computeEventId, getTagValue, isAuthenticNostrEvent } from '../echoes_nostr/event.js';
import { RelayPool } from '../echoes_nostr/relay_pool.js';
import { NIP46_RPC_KIND } from '../echoes_signer/nip46.js';

export function createTestIdentity() {
  return generateEphemeralKeyPair();
}

export async function signWithIdentity(identity, unsigned) {
  const full = {
    pubkey: identity.publicKeyHex,
    created_at: unsigned.created_at ?? Math.floor(Date.now() / 1000),
    kind: unsigned.kind,
    tags: unsigned.tags || [],
    content: unsigned.content ?? '',
  };
  const id = await computeEventId(full);
  const sig = await schnorrSign(hexToBytes(id), identity.privateKeyHex);
  return { ...full, id, sig };
}

/**
 * Creates a fake `window` object exposing `window.nostr` (NIP-07) backed by a synthetic test key.
 */
export function createMockNip07Window(
  identity,
  {
    supportNip44 = true,
    rejectSigning = false,
    locked = false,
    tamperSignedContent = false,
  } = {}
) {
  const nostr = {
    async getPublicKey() {
      if (locked) throw new Error('Extension is locked');
      return identity.publicKeyHex;
    },
    async signEvent(unsigned) {
      if (locked) throw new Error('Extension is locked');
      if (rejectSigning) throw new Error('User rejected permission');
      const toSign = tamperSignedContent
        ? { ...unsigned, content: `${unsigned.content}_TAMPERED` }
        : unsigned;
      return signWithIdentity(identity, toSign);
    },
  };
  if (supportNip44) {
    nostr.nip44 = {
      async encrypt(pub, plaintext) {
        if (locked) throw new Error('Extension is locked');
        return nip44Encrypt(plaintext, identity.privateKeyHex, pub);
      },
      async decrypt(pub, ciphertext) {
        if (locked) throw new Error('Extension is locked');
        return nip44Decrypt(ciphertext, identity.privateKeyHex, pub);
      },
    };
  }
  return { nostr };
}

/**
 * Runs a real NIP-46 remote bunker responder over a local FakeNostrRelay.
 * Supports bunker:// connection, nostrconnect:// handshake, get_public_key,
 * sign_event, nip44_encrypt, nip44_decrypt, and optional rejection/tampering faults.
 */
export class MockNip46Bunker {
  constructor(userIdentity, relayUrl, { secret = 'test-secret', rejectSign = false, tamperSign = false } = {}) {
    this.userIdentity = userIdentity;
    this.signerIdentity = generateEphemeralKeyPair();
    this.relayUrl = relayUrl;
    this.secret = secret;
    this.rejectSign = rejectSign;
    this.tamperSign = tamperSign;
    this.pool = new RelayPool();
    this.unsub = null;
  }

  get bunkerUri() {
    return `bunker://${this.signerIdentity.publicKeyHex}?relay=${encodeURIComponent(this.relayUrl)}&secret=${encodeURIComponent(this.secret)}`;
  }

  start() {
    this.unsub = this.pool.subscribeLive(
      [this.relayUrl],
      [{ kinds: [NIP46_RPC_KIND], '#p': [this.signerIdentity.publicKeyHex] }],
      { onEvent: (ev) => this._handleRequest(ev) }
    );
  }

  async approveNostrConnect(uri) {
    const parsed = new URL(uri);
    const clientPub = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase();
    const secret = parsed.searchParams.get('secret');
    if (!isHex64(clientPub) || !secret) throw new Error('Invalid nostrconnect URI');
    const resp = JSON.stringify({ id: 'handshake', result: secret });
    const content = await nip44Encrypt(resp, this.signerIdentity.privateKeyHex, clientPub);
    const ev = await signWithIdentity(this.signerIdentity, {
      kind: NIP46_RPC_KIND,
      tags: [['p', clientPub]],
      content,
    });
    await this.pool.publishEvent([this.relayUrl], ev, { mode: 'any' });
  }

  async _handleRequest(ev) {
    if (!(await isAuthenticNostrEvent(ev, { expectedKind: NIP46_RPC_KIND }))) return;
    if (getTagValue(ev, 'p') !== this.signerIdentity.publicKeyHex) return;

    let req;
    try {
      const pt = await nip44Decrypt(ev.content, this.signerIdentity.privateKeyHex, ev.pubkey);
      req = JSON.parse(pt);
    } catch {
      return;
    }

    let result = null;
    let error = null;
    try {
      if (req.method === 'connect') {
        const providedSecret = req.params?.[1] || '';
        if (this.secret && providedSecret !== this.secret) {
          error = 'Invalid bunker secret';
        } else {
          result = 'ack';
        }
      } else if (req.method === 'get_public_key') {
        result = this.userIdentity.publicKeyHex;
      } else if (req.method === 'sign_event') {
        if (this.rejectSign) {
          error = 'User rejected signing request';
        } else {
          const unsigned = JSON.parse(req.params[0]);
          if (this.tamperSign) unsigned.content = `${unsigned.content}_TAMPERED`;
          const signed = await signWithIdentity(this.userIdentity, unsigned);
          result = JSON.stringify(signed);
        }
      } else if (req.method === 'nip44_encrypt') {
        result = await nip44Encrypt(req.params[1], this.userIdentity.privateKeyHex, req.params[0]);
      } else if (req.method === 'nip44_decrypt') {
        result = await nip44Decrypt(req.params[1], this.userIdentity.privateKeyHex, req.params[0]);
      } else {
        error = `Unknown method: ${req.method}`;
      }
    } catch (err) {
      error = err?.message || 'Bunker error';
    }

    const respJson = JSON.stringify(error ? { id: req.id, error } : { id: req.id, result });
    const ct = await nip44Encrypt(respJson, this.signerIdentity.privateKeyHex, ev.pubkey);
    const respEv = await signWithIdentity(this.signerIdentity, {
      kind: NIP46_RPC_KIND,
      tags: [['p', ev.pubkey]],
      content: ct,
    });
    await this.pool.publishEvent([this.relayUrl], respEv, { mode: 'any' });
  }

  stop() {
    if (this.unsub) this.unsub();
    this.pool.closeAll();
  }
}
