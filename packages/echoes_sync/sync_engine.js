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
   */
  constructor({ storage, signerManager, logger, onStatusChange = null, onPullProgress = null, processQueueItem, pullRemote }) {
    this.storage = storage;
    this.signerManager = signerManager;
    this.logger = logger;
    this.onStatusChange = onStatusChange;
    this.onPullProgress = onPullProgress;
    this.processQueueItem = processQueueItem;
    this.pullRemote = pullRemote;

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
    const existing = await this.storage.getAllQueueItems();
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
    };
    await this.storage.putQueueItem(entry.id, entry);
    await this.refreshPendingCount();
    return entry;
  }

  async refreshPendingCount() {
    const items = await this.storage.getAllQueueItems();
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
      const queue = (await this.storage.getAllQueueItems()).sort(
        (a, b) => (a.updatedAtMs || 0) - (b.updatedAtMs || 0)
      );
      const now = Date.now();

      for (const item of queue) {
        if (!force && item.nextRetryAt && item.nextRetryAt > now) {
          earliestRetryMs = earliestRetryMs == null
            ? item.nextRetryAt - now
            : Math.min(earliestRetryMs, item.nextRetryAt - now);
          continue;
        }
        try {
          const result = await this.processQueueItem(item, relays);
          if (result?.done) {
            await this.storage.deleteQueueItem(item.id);
            pushed++;
          } else {
            throw new Error(result?.error || 'Relay did not acknowledge event');
          }
        } catch (err) {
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

      await this.refreshPendingCount();
      this.state.running = false;
      this.state.phase = failed > 0 ? 'error' : 'idle';
      this.state.lastSyncedAt = Date.now();
      this.state.lastError = failed > 0 ? `${failed} operation(s) awaiting retry` : null;
      this._emit();

      if (earliestRetryMs != null && earliestRetryMs > 0) {
        this._scheduleRetry(earliestRetryMs, relays);
      }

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
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      this.runSync({ relays }).catch(() => {});
    }, Math.max(1000, Math.min(delayMs, 60_000)));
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
