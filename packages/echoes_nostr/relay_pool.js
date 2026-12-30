/**
 * Local-first Nostr WebSocket relay transport pool.
 * Features:
 * - Explicit relay scoping (never leaks requests to unselected relays)
 * - Connection reuse, max connection cap, and automatic drop of deselected relays
 * - Relay health monitoring (status, latency, error, lastSeen)
 * - Exponential backoff with jitter on reconnect
 * - EOSE-aware bounded `fetchEvents` (max events & aggregate bytes)
 * - Publish acknowledgement tracking (`all` strict mode & `any` coverage mode)
 * - Live subscriptions with clean `CLOSE` lifecycle
 */

import { normalizeSecureRelayUrl } from '../echoes_core/relay_url.js';
import { randomBytes, bytesToHex } from '../echoes_core/ids.js';

export const DEFAULT_EOSE_TIMEOUT_MS = 10_000;
export const DEFAULT_PUBLISH_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RELAYS = 16;
export const DEFAULT_MAX_BUFFERED_EVENTS = 2000;
export const DEFAULT_MAX_AGGREGATE_CHARS = 16 * 1024 * 1024;

class RelayConnection {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, onHealthChange = null } = {}) {
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.onHealthChange = onHealthChange;
    this.ws = null;
    this.status = 'disconnected'; // disconnected | connecting | connected | error
    this.lastError = null;
    this.latencyMs = null;
    this.lastConnectedAt = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.closedIntentionally = false;
    this.connectPromise = null;
    this.subscriptions = new Map(); // subId -> { filters, onEvent, onEose }
    this.pendingOk = new Map(); // eventId -> { resolve, reject, timer }
  }

  _setStatus(status, error = null) {
    this.status = status;
    this.lastError = error;
    if (this.onHealthChange) this.onHealthChange(this.getHealth());
  }

  getHealth() {
    return {
      url: this.url,
      status: this.status,
      lastError: this.lastError,
      latencyMs: this.latencyMs,
      lastConnectedAt: this.lastConnectedAt,
      reconnectAttempts: this.reconnectAttempts,
    };
  }

  async ensureConnected(timeoutMs = 8000) {
    if (this.ws && this.ws.readyState === 1) return;
    if (this.connectPromise) return this.connectPromise;

    this.closedIntentionally = false;
    this._setStatus('connecting', null);
    const started = Date.now();

    this.connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          this._setStatus('error', 'Connection timed out');
          try { this.ws?.close(); } catch { /* ignore */ }
          reject(new Error(`Relay connection timeout: ${this.url}`));
        }
      }, timeoutMs);

      let ws;
      try {
        ws = new this.WebSocketImpl(this.url);
      } catch (err) {
        clearTimeout(timer);
        this.connectPromise = null;
        this._setStatus('error', err?.message || 'WebSocket init failed');
        reject(err);
        return;
      }
      this.ws = ws;

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connectPromise = null;
        this.latencyMs = Date.now() - started;
        this.lastConnectedAt = Date.now();
        this.reconnectAttempts = 0;
        this._setStatus('connected', null);
        // Re-subscribe any active live subscriptions
        for (const [subId, sub] of this.subscriptions.entries()) {
          this._rawSend(['REQ', subId, ...sub.filters]);
        }
        resolve();
      };

      const onError = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectPromise = null;
          this._setStatus('error', 'WebSocket connection error');
          reject(new Error(`Relay connection failed: ${this.url}`));
        } else {
          this._setStatus('error', 'WebSocket error');
        }
      };

      const onClose = () => {
        const wasSettled = settled;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectPromise = null;
          reject(new Error(`Relay closed during connect: ${this.url}`));
        }
        this.ws = null;
        // Reject pending OK waiters
        for (const [evId, waiter] of this.pendingOk.entries()) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`Relay disconnected before OK: ${this.url}`));
          this.pendingOk.delete(evId);
        }
        if (this.closedIntentionally) {
          this._setStatus('disconnected', null);
        } else {
          if (wasSettled) this._setStatus('disconnected', 'Connection closed');
          if (this.subscriptions.size > 0) this._scheduleReconnect();
        }
      };

      const onMessage = (evt) => {
        const raw = typeof evt.data === 'string' ? evt.data : '';
        if (!raw) return;
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!Array.isArray(msg) || msg.length < 2) return;
        const [type] = msg;
        if (type === 'EVENT' && msg.length >= 3) {
          const sub = this.subscriptions.get(msg[1]);
          if (sub && sub.onEvent) sub.onEvent(msg[2], this.url);
        } else if (type === 'EOSE' && typeof msg[1] === 'string') {
          const sub = this.subscriptions.get(msg[1]);
          if (sub && sub.onEose) sub.onEose(this.url);
        } else if (type === 'OK' && msg.length >= 3) {
          const evId = msg[1];
          const accepted = Boolean(msg[2]);
          const reason = typeof msg[3] === 'string' ? msg[3] : '';
          const waiter = this.pendingOk.get(evId);
          if (waiter) {
            clearTimeout(waiter.timer);
            this.pendingOk.delete(evId);
            waiter.resolve({ url: this.url, accepted, reason });
          }
        }
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', onOpen);
        ws.addEventListener('error', onError);
        ws.addEventListener('close', onClose);
        ws.addEventListener('message', onMessage);
      } else {
        ws.onopen = onOpen;
        ws.onerror = onError;
        ws.onclose = onClose;
        ws.onmessage = onMessage;
      }
    });

    return this.connectPromise;
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.closedIntentionally) return;
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 8);
    const baseMs = Math.min(30_000, 1000 * 2 ** (this.reconnectAttempts - 1));
    const jitter = Math.floor(Math.random() * 500);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedIntentionally && this.subscriptions.size > 0) {
        this.ensureConnected().catch(() => {
          this._scheduleReconnect();
        });
      }
    }, baseMs + jitter);
    this.reconnectTimer.unref?.();
  }

  _rawSend(payload) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  async publish(event, timeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS) {
    await this.ensureConnected(Math.min(timeoutMs, 8000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOk.delete(event.id);
        reject(new Error(`Relay publish ACK timed out: ${this.url}`));
      }, timeoutMs);
      this.pendingOk.set(event.id, { resolve, reject, timer });
      if (!this._rawSend(['EVENT', event])) {
        clearTimeout(timer);
        this.pendingOk.delete(event.id);
        reject(new Error(`Relay socket not open: ${this.url}`));
      }
    });
  }

  subscribe(subId, filters, { onEvent, onEose }) {
    this.subscriptions.set(subId, { filters, onEvent, onEose });
    if (this.ws && this.ws.readyState === 1) {
      this._rawSend(['REQ', subId, ...filters]);
    } else {
      this.ensureConnected().catch(() => {
        // EOSE timeout or caller handles failure; live sub will reconnect
      });
    }
  }

  unsubscribe(subId) {
    if (this.subscriptions.delete(subId)) {
      this._rawSend(['CLOSE', subId]);
    }
  }

  close() {
    this.closedIntentionally = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const subId of [...this.subscriptions.keys()]) {
      this.unsubscribe(subId);
    }
    for (const [evId, waiter] of this.pendingOk.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`Relay closed: ${this.url}`));
      this.pendingOk.delete(evId);
    }
    try {
      this.ws?.close();
    } catch { /* ignore */ }
    this.ws = null;
    this.connectPromise = null;
    this._setStatus('disconnected', null);
  }
}

export class RelayPool {
  constructor({ WebSocketImpl = globalThis.WebSocket, maxRelays = DEFAULT_MAX_RELAYS } = {}) {
    this.WebSocketImpl = WebSocketImpl;
    this.maxRelays = maxRelays;
    this.connections = new Map(); // normalizedUrl -> RelayConnection
    this.healthListeners = new Set();
  }

  onHealthChange(listener) {
    this.healthListeners.add(listener);
    return () => this.healthListeners.delete(listener);
  }

  _notifyHealth(health) {
    for (const fn of this.healthListeners) fn(health);
  }

  _getOrCreate(rawUrl) {
    const url = normalizeSecureRelayUrl(rawUrl);
    if (!url) throw new Error(`Invalid or unsafe relay URL: ${rawUrl}`);
    let conn = this.connections.get(url);
    if (!conn) {
      if (this.connections.size >= this.maxRelays) {
        // Evict oldest idle disconnected connection if possible
        const idle = [...this.connections.values()].find(
          (c) => c.subscriptions.size === 0 && c.pendingOk.size === 0
        );
        if (idle) {
          idle.close();
          this.connections.delete(idle.url);
        } else {
          throw new Error(`Maximum relay connections (${this.maxRelays}) reached`);
        }
      }
      conn = new RelayConnection(url, {
        WebSocketImpl: this.WebSocketImpl,
        onHealthChange: (h) => this._notifyHealth(h),
      });
      this.connections.set(url, conn);
    }
    return conn;
  }

  getRelayHealth(relays = null) {
    if (!relays) return [...this.connections.values()].map((c) => c.getHealth());
    return relays.map((raw) => {
      const url = normalizeSecureRelayUrl(raw);
      const conn = url ? this.connections.get(url) : null;
      return conn
        ? conn.getHealth()
        : { url: url || raw, status: 'disconnected', lastError: null, latencyMs: null, lastConnectedAt: null, reconnectAttempts: 0 };
    });
  }

  dropDeselectedRelays(keepUrls) {
    const keep = new Set(keepUrls.map(normalizeSecureRelayUrl).filter(Boolean));
    for (const [url, conn] of this.connections.entries()) {
      if (!keep.has(url)) {
        conn.close();
        this.connections.delete(url);
      }
    }
  }

  /**
   * Publishes a signed event to explicit `relays`.
   * - `mode: 'all'` (Astraea / Kairos native): succeeds only if EVERY relay returns OK=true.
   * - `mode: 'any'` (Echoes Notes / Formstr): succeeds if at least one relay returns OK=true.
   */
  async publishEvent(relays, event, { mode = 'any', timeoutMs = DEFAULT_PUBLISH_TIMEOUT_MS } = {}) {
    const targets = [...new Set(relays.map(normalizeSecureRelayUrl).filter(Boolean))];
    if (targets.length === 0) {
      throw new Error('No valid relays configured');
    }
    const results = await Promise.all(
      targets.map(async (url) => {
        try {
          const conn = this._getOrCreate(url);
          const res = await conn.publish(event, timeoutMs);
          return res;
        } catch (err) {
          return { url, accepted: false, reason: err?.message || 'publish failed' };
        }
      })
    );

    const accepted = results.filter((r) => r.accepted).map((r) => r.url);
    const failed = results.filter((r) => !r.accepted);

    const ok = mode === 'all' ? accepted.length === targets.length : accepted.length > 0;
    return {
      ok,
      eventId: event.id,
      accepted,
      total: targets.length,
      failed,
    };
  }

  /**
   * Bounded one-shot REQ across explicit `relays`, resolving when every relay
   * sends EOSE (or disconnects/times out). Enforces event count and total byte caps.
   */
  async fetchEvents(
    relays,
    filters,
    {
      timeoutMs = DEFAULT_EOSE_TIMEOUT_MS,
      maxEvents = DEFAULT_MAX_BUFFERED_EVENTS,
      maxAggregateChars = DEFAULT_MAX_AGGREGATE_CHARS,
    } = {}
  ) {
    const targets = [...new Set(relays.map(normalizeSecureRelayUrl).filter(Boolean))];
    if (targets.length === 0) {
      return { events: [], eoseRelays: [], timedOutRelays: [], allEose: true };
    }

    const filterList = Array.isArray(filters) ? filters : [filters];
    const subId = `req_${bytesToHex(randomBytes(6))}`;
    const events = [];
    const seenIds = new Set();
    let aggregateChars = 0;
    const eoseSet = new Set();
    const doneSet = new Set();

    return new Promise((resolve) => {
      let finished = false;
      const conns = [];

      const finalize = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        for (const c of conns) c.unsubscribe(subId);
        const eoseRelays = [...eoseSet];
        const timedOutRelays = targets.filter((u) => !eoseSet.has(u));
        resolve({
          events,
          eoseRelays,
          timedOutRelays,
          allEose: eoseRelays.length === targets.length,
        });
      };

      const timer = setTimeout(finalize, timeoutMs);

      for (const url of targets) {
        let conn;
        try {
          conn = this._getOrCreate(url);
        } catch {
          doneSet.add(url);
          continue;
        }
        conns.push(conn);
        conn
          .ensureConnected(Math.min(timeoutMs, 8000))
          .then(() => {
            if (finished) return;
            conn.subscribe(subId, filterList, {
              onEvent: (ev) => {
                if (finished || !ev || typeof ev.id !== 'string') return;
                if (seenIds.has(ev.id)) return;
                if (events.length >= maxEvents) return;
                const size = typeof ev.content === 'string' ? ev.content.length : 0;
                if (aggregateChars + size > maxAggregateChars) return;
                seenIds.add(ev.id);
                aggregateChars += size;
                events.push(ev);
              },
              onEose: () => {
                eoseSet.add(url);
                doneSet.add(url);
                conn.unsubscribe(subId);
                if (doneSet.size === targets.length) finalize();
              },
            });
          })
          .catch(() => {
            doneSet.add(url);
            if (doneSet.size === targets.length) finalize();
          });
      }

      if (doneSet.size === targets.length) finalize();
    });
  }

  /**
   * Opens a persistent live subscription across `relays` and returns an unsubscribe handle.
   */
  subscribeLive(relays, filters, { onEvent, onEose = null } = {}) {
    const targets = [...new Set(relays.map(normalizeSecureRelayUrl).filter(Boolean))];
    const filterList = Array.isArray(filters) ? filters : [filters];
    const subId = `live_${bytesToHex(randomBytes(6))}`;
    const conns = [];
    for (const url of targets) {
      const conn = this._getOrCreate(url);
      conns.push(conn);
      conn.subscribe(subId, filterList, { onEvent, onEose });
    }
    return () => {
      for (const c of conns) c.unsubscribe(subId);
    };
  }

  closeAll() {
    for (const conn of this.connections.values()) {
      conn.close();
    }
    this.connections.clear();
  }
}
