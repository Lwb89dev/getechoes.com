/**
 * Zero-dependency local Nostr WebSocket test relay (RFC 6455 over node:http).
 * Supports EVENT, REQ, CLOSE, OK, EOSE, addressable 30000..39999 replacement,
 * NIP-09 kind: 5 deletion, live subscriptions (for real NIP-46 bunker tests),
 * and fault injection (rejectAll, dropResponse, injectRawEvent) for security tests.
 *
 * STRICTLY TEST-ONLY — never imported by production bundles.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { getDTag, getTagValues } from '../echoes_nostr/event.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function matchesFilter(ev, filter) {
  if (!filter || typeof filter !== 'object') return true;
  if (Array.isArray(filter.ids) && !filter.ids.includes(ev.id)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(ev.pubkey)) return false;
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(ev.kind)) return false;
  if (typeof filter.since === 'number' && ev.created_at < filter.since) return false;
  if (typeof filter.until === 'number' && ev.created_at > filter.until) return false;
  for (const [k, vals] of Object.entries(filter)) {
    if (k.startsWith('#') && k.length === 2 && Array.isArray(vals)) {
      const tagName = k.slice(1);
      const evVals = getTagValues(ev, tagName);
      if (!vals.some((v) => evVals.includes(v))) return false;
    }
  }
  return true;
}

export class FakeNostrRelay {
  constructor({ rejectAll = false, respectNip09 = true, maxLimit = Infinity } = {}) {
    this.rejectAll = rejectAll;
    this.respectNip09 = respectNip09;
    this.maxLimit = maxLimit; // Silent per-REQ cap, like strfry's `max_limit`
    this.events = new Map(); // id -> event
    this.clients = new Set();
    this.server = null;
    this.port = 0;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}`;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('Echoes Fake Nostr Relay');
    });

    this.server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      const client = {
        socket,
        buffer: Buffer.alloc(0),
        subs: new Map(), // subId -> filters[]
        send: (arr) => {
          if (!socket.destroyed) socket.write(encodeWsFrame(JSON.stringify(arr)));
        },
      };
      this.clients.add(client);

      socket.on('data', (chunk) => {
        client.buffer = Buffer.concat([client.buffer, chunk]);
        this._drainFrames(client);
      });
      socket.on('close', () => this.clients.delete(client));
      socket.on('error', () => this.clients.delete(client));
    });

    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this.url;
  }

  _drainFrames(client) {
    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (client.buffer.length < 4) return;
        payloadLen = client.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.buffer.length < 10) return;
        payloadLen = Number(client.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (client.buffer.length < offset + maskLen + payloadLen) return;

      let payload = client.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = client.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      }
      client.buffer = client.buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        client.socket.end();
        return;
      }
      if (opcode === 0x9) {
        client.socket.write(encodeWsFrame(payload.toString('utf8'), 0xA));
        continue;
      }
      if (opcode === 0x1) {
        this._handleMessage(client, payload.toString('utf8'));
      }
    }
  }

  _storeEvent(ev) {
    // Ephemeral events (20000..29999) are broadcast but not persisted
    if (ev.kind >= 20000 && ev.kind < 30000) return;

    // Addressable events (30000..39999): replace older event with same (kind, pubkey, d)
    if (ev.kind >= 30000 && ev.kind < 40000) {
      const d = getDTag(ev) ?? '';
      for (const [id, existing] of this.events.entries()) {
        if (existing.kind === ev.kind && existing.pubkey === ev.pubkey && (getDTag(existing) ?? '') === d) {
          if (ev.created_at > existing.created_at || (ev.created_at === existing.created_at && ev.id < existing.id)) {
            this.events.delete(id);
          } else {
            return; // Keep newer existing event
          }
        }
      }
    }

    // NIP-09 deletion handling
    if (this.respectNip09 && ev.kind === 5) {
      for (const eId of getTagValues(ev, 'e')) {
        const target = this.events.get(eId);
        if (target && target.pubkey === ev.pubkey) this.events.delete(eId);
      }
      for (const aCoord of getTagValues(ev, 'a')) {
        const [kStr, pk, ...rest] = aCoord.split(':');
        const dVal = rest.join(':');
        if (pk === ev.pubkey) {
          for (const [id, existing] of this.events.entries()) {
            if (existing.kind === Number(kStr) && existing.pubkey === pk && (getDTag(existing) ?? '') === dVal) {
              if (existing.created_at <= ev.created_at) this.events.delete(id);
            }
          }
        }
      }
    }

    this.events.set(ev.id, ev);
  }

  /**
   * Fault injection helper: inserts an arbitrary (e.g., forged or malformed) event directly.
   */
  injectRawEvent(ev) {
    this.events.set(ev.id, ev);
  }

  _handleMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!Array.isArray(msg)) return;
    const [type] = msg;

    if (type === 'EVENT' && msg[1]) {
      const ev = msg[1];
      if (this.rejectAll) {
        client.send(['OK', ev.id || '', false, 'blocked: relay policy']);
        return;
      }
      this._storeEvent(ev);
      client.send(['OK', ev.id, true, '']);
      for (const c of this.clients) {
        for (const [subId, filters] of c.subs.entries()) {
          if (filters.some((f) => matchesFilter(ev, f))) {
            c.send(['EVENT', subId, ev]);
          }
        }
      }
    } else if (type === 'REQ' && typeof msg[1] === 'string') {
      const subId = msg[1];
      const filters = msg.slice(2);
      client.subs.set(subId, filters);
      const matched = [];
      for (const ev of this.events.values()) {
        if (filters.some((f) => matchesFilter(ev, f))) matched.push(ev);
      }
      matched.sort((a, b) => b.created_at - a.created_at);
      const limit = filters[0]?.limit;
      const toSend = matched.slice(0, Math.min(typeof limit === 'number' ? limit : Infinity, this.maxLimit));
      for (const ev of toSend) client.send(['EVENT', subId, ev]);
      client.send(['EOSE', subId]);
    } else if (type === 'CLOSE' && typeof msg[1] === 'string') {
      client.subs.delete(msg[1]);
    }
  }

  async stop() {
    for (const c of this.clients) {
      try { c.socket.destroy(); } catch { /* ignore */ }
    }
    this.clients.clear();
    if (this.server) {
      await new Promise((resolve) => this.server.close(resolve));
      this.server = null;
    }
  }
}
