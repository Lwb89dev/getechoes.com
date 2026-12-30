/**
 * Remembers which remote Nostr events were already decrypted and processed, so that
 * repeated full-history pulls do not send every event through the user's signer again.
 *
 * Persisted in the account's KV store as `{ [key]: { eventId, recordId, updatedAt } }`.
 * It holds public event ids, local record ids, and timestamps, never decrypted content.
 */

const SAVE_EVERY = 25;

const toMs = (value) => (typeof value === 'number' ? value : Date.parse(value));

export class PullIndex {
  constructor(storage, kvKey, entries) {
    this.storage = storage;
    this.kvKey = kvKey;
    this.entries = entries;
    this.unsaved = 0;
  }

  static async load(storage, kvKey) {
    return new PullIndex(storage, kvKey, new Map(Object.entries((await storage.getKv(kvKey)) || {})));
  }

  /**
   * Returns the local record if exactly this event was already processed and the record is
   * still at least as new, i.e. when last-write-wins could not change anything; else null.
   */
  async findUnchanged(key, eventId) {
    const entry = this.entries.get(key);
    if (!entry?.recordId || entry.eventId !== eventId) return null;
    const local = await this.storage.getRecord(entry.recordId).catch(() => null);
    return local && toMs(local.updatedAt) >= entry.updatedAt ? local : null;
  }

  /** Call only once `incoming` has been merged or rejected as older, not on conflicts. */
  async remember(key, eventId, incoming) {
    this.entries.set(key, { eventId, recordId: incoming.id, updatedAt: toMs(incoming.updatedAt) });
    if (++this.unsaved >= SAVE_EVERY) await this.save();
  }

  async save() {
    if (this.unsaved === 0) return;
    this.unsaved = 0;
    await this.storage.setKv(this.kvKey, Object.fromEntries(this.entries));
  }
}
