/**
 * Local-first synchronization engine shared across Echoes Calendar, Tasks, and Notes.
 *
 * Explicitly distinguishes every sync lifecycle state:
 * - local_only: User opted not to sync this record
 * - saved_locally: Written to IndexedDB, not yet queued or offline
 * - awaiting_signer: Queued, waiting for NIP-07 / NIP-46 signer availability/authorization
 * - awaiting_publish: Signed or ready to send to relays
 * - published: Accepted by at least one relay (partial coverage)
 * - acknowledged: Accepted by all configured relays
 * - sync_error: Retryable failure with exponential backoff + jitter
 * - conflict: Remote update collided with an actively edited local draft
 */

import { uuidV4 } from '../echoes_core/ids.js';
import { normalizeSecureRelayUrl } from '../echoes_core/relay_url.js';

export const SYNC_STATES = Object.freeze({
  LOCAL_ONLY: 'local_only',
  SAVED_LOCALLY: 'saved_locally',
  AWAITING_SIGNER: 'awaiting_signer',
  AWAITING_PUBLISH: 'awaiting_publish',
  PUBLISHED: 'published',
  ACKNOWLEDGED: 'acknowledged',
  SYNC_ERROR: 'sync_error',
  CONFLICT: 'conflict',
});

export const MAX_QUEUE_ITEMS = 500;
export const MAX_RETRY_ATTEMPTS = 8;
export const PULL_PROGRESS_INTERVAL_MS = 750;

/** Queue item type for a signed event that some relays have not accepted yet. */
const DELIVERY = 'deliver';
const MAX_DELIVERIES = 500;
const DELIVERY_MAX_AGE_MS = 7 * 86_400_000;
const DELIVERY_MAX_BACKOFF_MS = 6 * 3_600_000;

const isDelivery = (item) => item.type === DELIVERY;
const deliveryBackoffMs = (attempts) => Math.min(DELIVERY_MAX_BACKOFF_MS, 60_000 * 4 ** attempts);

export function computeBackoffMs(attempts) {
  const capped = Math.min(Math.max(1, attempts), 8);
  const base = Math.min(60_000, 1000 * 2 ** (capped - 1));
  const jitter = Math.floor(Math.random() * 500);
  return base + jitter;
}

/**
 * Upstream-compatible strict Last-Write-Wins comparison (incoming wins iff strictly newer).
 */
export function resolveLww(localUpdatedAtMs, remoteUpdatedAtMs) {
  if (localUpdatedAtMs == null) return 'remote';
  if (remoteUpdatedAtMs > localUpdatedAtMs) return 'remote';
  return 'local';
}

export class SyncEngine {
  /**
   * `pullRemote(relays, { onProgress })` may report merged records while it runs.
   * `onPullProgress()` is then called at most every `PULL_PROGRESS_INTERVAL_MS`, so apps
   * can show data early when a slow signer decrypts a long history.
   *
   * `processQueueItem` may return `publications`, a list of `RelayPool.publishEvent` results.
   * The relays that failed get the same signed event later through `redeliver(event, relays)`,
   * so one unreachable relay neither blocks an item nor asks the signer again.
   */
  constructor({ storage, signerManager, logger, onStatusChange = null, onPullProgress = null, processQueueItem, pullRemote, redeliver = null }) {
    this.storage = storage;
    this.signerManager = signerManager;
    this.logger = logger;
    this.onStatusChange = onStatusChange;
    this.onPullProgress = onPullProgress;
    this.processQueueItem = processQueueItem;
    this.pullRemote = pullRemote;
    this.redeliver = redeliver;

    this.inFlight = null;
    this.retryTimer = null;
    this.progressTimer = null;
    this.disposed = false;
    this.state = {
      running: false,
      phase: 'idle', // idle | pulling | pushing | error
      pendingCount: 0,
      lastSyncedAt: null,
      lastError: null,
      lastPullSummary: null,
      progress: null,
    };
  }

  _emit() {
    if (this.onStatusChange) this.onStatusChange({ ...this.state });
  }

  getState() {
    return { ...this.state };
  }

  async enqueue(item) {
    const existing = (await this.storage.getAllQueueItems()).filter((x) => !isDelivery(x));
    if (existing.length >= MAX_QUEUE_ITEMS && !existing.some((x) => x.id === item.id)) {
      throw new Error(`Sync queue limit (${MAX_QUEUE_ITEMS}) exceeded`);
    }
    const entry = {
      id: item.id,
      type: item.type, // 'upsert' | 'delete' | 'retract' | 'mirror' | 'share'
      recordId: item.recordId,
      updatedAtMs: item.updatedAtMs,
      payload: item.payload || null,
      attempts: 0,
      nextRetryAt: 0,
      status: this.signerManager?.getState().isConnected
        ? SYNC_STATES.AWAITING_PUBLISH
        : SYNC_STATES.AWAITING_SIGNER,
      createdAt: Date.now(),
      revision: uuidV4(), // Tells an edit queued during a publish from the item being published
    };
    await this.storage.putQueueItem(entry.id, entry);
    await this.refreshPendingCount();
    return entry;
  }

  async refreshPendingCount() {
    const items = (await this.storage.getAllQueueItems()).filter((x) => !isDelivery(x));
    this.state.pendingCount = items.length;
    this._emit();
    return items.length;
  }

  async runSync({ force = false, relays = [] } = {}) {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this._executeCycle({ force, relays }).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async _executeCycle({ force, relays }) {
    if (!relays || relays.length === 0) {
      await this.refreshPendingCount();
      return { ok: true, skipped: 'no_relays', pulled: 0, pushed: 0, failed: 0 };
    }
    const signerState = this.signerManager?.getState();
    if (!signerState?.isConnected) {
      await this.refreshPendingCount();
      return { ok: false, skipped: 'no_signer', pulled: 0, pushed: 0, failed: 0 };
    }

    if (!this._isSignerForThisAccount()) {
      return { ok: false, skipped: 'account_mismatch', pulled: 0, pushed: 0, failed: 0 };
    }

    this.state.running = true;
    this.state.phase = 'pulling';
    this.state.lastError = null;
    this._emit();

    let pulled = 0;
    let pullDetails = null;
    let pushed = 0;
    let failed = 0;
    let earliestRetryMs = null;

    try {
      // 1. Pull remote state first so we merge newer remote edits before pushing
      if (this.pullRemote) {
        pullDetails = await this._pullWithProgress(relays);
        pulled = pullDetails?.mergedCount || 0;
        this.state.lastPullSummary = pullDetails || null;
      }

      // 2. Drain persistent outgoing queue sequentially per record
      this.state.phase = 'pushing';
      this._emit();
      const queue = (await this.storage.getAllQueueItems())
        .filter((x) => !isDelivery(x))
        .sort((a, b) => (a.updatedAtMs || 0) - (b.updatedAtMs || 0));
      const now = Date.now();

      for (const item of queue) {
        if (this.disposed || !this._isSignerForThisAccount()) break;
        if (!force && item.nextRetryAt && item.nextRetryAt > now) {
          earliestRetryMs = earliestRetryMs == null
            ? item.nextRetryAt - now
            : Math.min(earliestRetryMs, item.nextRetryAt - now);
          continue;
        }
        try {
          const result = await this.processQueueItem(item, relays);
          if (result?.done) {
            await this._replaceDeliveries(item.recordId, result.publications);
            if (!(await this._isSuperseded(item))) await this.storage.deleteQueueItem(item.id);
            pushed++;
          } else {
            throw new Error(result?.error || 'Relay did not acknowledge event');
          }
        } catch (err) {
          if (this.disposed || !this._isSignerForThisAccount()) break;
          if (await this._isSuperseded(item)) continue;
          failed++;
          const attempts = (item.attempts || 0) + 1;
          const backoff = computeBackoffMs(attempts);
          const nextRetryAt = Date.now() + backoff;
          earliestRetryMs = earliestRetryMs == null ? backoff : Math.min(earliestRetryMs, backoff);
          const isSignerErr = err?.name === 'SignerError';
          await this.storage.putQueueItem(item.id, {
            ...item,
            attempts: Math.min(attempts, MAX_RETRY_ATTEMPTS),
            nextRetryAt,
            status: isSignerErr ? SYNC_STATES.AWAITING_SIGNER : SYNC_STATES.SYNC_ERROR,
            lastError: err?.message || 'Sync error',
          });
          this.logger?.warn('sync', 'Queue item deferred for retry', {
            recordId: item.recordId,
            type: item.type,
            attempts,
            error: err?.message,
          });
        }
      }

      const nextDeliveryMs = await this._redeliverPending({ force, relays });

      // Items queued while this cycle was running are still due
      if ((await this.storage.getAllQueueItems()).some((x) => !x.nextRetryAt)) earliestRetryMs = 1;

      await this.refreshPendingCount();
      this.state.running = false;
      this.state.phase = failed > 0 ? 'error' : 'idle';
      this.state.lastSyncedAt = Date.now();
      this.state.lastError = failed > 0 ? `${failed} operation(s) awaiting retry` : null;
      this._emit();

      const retryMs = Math.min(earliestRetryMs ?? Infinity, nextDeliveryMs ?? Infinity);
      if (Number.isFinite(retryMs)) this._scheduleRetry(retryMs, relays);

      return { ok: failed === 0, pulled, pullDetails, pushed, failed };
    } catch (err) {
      this.state.running = false;
      this.state.phase = 'error';
      this.state.lastError = err?.message || 'Synchronization failed';
      this._emit();
      this.logger?.error('sync', 'Sync cycle error', { error: err?.message });
      return { ok: false, pulled, pushed, failed: failed + 1, error: err?.message };
    }
  }

  /**
   * While an account switch is in progress the signer may already belong to the next account:
   * this account's data must then neither be published nor mixed with what is pulled.
   */
  _isSignerForThisAccount() {
    return this.signerManager.getState().pubkeyHex === this.storage.pubkeyHex;
  }

  /** True if `item` was replaced in the queue, by a newer edit, since it was read. */
  async _isSuperseded(item) {
    const current = await this.storage.getQueueItem(item.id);
    return Boolean(current) && current.revision !== item.revision;
  }

  /** Keeps what `publications` still has to reach; anything older for the record is obsolete. */
  async _replaceDeliveries(recordId, publications = []) {
    if (!this.redeliver) return;
    const deliveries = (await this.storage.getAllQueueItems()).filter(isDelivery);
    const obsolete = deliveries.filter((x) => x.recordId === recordId);
    for (const { id } of obsolete) await this.storage.deleteQueueItem(id);
    let count = deliveries.length - obsolete.length;
    for (const { ok, event, failed } of publications) {
      if (!ok || failed.length === 0) continue;
      if (++count > MAX_DELIVERIES) {
        this.logger?.warn('sync', 'Too many undelivered events; not retrying', { recordId });
        return;
      }
      const id = `${DELIVERY}:${event.id}`;
      await this.storage.putQueueItem(id, {
        id,
        type: DELIVERY,
        recordId,
        payload: { event, relays: failed.map((f) => f.url) }, // The content is NIP-44 encrypted
        attempts: 0,
        nextRetryAt: Date.now() + deliveryBackoffMs(0),
        createdAt: Date.now(),
      });
    }
  }

  /** Sends due deliveries without the signer. Returns the time until the next one, or null. */
  async _redeliverPending({ force, relays }) {
    if (!this.redeliver) return null;
    const configured = new Set(relays.map(normalizeSecureRelayUrl));
    const items = await this.storage.getAllQueueItems();
    const waiting = new Set(items.filter((x) => !isDelivery(x)).map((x) => x.recordId));
    const unreachable = new Set(); // Wait for the timeout of a relay only once
    let nextRetryAt = Infinity;

    for (const item of items.filter(isDelivery)) {
      if (this.disposed || !this._isSignerForThisAccount()) return null;
      const missing = item.payload.relays.filter((url) => configured.has(url));
      if (missing.length === 0 || Date.now() - item.createdAt > DELIVERY_MAX_AGE_MS) {
        await this.storage.deleteQueueItem(item.id);
        continue;
      }
      if (waiting.has(item.recordId)) continue; // A newer version replaces this one
      if (!force && item.nextRetryAt > Date.now()) {
        nextRetryAt = Math.min(nextRetryAt, item.nextRetryAt);
        continue;
      }
      const targets = missing.filter((url) => !unreachable.has(url));
      const failed = missing.filter((url) => unreachable.has(url));
      if (targets.length > 0) {
        const res = await this.redeliver(item.payload.event, targets);
        for (const f of res.failed) {
          failed.push(f.url);
          if (f.unreachable) unreachable.add(f.url);
        }
      }
      if (!(await this.storage.getQueueItem(item.id))) continue; // Settled by another tab
      if (failed.length === 0) {
        await this.storage.deleteQueueItem(item.id);
        continue;
      }
      const attempts = item.attempts + 1;
      const retryAt = Date.now() + deliveryBackoffMs(attempts);
      nextRetryAt = Math.min(nextRetryAt, retryAt);
      await this.storage.putQueueItem(item.id, {
        ...item,
        payload: { ...item.payload, relays: failed },
        attempts,
        nextRetryAt: retryAt,
      });
    }
    return Number.isFinite(nextRetryAt) ? nextRetryAt - Date.now() : null;
  }

  async _pullWithProgress(relays) {
    const notify = () => {
      this.progressTimer = null;
      if (this.disposed) return;
      Promise.resolve(this.onPullProgress?.()).catch(() => {});
    };
    let completed = false;
    try {
      const details = await this.pullRemote(relays, {
        onProgress: () => {
          if (this.disposed) return;
          this.progressTimer ??= setTimeout(notify, PULL_PROGRESS_INTERVAL_MS);
        },
      });
      completed = true;
      return details;
    } finally {
      const pending = this.progressTimer !== null;
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
      if (pending && !completed) notify(); // Interrupted pull: still show what was merged
    }
  }

  _scheduleRetry(delayMs, relays) {
    if (this.disposed) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      this.runSync({ relays }).catch(() => {});
    }, Math.max(1000, delayMs));
    this.retryTimer.unref?.();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.progressTimer);
    this.progressTimer = null;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
