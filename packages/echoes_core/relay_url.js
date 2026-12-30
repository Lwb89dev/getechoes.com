/**
 * Hardened Nostr relay URL validation & normalization.
 * Ports Kairos's security hardening (`lib/utils/relay_url.dart`):
 * - Allows `wss://` on any valid host.
 * - Allows `ws://` ONLY on private/loopback/LAN hosts (`localhost`, `.localhost`,
 *   `.local`, RFC 1918, 127/8, 0/8, 100.64/10, 169.254/16, fc00::/7, fe80::/10,
 *   IPv4-mapped/compatible/NAT64 IPv6, and legacy inet_aton hex/octal/integer IPv4).
 * - Rejects control chars, userinfo, fragments, invalid ports, and >2048 chars.
 */

export const MAX_RELAY_URL_LENGTH = 2048;

function parseLegacyIpv4(host) {
  if (!host || host.includes(':')) return null;
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const p of parts) {
    if (p.length === 0) return null;
    let val;
    if (/^0[xX][0-9a-fA-F]+$/.test(p)) {
      val = parseInt(p, 16);
    } else if (/^0[0-7]+$/.test(p)) {
      val = parseInt(p, 8);
    } else if (/^\d+$/.test(p)) {
      val = parseInt(p, 10);
    } else {
      return null;
    }
    if (!Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }
  let ip = 0;
  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    ip = nums[0] >>> 0;
  } else if (nums.length === 2) {
    if (nums[0] > 255 || nums[1] > 0xffffff) return null;
    ip = ((nums[0] << 24) | nums[1]) >>> 0;
  } else if (nums.length === 3) {
    if (nums[0] > 255 || nums[1] > 255 || nums[2] > 0xffff) return null;
    ip = ((nums[0] << 24) | (nums[1] << 16) | nums[2]) >>> 0;
  } else {
    if (nums.some((n) => n > 255)) return null;
    ip = ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
  }
  return [
    (ip >>> 24) & 0xff,
    (ip >>> 16) & 0xff,
    (ip >>> 8) & 0xff,
    ip & 0xff,
  ];
}

function isPrivateIpv4Octets([a, b]) {
  if (a === 10) return true;                          // 10.0.0.0/8
  if (a === 127) return true;                         // 127.0.0.0/8 loopback
  if (a === 0) return true;                           // 0.0.0.0/8
  if (a === 169 && b === 254) return true;            // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16.0.0/12
  if (a === 192 && b === 168) return true;            // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true;  // 100.64.0.0/10 CGNAT (Tailscale)
  return false;
}

function parseIpv6ToGroups(raw) {
  let host = raw;
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
  if (!host.includes(':')) return null;

  // Handle embedded IPv4 suffix like ::ffff:192.168.1.1
  const lastColon = host.lastIndexOf(':');
  const tail = host.slice(lastColon + 1);
  let ipv4Groups = null;
  if (tail.includes('.')) {
    const octets = parseLegacyIpv4(tail);
    if (!octets) return null;
    ipv4Groups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    host = host.slice(0, lastColon);
  }

  const halves = host.split('::');
  if (halves.length > 2) return null;
  const parseSide = (s) => {
    if (!s) return [];
    return s.split(':').map((g) => {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return NaN;
      return parseInt(g, 16);
    });
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return null;

  const targetLen = ipv4Groups ? 6 : 8;
  let groups;
  if (halves.length === 2) {
    const missing = targetLen - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    if (left.length !== targetLen) return null;
    groups = left;
  }
  if (ipv4Groups) groups = [...groups, ...ipv4Groups];
  return groups;
}

export function isPrivateOrLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  let host = rawHost.trim().toLowerCase();
  if (!host) return false;
  // Strip trailing DNS root dots
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return false;

  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }

  const ipv4 = parseLegacyIpv4(host);
  if (ipv4) {
    return isPrivateIpv4Octets(ipv4);
  }

  const ipv6 = parseIpv6ToGroups(host);
  if (ipv6) {
    // :: or ::1
    const allZero = ipv6.every((g) => g === 0);
    const loopback = ipv6.slice(0, 7).every((g) => g === 0) && ipv6[7] === 1;
    if (allZero || loopback) return true;
    // fc00::/7 ULA
    if ((ipv6[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 link-local
    if ((ipv6[0] & 0xffc0) === 0xfe80) return true;
    // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or NAT64 64:ff9b::/96
    const isMapped = ipv6.slice(0, 5).every((g) => g === 0) && ipv6[5] === 0xffff;
    const isCompat = ipv6.slice(0, 6).every((g) => g === 0) && (ipv6[6] !== 0 || ipv6[7] > 1);
    const isNat64 = ipv6[0] === 0x0064 && ipv6[1] === 0xff9b && ipv6.slice(2, 6).every((g) => g === 0);
    if (isMapped || isCompat || isNat64) {
      const embedded = [
        (ipv6[6] >>> 8) & 0xff,
        ipv6[6] & 0xff,
        (ipv6[7] >>> 8) & 0xff,
        ipv6[7] & 0xff,
      ];
      return isPrivateIpv4Octets(embedded);
    }
    return false;
  }

  return false;
}

/**
 * Normalizes and validates a relay URL. Returns normalized URL string or null if invalid/unsafe.
 */
export function normalizeSecureRelayUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RELAY_URL_LENGTH) return null;
  // Reject ASCII control characters (including NUL, CR, LF, tabs) and whitespace inside URL
  if (/[\u0000-\u0020\u007f]/.test(trimmed)) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'wss:' && scheme !== 'ws:') return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (!parsed.hostname) return null;

  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }

  if (scheme === 'ws:' && !isPrivateOrLoopbackHost(parsed.hostname)) {
    return null;
  }

  // Strip trailing slash on bare root path; preserve non-root path without trailing slash
  let path = parsed.pathname || '';
  if (path === '/') path = '';
  else path = path.replace(/\/+$/, '');

  const portPart = parsed.port ? `:${parsed.port}` : '';
  return `${scheme}//${parsed.hostname.toLowerCase()}${portPart}${path}${parsed.search}`;
}

export function sanitizeRelayList(urls, maxRelays = 12) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(urls) ? urls : []) {
    const norm = normalizeSecureRelayUrl(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
      if (out.length >= maxRelays) break;
    }
  }
  return out;
}

export function requireHttpsUrl(raw, maxLen = 2048) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || /[\u0000-\u0020\u007f]/.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    if (!u.hostname) return null;
    return u.toString();
  } catch {
    return null;
  }
}
