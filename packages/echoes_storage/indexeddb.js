/**
 * Account-isolated IndexedDB storage engine for Echoes Web.
 *
 * Guarantees:
 * - Strictly origin-scoped and account-scoped (`echoes_<app>_<pubkeyPrefix>` or `local`).
 * - Versioned schemas (`DB_VERSION = 1`) with safe upgrade handlers.
 * - Stores: `records` (encrypted or plaintext envelopes), `sync_queue`, `kv`, `blobs`, `meta`.
 * - Optional at-rest password encryption using upstream-compatible PBKDF2-HMAC-SHA256 (210k)
 *   + AES-256-GCM (`verifier: 'echoes-note-encryption-verifier'`). It covers records and blobs;
 *   settings and sync metadata in `kv` and `sync_queue` stay readable, so never put content there.
 * - Switching encryption on or off is one transaction, and every write checks the state it was
 *   prepared for, so a crash or a second tab cannot lose records or store them unencrypted.
 * - Never writes secrets or NIP-46 session keys to `localStorage`.
 * - Origin-scoped `session_db` (`echoes_<app>_session`) holds NIP-46 session credentials in IndexedDB.
 * - `BroadcastChannel` coordinates multi-tab mutations, lock, and sign-out events.
 * - Automatic in-memory adapter fallback for headless Node.js unit/integration tests.
 */

import { isHex64, randomBytes } from '../echoes_core/ids.js';
import {
  GCM_NONCE_BYTES,
  SALT_BYTES,
  NOTE_ENCRYPTION_VERIFIER,
  derivePasswordKey,
  aesGcmEncryptBox,
  aesGcmDecryptBox,
  base64Encode,
  base64Decode,
} from '../echoes_crypto/index.js';

export const DB_VERSION = 1;
export const STORES = Object.freeze({
  RECORDS: 'records',
  SYNC_QUEUE: 'sync_queue',
  KV: 'kv',
  BLOBS: 'blobs',
  META: 'meta',
});

export function accountScopeForPubkey(pubkeyHex) {
  if (isHex64(pubkeyHex?.toLowerCase())) {
    return `acct_${pubkeyHex.toLowerCase().slice(0, 16)}`;
  }
  return 'local';
}

export function dbNameForAccount(appId, pubkeyHex = null) {
  return `echoes_${appId}_${accountScopeForPubkey(pubkeyHex)}`;
}

/** Identifies the encryption state a write was prepared for: the salt, or null when off. */
function encryptionIdOf(meta) {
  return meta?.enabled ? meta.salt : null;
}

// ---------- In-memory backend (used in Node tests when IndexedDB is unavailable) ----------

const memoryDatabases = new Map();

class MemoryDbAdapter {
  constructor(name) {
    this.name = name;
    if (!memoryDatabases.has(name)) {
      const stores = new Map();
      for (const s of Object.values(STORES)) stores.set(s, new Map());
      memoryDatabases.set(name, stores);
    }
    this.stores = memoryDatabases.get(name);
  }

  async get(store, key) {
    return this.stores.get(store)?.get(key) ?? null;
  }

  async put(store, key, value) {
    this.stores.get(store).set(key, structuredClone(value));
  }

  async delete(store, key) {
    this.stores.get(store).delete(key);
  }

  async getAll(store) {
    return [...this.stores.get(store).entries()].map(([key, value]) => ({
      key,
      value: structuredClone(value),
    }));
  }

  async getAllKeys(store) {
    return [...this.stores.get(store).keys()];
  }

  async putGuarded(puts, expectedEncryptionId) {
    if (encryptionIdOf(this.stores.get(STORES.META).get('encryption')) !== expectedEncryptionId) return false;
    const copies = puts.map(([store, key, value]) => [store, key, structuredClone(value)]);
    for (const [store, key, value] of copies) this.stores.get(store).set(key, value);
    return true;
  }

  async clear(store) {
    this.stores.get(store).clear();
  }

  async close() {}

  static async deleteDatabase(name) {
    memoryDatabases.delete(name);
  }
}

// ---------- Real browser IndexedDB backend ----------

class IndexedDbAdapter {
  constructor(db) {
    this.db = db;
  }

  static async open(name) {
    return new Promise((resolve, reject) => {
      const req = globalThis.indexedDB.open(name, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const storeName of Object.values(STORES)) {
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName);
          }
        }
      };
      req.onsuccess = () => {
        // Let another tab delete the database instead of blocking it
        req.result.onversionchange = () => req.result.close();
        resolve(new IndexedDbAdapter(req.result));
      };
      req.onerror = () => reject(req.error || new Error(`Failed to open IndexedDB ${name}`));
    });
  }

  _tx(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, mode);
      const os = tx.objectStore(store);
      let result;
      try {
        result = fn(os);
      } catch (err) {
        reject(err);
        return;
      }
      if (result && typeof result === 'object' && 'onsuccess' in result) {
        result.onsuccess = () => resolve(result.result);
        result.onerror = () => reject(result.error);
      } else {
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      }
    });
  }

  async get(store, key) {
    const val = await this._tx(store, 'readonly', (os) => os.get(key));
    return val === undefined ? null : val;
  }

  async put(store, key, value) {
    await this._tx(store, 'readwrite', (os) => { os.put(value, key); });
  }

  async delete(store, key) {
    await this._tx(store, 'readwrite', (os) => { os.delete(key); });
  }

  async getAll(store) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, 'readonly');
      const os = tx.objectStore(store);
      const items = [];
      const cursorReq = os.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          items.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
        } else {
          resolve(items);
        }
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  }

  async getAllKeys(store) {
    return this._tx(store, 'readonly', (os) => os.getAllKeys());
  }

  /**
   * Applies all `[store, key, value]` puts in one transaction, or none and returns false if
   * the encryption state is no longer `expectedEncryptionId`.
   */
  async putGuarded(puts, expectedEncryptionId) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction([...new Set([STORES.META, ...puts.map(([store]) => store)])], 'readwrite');
      let stale = false;
      const metaReq = tx.objectStore(STORES.META).get('encryption');
      metaReq.onsuccess = () => {
        if (encryptionIdOf(metaReq.result) !== expectedEncryptionId) {
          stale = true;
          return;
        }
        try {
          for (const [store, key, value] of puts) tx.objectStore(store).put(value, key);
        } catch (err) {
          tx.abort();
          reject(err);
        }
      };
      tx.oncomplete = () => resolve(!stale);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  }

  async clear(store) {
    await this._tx(store, 'readwrite', (os) => { os.clear(); });
  }

  async close() {
    this.db.close();
  }

  static async deleteDatabase(name) {
    return new Promise((resolve, reject) => {
      const req = globalThis.indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      // Tabs of this version close their connection on request; one still running an older
      // version does not, and the browser then deletes the data once that tab is closed
      req.onblocked = () =>
        setTimeout(() => reject(new Error('Close the other tabs of this app to finish deleting its data')), 3000);
    });
  }
}

async function openBackend(name, forceMemory = false) {
  if (!forceMemory && typeof globalThis.indexedDB !== 'undefined') {
    return IndexedDbAdapter.open(name);
  }
  return new MemoryDbAdapter(name);
}

/**
 * Account-isolated database with optional PBKDF2+AES-GCM encryption and multi-tab sync.
 */
export class AccountStorage {
  constructor(appId, pubkeyHex = null, { forceMemory = false } = {}) {
    this.appId = appId;
    this.pubkeyHex = pubkeyHex ? pubkeyHex.toLowerCase() : null;
    this.dbName = dbNameForAccount(appId, this.pubkeyHex);
    this.forceMemory = forceMemory;
    this.backend = null;
    this.cryptoKey = null; // RAM-only CryptoKey when encryption enabled & unlocked
    this.encryptionEnabled = false;
    this.encryptionId = null;
    this.channel = null;
    this.tabListeners = new Set();
  }

  async open() {
    this.backend = await openBackend(this.dbName, this.forceMemory);
    await this._refreshEncryptionState();
    if (typeof globalThis.BroadcastChannel === 'function' && !this.forceMemory) {
      this.channel = new BroadcastChannel(`echoes_tab_${this.dbName}`);
      this.channel.onmessage = async (ev) => {
        if (ev?.data?.type === 'locked') {
          this.cryptoKey = null;
        } else if (ev?.data?.type === 'encryption_changed') {
          await this._refreshEncryptionState().catch(() => {});
        }
        for (const fn of this.tabListeners) fn(ev.data);
      };
    }
    return this;
  }

  onTabEvent(fn) {
    this.tabListeners.add(fn);
    return () => this.tabListeners.delete(fn);
  }

  broadcast(type, detail = null) {
    try {
      this.channel?.postMessage({ type, detail, ts: Date.now() });
    } catch { /* ignore */ }
  }

  /** Adopts the stored encryption state; the key is dropped if another tab changed it. */
  async _refreshEncryptionState() {
    const id = encryptionIdOf(await this.backend.get(STORES.META, 'encryption'));
    if (id !== this.encryptionId) {
      this.encryptionId = id;
      this.cryptoKey = null;
    }
    this.encryptionEnabled = id !== null;
  }

  isLocked() {
    return this.encryptionEnabled && !this.cryptoKey;
  }

  // ---------- Optional Password At-Rest Encryption ----------

  async enableEncryption(password) {
    if (typeof password !== 'string' || password.length < 8) {
      throw new Error('Passphrase must be at least 8 characters');
    }
    await this._refreshEncryptionState();
    if (this.encryptionEnabled) throw new Error('Local encryption is already enabled');
    const salt = randomBytes(SALT_BYTES);
    const key = await derivePasswordKey(password, salt);
    const verifier = await aesGcmEncryptBox(key, NOTE_ENCRYPTION_VERIFIER);
    await this._switchEncryption(key, { enabled: true, salt: base64Encode(salt), verifier, sealed: false });
    await this._sealLeftovers();
    this.broadcast('encryption_changed', { enabled: true });
  }

  /** Re-encodes every record for `nextKey` (null: plaintext) together with the new state. */
  async _switchEncryption(nextKey, meta) {
    const puts = [[STORES.META, 'encryption', meta]];
    for (const { key, value } of await this.backend.getAll(STORES.RECORDS)) {
      try {
        puts.push([STORES.RECORDS, key, await this._encodeRecord(await this._recordJson(value), nextKey)]);
      } catch {
        // Leave a corrupt record untouched
      }
    }
    if (!(await this.backend.putGuarded(puts, this.encryptionId))) {
      await this._refreshEncryptionState();
      throw new Error('Encryption was changed in another tab. Please try again.');
    }
    this.encryptionId = encryptionIdOf(meta);
    this.encryptionEnabled = Boolean(meta.enabled);
    this.cryptoKey = nextKey;
  }

  /**
   * Encrypts what is still stored in plaintext: blobs, records another tab wrote during the
   * switch, and data left by an interruption or by versions that did not encrypt blobs.
   */
  async _sealLeftovers() {
    for (const { key, value } of await this.backend.getAll(STORES.RECORDS)) {
      if (!value.enc) await this._putGuarded(STORES.RECORDS, key, await this._encodeRecord(value.json, this.cryptoKey));
    }
    for (const key of await this.backend.getAllKeys(STORES.BLOBS)) {
      const blob = await this.backend.get(STORES.BLOBS, key);
      if (blob && !blob.enc) await this.putBlob(key, blob);
    }
    const meta = await this.backend.get(STORES.META, 'encryption');
    await this._putGuarded(STORES.META, 'encryption', { ...meta, sealed: true });
  }

  async _putGuarded(store, key, value) {
    if (await this.backend.putGuarded([[store, key, value]], this.encryptionId)) return;
    await this._refreshEncryptionState();
    throw new Error(this.isLocked() ? 'Storage is locked' : 'Local encryption changed. Please try again.');
  }

  async unlock(password) {
    const encMeta = await this.backend.get(STORES.META, 'encryption');
    if (!encMeta?.enabled) {
      await this._refreshEncryptionState();
      return true;
    }
    const salt = base64Decode(encMeta.salt);
    const key = await derivePasswordKey(password, salt);
    try {
      const plainBytes = await aesGcmDecryptBox(key, encMeta.verifier);
      const text = new TextDecoder('utf-8').decode(plainBytes);
      if (text !== NOTE_ENCRYPTION_VERIFIER) return false;
    } catch {
      return false;
    }
    this.encryptionId = encMeta.salt;
    this.encryptionEnabled = true;
    this.cryptoKey = key;
    if (!encMeta.sealed) await this._sealLeftovers().catch(() => {}); // Retried at the next unlock
    return true;
  }

  lock() {
    this.cryptoKey = null;
    this.broadcast('locked');
  }

  async disableEncryption(password) {
    const ok = await this.unlock(password);
    if (!ok) throw new Error('Incorrect passphrase');
    if (!this.encryptionEnabled) return;
    const oldKey = this.cryptoKey;
    // If this is interrupted, the next unlock encrypts the blobs again
    const meta = await this.backend.get(STORES.META, 'encryption');
    await this._putGuarded(STORES.META, 'encryption', { ...meta, sealed: false });
    // Blobs first: a plaintext blob is readable in either state, an encrypted one is not
    for (const key of await this.backend.getAllKeys(STORES.BLOBS)) {
      const blob = await this.getBlob(key);
      if (blob) await this._putGuarded(STORES.BLOBS, key, blob);
    }
    await this._switchEncryption(null, { enabled: false });
    // Anything another tab encrypted while the switch was being prepared
    for (const { key, value } of await this.backend.getAll(STORES.RECORDS)) {
      if (value.enc) {
        const json = await this._recordJson(value, oldKey).catch(() => null);
        if (json !== null) await this._putGuarded(STORES.RECORDS, key, { enc: false, json });
      }
    }
    for (const key of await this.backend.getAllKeys(STORES.BLOBS)) {
      const blob = await this.backend.get(STORES.BLOBS, key);
      if (blob?.enc) await this._putGuarded(STORES.BLOBS, key, await this._openBlob(blob, oldKey));
    }
    this.broadcast('encryption_changed', { enabled: false });
  }

  // ---------- Records CRUD ----------

  async putRecord(id, record) {
    const json = JSON.stringify(record);
    if (this.isLocked()) throw new Error('Storage is locked');
    const entry = await this._encodeRecord(json, this.cryptoKey);
    if (!(await this.backend.putGuarded([[STORES.RECORDS, id, entry]], this.encryptionId))) {
      // Another tab switched encryption: write again for the new state, if it is readable here
      await this._refreshEncryptionState();
      if (this.isLocked()) throw new Error('Storage is locked');
      await this._putGuarded(STORES.RECORDS, id, await this._encodeRecord(json, this.cryptoKey));
    }
    this.broadcast('record_updated', { id });
  }

  async _encodeRecord(json, key) {
    return key ? { enc: true, ...(await aesGcmEncryptBox(key, json)) } : { enc: false, json };
  }

  async _recordJson(entry, key = this.cryptoKey) {
    if (!entry.enc) return entry.json;
    if (!key) throw new Error('Storage is locked');
    return new TextDecoder('utf-8').decode(await aesGcmDecryptBox(key, entry));
  }

  async getRecord(id) {
    if (this.isLocked()) throw new Error('Storage is locked');
    const entry = await this.backend.get(STORES.RECORDS, id);
    if (!entry) return null;
    return this._unwrapRecord(entry);
  }

  async getAllRecords() {
    if (this.isLocked()) throw new Error('Storage is locked');
    const raw = await this.backend.getAll(STORES.RECORDS);
    const out = [];
    for (const { value } of raw) {
      try {
        const parsed = await this._unwrapRecord(value);
        if (parsed) out.push(parsed);
      } catch {
        // Skip corrupt record safely without failing entire workspace
      }
    }
    return out;
  }

  async deleteRecord(id) {
    await this.backend.delete(STORES.RECORDS, id);
    this.broadcast('record_deleted', { id });
  }

  async _unwrapRecord(entry) {
    return entry ? JSON.parse(await this._recordJson(entry)) : null;
  }

  // ---------- Persistent Outgoing Sync Queue ----------

  async putQueueItem(id, item) {
    await this.backend.put(STORES.SYNC_QUEUE, id, item);
  }

  async getQueueItem(id) {
    return this.backend.get(STORES.SYNC_QUEUE, id);
  }

  async getAllQueueItems() {
    const raw = await this.backend.getAll(STORES.SYNC_QUEUE);
    return raw.map((r) => r.value);
  }

  async deleteQueueItem(id) {
    await this.backend.delete(STORES.SYNC_QUEUE, id);
  }

  // ---------- Settings / KV ----------

  async getKv(key, fallback = null) {
    const val = await this.backend.get(STORES.KV, key);
    return val === null ? fallback : val;
  }

  async setKv(key, value) {
    await this.backend.put(STORES.KV, key, value);
    this.broadcast('kv_updated', { key });
  }

  async deleteKv(key) {
    await this.backend.delete(STORES.KV, key);
  }

  // ---------- Binary Blobs (Attachments / Background Photos) ----------

  /** `blob` is `{ bytes, mimeType }`; the bytes are encrypted when local encryption is on. */
  async putBlob(key, blob) {
    if (this.isLocked()) throw new Error('Storage is locked');
    let entry = blob;
    if (this.cryptoKey) {
      const nonce = randomBytes(GCM_NONCE_BYTES);
      const data = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, this.cryptoKey, blob.bytes);
      entry = { enc: true, nonce, data: new Uint8Array(data), mimeType: blob.mimeType };
    }
    await this._putGuarded(STORES.BLOBS, key, entry);
  }

  async getBlob(key) {
    const entry = await this.backend.get(STORES.BLOBS, key);
    return entry?.enc ? this._openBlob(entry, this.cryptoKey) : entry;
  }

  async _openBlob(entry, key) {
    if (!key) throw new Error('Storage is locked');
    const bytes = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: entry.nonce }, key, entry.data);
    return { bytes: new Uint8Array(bytes), mimeType: entry.mimeType };
  }

  async deleteBlob(key) {
    await this.backend.delete(STORES.BLOBS, key);
  }

  // ---------- Wipe / Close ----------

  async deleteAllLocalData() {
    this.cryptoKey = null;
    await this.backend.close();
    this.backend = null;
    try {
      if (!this.forceMemory && typeof globalThis.indexedDB !== 'undefined') {
        await IndexedDbAdapter.deleteDatabase(this.dbName);
      } else {
        await MemoryDbAdapter.deleteDatabase(this.dbName);
      }
      this.broadcast('data_wiped'); // Other tabs still show the data
    } finally {
      await this.close();
    }
  }

  async close() {
    this.cryptoKey = null;
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
    if (this.backend) {
      await this.backend.close();
      this.backend = null;
    }
  }
}

/**
 * Origin-scoped session storage (stores active signer metadata & NIP-46 session
 * in IndexedDB — NEVER in localStorage).
 */
export class OriginSessionStore {
  constructor(appId, { forceMemory = false } = {}) {
    this.dbName = `echoes_${appId}_origin_session`;
    this.forceMemory = forceMemory;
    this.backend = null;
  }

  async open() {
    this.backend = await openBackend(this.dbName, this.forceMemory);
    return this;
  }

  async getSession() {
    return this.backend.get(STORES.KV, 'active_session');
  }

  async setSession(session) {
    await this.backend.put(STORES.KV, 'active_session', session);
  }

  async clearSession() {
    await this.backend.delete(STORES.KV, 'active_session');
  }

  async getPreference(key, fallback = null) {
    const val = await this.backend.get(STORES.META, key);
    return val === null ? fallback : val;
  }

  async setPreference(key, value) {
    await this.backend.put(STORES.META, key, value);
  }

  async close() {
    if (this.backend) await this.backend.close();
  }
}

/**
 * Queries browser storage quota and requests persistent storage where supported.
 */
export async function inspectBrowserStorage() {
  const result = {
    persisted: null,
    usageBytes: null,
    quotaBytes: null,
    supported: false,
  };
  if (typeof navigator === 'undefined' || !navigator.storage) return result;
  result.supported = true;
  try {
    if (typeof navigator.storage.persisted === 'function') {
      result.persisted = await navigator.storage.persisted();
    }
    if (typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      result.usageBytes = est.usage ?? null;
      result.quotaBytes = est.quota ?? null;
    }
  } catch { /* ignore */ }
  return result;
}

export async function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.persist !== 'function') {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
