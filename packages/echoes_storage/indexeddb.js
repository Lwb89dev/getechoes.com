/**
 * Account-isolated IndexedDB storage engine for Echoes Web.
 *
 * Guarantees:
 * - Strictly origin-scoped and account-scoped (`echoes_<app>_<pubkeyPrefix>` or `local`).
 * - Versioned schemas (`DB_VERSION = 1`) with safe upgrade handlers.
 * - Stores: `records` (encrypted or plaintext envelopes), `sync_queue`, `kv`, `blobs`, `meta`.
 * - Optional at-rest password encryption using upstream-compatible PBKDF2-HMAC-SHA256 (210k)
 *   + AES-256-GCM (`verifier: 'echoes-note-encryption-verifier'`).
 * - Never writes secrets or NIP-46 session keys to `localStorage`.
 * - Origin-scoped `session_db` (`echoes_<app>_session`) holds NIP-46 session credentials in IndexedDB.
 * - `BroadcastChannel` coordinates multi-tab mutations, lock, and sign-out events.
 * - Automatic in-memory adapter fallback for headless Node.js unit/integration tests.
 */

import { isHex64, randomBytes } from '../echoes_core/ids.js';
import {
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
      req.onsuccess = () => resolve(new IndexedDbAdapter(req.result));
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
      req.onblocked = () => resolve();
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
    this.channel = null;
    this.tabListeners = new Set();
  }

  async open() {
    this.backend = await openBackend(this.dbName, this.forceMemory);
    const encMeta = await this.backend.get(STORES.META, 'encryption');
    this.encryptionEnabled = Boolean(encMeta?.enabled);
    if (typeof globalThis.BroadcastChannel === 'function' && !this.forceMemory) {
      this.channel = new BroadcastChannel(`echoes_tab_${this.dbName}`);
      this.channel.onmessage = (ev) => {
        if (ev?.data?.type === 'locked') {
          this.cryptoKey = null;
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

  isLocked() {
    return this.encryptionEnabled && !this.cryptoKey;
  }

  // ---------- Optional Password At-Rest Encryption ----------

  async enableEncryption(password) {
    if (typeof password !== 'string' || password.length < 8) {
      throw new Error('Passphrase must be at least 8 characters');
    }
    if (this.isLocked()) throw new Error('Unlock workspace before changing encryption');
    const existing = await this.getAllRecords();
    const salt = randomBytes(SALT_BYTES);
    const key = await derivePasswordKey(password, salt);
    const verifier = await aesGcmEncryptBox(key, NOTE_ENCRYPTION_VERIFIER);

    this.cryptoKey = key;
    this.encryptionEnabled = true;
    await this.backend.put(STORES.META, 'encryption', {
      enabled: true,
      salt: base64Encode(salt),
      verifier,
    });
    for (const rec of existing) {
      await this.putRecord(rec.id, rec);
    }
    this.broadcast('encryption_changed', { enabled: true });
  }

  async unlock(password) {
    const encMeta = await this.backend.get(STORES.META, 'encryption');
    if (!encMeta?.enabled) {
      this.encryptionEnabled = false;
      this.cryptoKey = null;
      return true;
    }
    const salt = base64Decode(encMeta.salt);
    const key = await derivePasswordKey(password, salt);
    try {
      const plainBytes = await aesGcmDecryptBox(key, encMeta.verifier);
      const text = new TextDecoder('utf-8').decode(plainBytes);
      if (text !== NOTE_ENCRYPTION_VERIFIER) return false;
      this.cryptoKey = key;
      return true;
    } catch {
      return false;
    }
  }

  lock() {
    this.cryptoKey = null;
    this.broadcast('locked');
  }

  async disableEncryption(password) {
    const ok = await this.unlock(password);
    if (!ok) throw new Error('Incorrect passphrase');
    const existing = await this.getAllRecords();
    this.encryptionEnabled = false;
    this.cryptoKey = null;
    await this.backend.put(STORES.META, 'encryption', { enabled: false });
    for (const rec of existing) {
      await this.putRecord(rec.id, rec);
    }
    this.broadcast('encryption_changed', { enabled: false });
  }

  // ---------- Records CRUD ----------

  async putRecord(id, record) {
    if (this.isLocked()) throw new Error('Storage is locked');
    const json = JSON.stringify(record);
    if (this.encryptionEnabled && this.cryptoKey) {
      const box = await aesGcmEncryptBox(this.cryptoKey, json);
      await this.backend.put(STORES.RECORDS, id, { enc: true, ...box });
    } else {
      await this.backend.put(STORES.RECORDS, id, { enc: false, json });
    }
    this.broadcast('record_updated', { id });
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
    if (!entry) return null;
    if (entry.enc) {
      if (!this.cryptoKey) throw new Error('Storage is locked');
      const plainBytes = await aesGcmDecryptBox(this.cryptoKey, entry);
      return JSON.parse(new TextDecoder('utf-8').decode(plainBytes));
    }
    return JSON.parse(entry.json);
  }

  // ---------- Persistent Outgoing Sync Queue ----------

  async putQueueItem(id, item) {
    await this.backend.put(STORES.SYNC_QUEUE, id, item);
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

  async putBlob(key, blobData) {
    await this.backend.put(STORES.BLOBS, key, blobData);
  }

  async getBlob(key) {
    return this.backend.get(STORES.BLOBS, key);
  }

  async deleteBlob(key) {
    await this.backend.delete(STORES.BLOBS, key);
  }

  // ---------- Wipe / Close ----------

  async deleteAllLocalData() {
    await this.close();
    if (!this.forceMemory && typeof globalThis.indexedDB !== 'undefined') {
      await IndexedDbAdapter.deleteDatabase(this.dbName);
    } else {
      await MemoryDbAdapter.deleteDatabase(this.dbName);
    }
    this.broadcast('data_wiped');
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
