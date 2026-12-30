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
export const DEFAULT_MAX_RELAYS = 48;
export const DEFAULT_MAX_BUFFERED_EVENTS = 2500;
export const DEFAULT_MAX_AGGREGATE_CHARS = 16 * 1024 * 1024;
export const DEFAULT_MAX_PAGES = 40;
export const DEFAULT_MAX_RAW_EVENTS_PER_RELAY = 20_000;
export const DEFAULT_PAGINATION_DEADLINE_MS = 45_000;

function isSameEvent(a, b) {
  return (
    a.sig === b.sig &&
    a.pubkey === b.pubkey &&
    a.kind === b.kind &&
    a.created_at === b.created_at &&
    a.content === b.content &&
    JSON.stringify(a.tags) === JSON.stringify(b.tags)
  );
}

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
        // Notify one-shot fetch subscriptions that this relay dropped
        for (const [subId, sub] of [...this.subscriptions.entries()]) {
          if (sub.onClosed) {
            this.subscriptions.delete(subId);
            sub.onClosed(this.url, 'disconnected');
          }
        }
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
        } else if (type === 'CLOSED' && typeof msg[1] === 'string') {
          const sub = this.subscriptions.get(msg[1]);
          if (sub) {
            this.subscriptions.delete(msg[1]);
            if (sub.onClosed) sub.onClosed(this.url, typeof msg[2] === 'string' ? msg[2] : '');
          }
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

  subscribe(subId, filters, { onEvent, onEose, onClosed = null }) {
    this.subscriptions.set(subId, { filters, onEvent, onEose, onClosed });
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
   * - `mode: 'all'`: succeeds only if EVERY relay returns OK=true.
   * - `mode: 'any'` (default): succeeds if at least one relay returns OK=true. `SyncEngine` can
   *   send the event to the relays in `failed` later; `unreachable` marks those without an answer.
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
          return { url, accepted: false, reason: err?.message || 'publish failed', unreachable: true };
        }
      })
    );

    const accepted = results.filter((r) => r.accepted).map((r) => r.url);
    const failed = results.filter((r) => !r.accepted);

    const ok = mode === 'all' ? accepted.length === targets.length : accepted.length > 0;
    return {
      ok,
      event,
      eventId: event.id,
      accepted,
      total: targets.length,
      failed,
    };
  }

  /**
   * Bounded one-shot REQ across explicit `relays`, resolving when every relay
   * sends EOSE (or disconnects/times out). Enforces event count and total byte caps.
   * Relays silently cap a single REQ (commonly 500 events): use `fetchAllEvents`
   * when the complete history is needed.
   * `accept(event)` may return false to discard an event before it is buffered.
   */
  async fetchEvents(
    relays,
    filters,
    {
      timeoutMs = DEFAULT_EOSE_TIMEOUT_MS,
      maxEvents = DEFAULT_MAX_BUFFERED_EVENTS,
      maxAggregateChars = DEFAULT_MAX_AGGREGATE_CHARS,
      accept = null,
    } = {}
  ) {
    const targets = [...new Set(relays.map(normalizeSecureRelayUrl).filter(Boolean))];
    if (targets.length === 0) {
      return { events: [], eoseRelays: [], closedRelays: [], timedOutRelays: [], perRelayStats: {}, allEose: true };
    }

    const filterList = Array.isArray(filters) ? filters : [filters];
    const subId = `req_${bytesToHex(randomBytes(6))}`;
    const events = [];
    const seenIds = new Set();
    let aggregateChars = 0;
    const eoseSet = new Set();
    const closedSet = new Set();
    const doneSet = new Set();
    const perRelayStats = Object.fromEntries(
      targets.map((u) => [u, { status: 'pending', eventCount: 0, reason: null }])
    );

    return new Promise((resolve) => {
      let finished = false;
      const conns = [];

      const finalize = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        for (const c of conns) c.unsubscribe(subId);
        for (const u of targets) {
          if (perRelayStats[u].status === 'pending') {
            perRelayStats[u].status = 'timeout';
          }
        }
        const eoseRelays = [...eoseSet];
        const closedRelays = [...closedSet];
        const timedOutRelays = targets.filter((u) => !eoseSet.has(u) && !closedSet.has(u));
        resolve({
          events,
          eoseRelays,
          closedRelays,
          timedOutRelays,
          perRelayStats,
          allEose: eoseRelays.length === targets.length,
        });
      };

      const timer = setTimeout(finalize, timeoutMs);

      for (const url of targets) {
        let conn;
        try {
          conn = this._getOrCreate(url);
        } catch (err) {
          perRelayStats[url].status = 'error';
          perRelayStats[url].reason = err?.message || 'pool_limit';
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
                perRelayStats[url].eventCount += 1;
                if (seenIds.has(ev.id)) return;
                if (accept && !accept(ev)) return;
                if (events.length >= maxEvents) return;
                const size = typeof ev.content === 'string' ? ev.content.length : 0;
                if (aggregateChars + size > maxAggregateChars) return;
                seenIds.add(ev.id);
                aggregateChars += size;
                events.push(ev);
              },
              onEose: () => {
                perRelayStats[url].status = 'eose';
                eoseSet.add(url);
                doneSet.add(url);
                conn.unsubscribe(subId);
                if (doneSet.size === targets.length) finalize();
              },
              onClosed: (_u, reason) => {
                perRelayStats[url].status = 'closed';
                perRelayStats[url].reason = reason || null;
                closedSet.add(url);
                doneSet.add(url);
                if (doneSet.size === targets.length) finalize();
              },
            });
          })
          .catch((err) => {
            perRelayStats[url].status = 'error';
            perRelayStats[url].reason = err?.message || 'connect_failed';
            doneSet.add(url);
            if (doneSet.size === targets.length) finalize();
          });
      }

      if (doneSet.size === targets.length) finalize();
    });
  }

  /**
   * Fetches the complete result set of a single `filter` by paging each relay
   * independently backwards in time with `until`, because relays cap how many
   * events one REQ returns without signalling the truncation.
   *
   * - `keep(event)` selects which events are buffered; the rest only move the cursor.
   * - `eventsByRelay` lists what each relay sent. Signatures are not verified here, so copies
   *   that differ under one id are all kept: a relay cannot hide an event by forging its id.
   * - One relay may fill at most half of `maxEvents` / `maxAggregateChars` when several are asked.
   * - A relay that answers its first page but fails later is listed in
   *   `incompleteRelays`; events already received from it are still returned.
   * - `truncated` is true when a local safety bound stopped the fetch early.
   */
  async fetchAllEvents(
    relays,
    filter,
    {
      timeoutMs = DEFAULT_EOSE_TIMEOUT_MS,
      deadlineMs = DEFAULT_PAGINATION_DEADLINE_MS,
      maxEvents = DEFAULT_MAX_BUFFERED_EVENTS,
      maxAggregateChars = DEFAULT_MAX_AGGREGATE_CHARS,
      maxPages = DEFAULT_MAX_PAGES,
      maxRawEventsPerRelay = DEFAULT_MAX_RAW_EVENTS_PER_RELAY,
      keep = null,
    } = {}
  ) {
    const targets = [...new Set(relays.map(normalizeSecureRelayUrl).filter(Boolean))];
    const deadline = Date.now() + deadlineMs;
    const events = [];
    const keptById = new Map(); // id -> differing copies
    const eventsByRelay = {};
    const rawIds = new Set();
    const share = targets.length > 1 ? 2 : 1;
    let aggregateChars = 0;
    let truncated = false;
    const perRelayStats = {};
    const eoseRelays = [];
    const closedRelays = [];
    const timedOutRelays = [];
    const incompleteRelays = [];

    const matches = (ev, until) =>
      Number.isInteger(ev.created_at) &&
      (until === null || ev.created_at <= until) &&
      (!filter.kinds || filter.kinds.includes(ev.kind)) &&
      (!filter.authors || filter.authors.includes(ev.pubkey));

    const fetchRelay = async (url) => {
      const relayIds = new Set();
      const relayEvents = [];
      eventsByRelay[url] = relayEvents;
      let relayAdded = 0;
      let relayChars = 0;
      let until = Number.isInteger(filter.until) ? filter.until : null;
      let largestPage = 0;
      let firstStat = null;
      let failure = null;
      let complete = false;

      for (let page = 0; page < maxPages; page++) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          failure = 'deadline';
          break;
        }
        const pageIds = new Set();
        let fresh = 0;
        let oldest = null;
        let overLimit = false;
        const res = await this.fetchEvents(
          [url],
          [until === null ? filter : { ...filter, until }],
          {
            timeoutMs: Math.min(timeoutMs, remainingMs),
            accept: (ev) => {
              // Relay output is untrusted: only matching events may move the cursor
              if (!matches(ev, until) || pageIds.has(ev.id)) return false;
              const firstFromRelay = !relayIds.has(ev.id);
              if (firstFromRelay) {
                if (relayIds.size >= maxRawEventsPerRelay) {
                  overLimit = true;
                  return false;
                }
                relayIds.add(ev.id);
                fresh++;
              }
              pageIds.add(ev.id);
              if (oldest === null || ev.created_at < oldest) oldest = ev.created_at;
              rawIds.add(ev.id);
              if (!firstFromRelay || (keep && !keep(ev))) return false;
              const copies = keptById.get(ev.id);
              const same = copies?.find((kept) => isSameEvent(kept, ev));
              if (same) {
                relayEvents.push(same);
                return false;
              }
              const size = typeof ev.content === 'string' ? ev.content.length : 0;
              if (
                events.length >= maxEvents ||
                aggregateChars + size > maxAggregateChars ||
                relayAdded >= maxEvents / share ||
                relayChars + size > maxAggregateChars / share
              ) {
                truncated = true;
                return false;
              }
              if (copies) copies.push(ev);
              else keptById.set(ev.id, [ev]);
              aggregateChars += size;
              relayChars += size;
              relayAdded++;
              relayEvents.push(ev);
              events.push(ev);
              return false; // Already buffered above, across pages and relays
            },
          }
        );
        const stat = res.perRelayStats[url];
        if (page === 0) firstStat = stat;
        if (stat.status !== 'eose') {
          failure = stat.reason || stat.status;
          break;
        }
        if (overLimit) {
          truncated = true;
          failure = 'event_limit';
          break;
        }
        if (pageIds.size === 0) {
          complete = true;
          break;
        }
        if (fresh === 0) {
          // Only already-seen events at the cursor. A page smaller than one this relay
          // sent before was not capped, so nothing older is left.
          if (pageIds.size < largestPage) {
            complete = true;
            break;
          }
          until = oldest - 1;
          if (until < 0) {
            complete = true;
            break;
          }
        } else {
          until = oldest; // Inclusive: more events may share the oldest second
        }
        largestPage = Math.max(largestPage, pageIds.size);
      }

      const status = firstStat?.status || 'timeout';
      if (status === 'eose') {
        eoseRelays.push(url);
        if (!complete) incompleteRelays.push(url);
      } else if (status === 'closed') {
        closedRelays.push(url);
      } else {
        timedOutRelays.push(url);
      }
      perRelayStats[url] = {
        status,
        eventCount: relayIds.size,
        reason: complete ? null : failure || 'page_limit',
      };
    };

    await Promise.all(targets.map(fetchRelay));

    return {
      events,
      eventsByRelay,
      rawCount: rawIds.size,
      eoseRelays,
      closedRelays,
      timedOutRelays,
      incompleteRelays,
      truncated,
      perRelayStats,
      allEose: eoseRelays.length === targets.length && incompleteRelays.length === 0,
    };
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
