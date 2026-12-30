/**
 * OpenStreetMap & Roadstr (`app.roadstr`) PWA map intent launcher.
 *
 * Matches upstream Astraea's `place_navigation.dart` RFC 3986 `geo:0,0?q=lat,lon(label)`
 * format and targets `app.roadstr` on Android PWAs/browsers via Android's `intent:` URI
 * with `S.browser_fallback_url` gracefully opening OpenStreetMap if Roadstr is absent
 * or does not accept browser-originated intents.
 */

export const ROADSTR_PACKAGE = 'app.roadstr';

function isValidCoords(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

/**
 * RFC 3986 percent-encoding matching Astraea `_encodePinLabel` (also encodes `()*!'`
 * so a raw `)` cannot terminate the geo label prematurely).
 */
export function encodeGeoPinLabel(rawLabel) {
  const trimmed = String(rawLabel || '').trim().slice(0, 120);
  if (!trimmed) return '';
  const bytes = new TextEncoder().encode(trimmed);
  let out = '';
  for (const b of bytes) {
    const unreserved =
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d ||
      b === 0x2e ||
      b === 0x5f ||
      b === 0x7e;
    out += unreserved ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

export function buildOsmUrl(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!isValidCoords(lat, lon)) return null;
  const latS = lat.toFixed(6);
  const lonS = lon.toFixed(6);
  return `https://www.openstreetmap.org/?mlat=${latS}&mlon=${lonS}#map=16/${latS}/${lonS}`;
}

export function buildGeoUri(latitude, longitude, label = '') {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!isValidCoords(lat, lon)) return null;
  const latS = lat.toFixed(6);
  const lonS = lon.toFixed(6);
  const encodedLabel = encodeGeoPinLabel(label);
  return encodedLabel
    ? `geo:0,0?q=${latS},${lonS}(${encodedLabel})`
    : `geo:0,0?q=${latS},${lonS}`;
}

/**
 * Android browser/PWA `intent:` URI targeting Roadstr (`app.roadstr`) with `geo:` scheme
 * and OpenStreetMap `S.browser_fallback_url`.
 */
export function buildRoadstrIntentUrl(latitude, longitude, label = '') {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!isValidCoords(lat, lon)) return null;
  const latS = lat.toFixed(6);
  const lonS = lon.toFixed(6);
  const encodedLabel = encodeGeoPinLabel(label);
  const queryPart = encodedLabel ? `0,0?q=${latS},${lonS}(${encodedLabel})` : `0,0?q=${latS},${lonS}`;
  const osmFallback = buildOsmUrl(lat, lon);
  return (
    `intent:${queryPart}#Intent;` +
    `scheme=geo;` +
    `action=android.intent.action.VIEW;` +
    `package=${ROADSTR_PACKAGE};` +
    `S.browser_fallback_url=${encodeURIComponent(osmFallback)};` +
    `end`
  );
}

export function isAndroidBrowser(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  return /Android/i.test(String(ua || ''));
}

export function resolvePlaceAction(place, { userAgent } = {}) {
  if (!place) return null;
  const label = place.name || place.displayName || '';
  const osmUrl = buildOsmUrl(place.latitude, place.longitude);
  const geoUri = buildGeoUri(place.latitude, place.longitude, label);
  const roadstrIntentUrl = buildRoadstrIntentUrl(place.latitude, place.longitude, label);
  if (!osmUrl || !geoUri || !roadstrIntentUrl) return null;
  const android = isAndroidBrowser(userAgent);
  return {
    primaryHref: android ? roadstrIntentUrl : osmUrl,
    isAndroid: android,
    roadstrIntentUrl,
    geoUri,
    osmUrl,
  };
}
