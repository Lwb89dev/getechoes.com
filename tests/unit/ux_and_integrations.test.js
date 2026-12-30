import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOSTR_PROFILE_CLIENTS,
  DEFAULT_PROFILE_CLIENT_ID,
  buildProfileUrl,
  buildGeoUri,
  buildRoadstrIntentUrl,
  resolvePlaceAction,
  deriveOriginsFromRootDomain,
} from '../../packages/echoes_core/index.js';
import { TASK_COLORS, NOTE_COLORS, computeCardSurfaceStyle, contrastRatio } from '../../packages/echoes_design/colors.js';
import { npubEncode } from '../../packages/echoes_crypto/index.js';

test('Nostr profile client URL builder prioritizes Fire Wisp (hex) first, Amethyst #/p/npub, Primal last, and blocks unsafe templates', () => {
  const pubHex = 'a'.repeat(64);
  const npub = npubEncode(pubHex);
  const ids = NOSTR_PROFILE_CLIENTS.map((c) => c.id);
  for (const required of ['firewisp', 'nostrich', 'amethyst', 'njump', 'jumble', 'coracle', 'snort', 'iris', 'nostrudel', 'yakihonne', 'primal', 'custom']) {
    assert.ok(ids.includes(required), `Missing client ${required}`);
  }
  assert.equal(DEFAULT_PROFILE_CLIENT_ID, 'firewisp');
  assert.equal(NOSTR_PROFILE_CLIENTS[0].id, 'firewisp');
  assert.equal(NOSTR_PROFILE_CLIENTS[NOSTR_PROFILE_CLIENTS.length - 2].id, 'primal');
  assert.equal(NOSTR_PROFILE_CLIENTS[NOSTR_PROFILE_CLIENTS.length - 1].id, 'custom');

  // Fire Wisp uses 64-char lowercase hex pubkey at https://firewisp.de/p/{pubkey}
  assert.equal(buildProfileUrl('firewisp', npub), `https://firewisp.de/p/${pubHex}`);
  assert.equal(buildProfileUrl('firewisp', pubHex), `https://firewisp.de/p/${pubHex}`);
  // Amethyst uses hash route https://app.amethyst.social/#/p/{npub}
  assert.equal(buildProfileUrl('amethyst', npub), `https://app.amethyst.social/#/p/${npub}`);
  assert.equal(buildProfileUrl('amethyst', pubHex), `https://app.amethyst.social/#/p/${npub}`);
  assert.equal(buildProfileUrl('nostrich', npub), `https://nostrich.org/p/${npub}`);
  assert.equal(buildProfileUrl('primal', npub), `https://primal.net/p/${npub}`);
  assert.equal(buildProfileUrl('custom', npub, 'https://custom.nostr.example/u/{npub}'), `https://custom.nostr.example/u/${npub}`);
  assert.equal(buildProfileUrl('custom', npub, 'https://custom.nostr.example/p/{pubkey}'), `https://custom.nostr.example/p/${pubHex}`);
  assert.equal(buildProfileUrl('custom', npub, 'javascript:alert(1)/{npub}'), null);
  assert.equal(buildProfileUrl('firewisp', 'not-an-npub'), null);
});

test('Ecosystem domain config derives getechoes.com origins including future Nostr Mail slot', () => {
  const origins = deriveOriginsFromRootDomain('getechoes.com');
  assert.equal(origins.portal, 'https://getechoes.com');
  assert.equal(origins.calendar, 'https://calendar.getechoes.com');
  assert.equal(origins.tasks, 'https://tasks.getechoes.com');
  assert.equal(origins.notes, 'https://notes.getechoes.com');
  assert.equal(origins.mail, 'https://mail.getechoes.com');
});

test('Roadstr PWA intent URI matches Astraea geo: contract with OpenStreetMap fallback', () => {
  const geo = buildGeoUri(41.9028, 12.4964, 'Rome (Centro)');
  assert.equal(geo, 'geo:0,0?q=41.902800,12.496400(Rome%20%28Centro%29)');

  const intent = buildRoadstrIntentUrl(41.9028, 12.4964, 'Rome');
  assert.ok(intent.startsWith('intent:0,0?q=41.902800,12.496400(Rome)#Intent;'));
  assert.ok(intent.includes('scheme=geo;'));
  assert.ok(intent.includes('package=app.roadstr;'));
  assert.ok(intent.includes('S.browser_fallback_url=https%3A%2F%2Fwww.openstreetmap.org'));

  const androidAction = resolvePlaceAction({ latitude: 41.9028, longitude: 12.4964, name: 'Rome' }, { userAgent: 'Mozilla/5.0 (Linux; Android 14)' });
  assert.equal(androidAction.isAndroid, true);
  assert.ok(androidAction.primaryHref.startsWith('intent:'));

  const desktopAction = resolvePlaceAction({ latitude: 41.9028, longitude: 12.4964, name: 'Rome' }, { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
  assert.equal(desktopAction.isAndroid, false);
  assert.ok(desktopAction.primaryHref.startsWith('https://www.openstreetmap.org/'));
});

test('Vibrant stained-glass colors preserve saturation in dark mode while clearing WCAG AA >= 4.5:1', () => {
  for (const c of [...Object.values(TASK_COLORS), ...Object.values(NOTE_COLORS)]) {
    const st = computeCardSurfaceStyle(c.hex, true);
    assert.equal(st.baseHex, c.hex, `Swatch ${c.name} should stay vivid, not muddied`);
    assert.ok(contrastRatio(st.baseHex, st.color) >= 4.5, `Foreground contrast failed for ${c.name}`);
    assert.ok(contrastRatio(st.baseHex, st.mutedColor) >= 4.5, `Muted contrast failed for ${c.name}`);
  }
});
