/**
 * Shared Echoes Web Application Shell:
 * - Consistent desktop & mobile chrome across Calendar, Tasks, and Notes
 * - Configurable origin-safe Application Switcher (zero credentials in URLs)
 * - Unified Signer Authentication Modal (NIP-07 with NIP-44 probe + NIP-46 bunker:// & nostrconnect:// QR)
 * - Account Menu separating Switch Account / Lock Workspace / Disconnect Signer / Delete Local Data
 * - Command Palette (Ctrl/Cmd+K) & Keyboard Shortcut Reference
 * - Toast / Reminder Banner stack & Non-disruptive PWA Update prompt
 */

import {
  el,
  clearNode,
  sanitizeDisplayLabel,
  truncatePubkey,
  NOSTR_PROFILE_CLIENTS,
  DEFAULT_PROFILE_CLIENT_ID,
  buildProfileUrl,
} from '../echoes_core/index.js';
import { createQrSvgElement, npubEncode } from '../echoes_crypto/index.js';
import {
  detectNip07Extension,
  Nip07Signer,
  Nip46Signer,
  APP_MINIMAL_PERMS,
  restoreSavedSigner,
} from '../echoes_signer/index.js';

let syncSvgSeq = 0;

/**
 * Builds a colorful, CSP-safe inline SVG sync emblem that morphs smoothly into
 * a luminous orbital aurora ring while syncing and springs back when done.
 */
export function createMorphSyncIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const uid = `esync_${++syncSvgSeq}`;
  const svgNode = (tag, attrs = {}) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };

  const svg = svgNode('svg', {
    viewBox: '0 0 24 24',
    class: 'sync-morph-svg',
    'aria-hidden': 'true',
    focusable: 'false',
  });

  const defs = svgNode('defs');
  const gradA = svgNode('linearGradient', { id: `${uid}_a`, x1: '0%', y1: '0%', x2: '100%', y2: '100%' });
  gradA.append(
    svgNode('stop', { offset: '0%', 'stop-color': '#A67BFF' }),
    svgNode('stop', { offset: '55%', 'stop-color': '#FF5C8D' }),
    svgNode('stop', { offset: '100%', 'stop-color': '#F7931A' })
  );
  const gradB = svgNode('linearGradient', { id: `${uid}_b`, x1: '100%', y1: '0%', x2: '0%', y2: '100%' });
  gradB.append(
    svgNode('stop', { offset: '0%', 'stop-color': '#56E8B8' }),
    svgNode('stop', { offset: '55%', 'stop-color': '#6BA4FF' }),
    svgNode('stop', { offset: '100%', 'stop-color': '#B588FF' })
  );
  defs.append(gradA, gradB);
  svg.appendChild(defs);

  // Subtle expanding aurora halo (active during sync + completion ripple)
  svg.appendChild(
    svgNode('circle', {
      cx: 12,
      cy: 12,
      r: 10.2,
      class: 'sync-morph-halo',
      stroke: `url(#${uid}_b)`,
      'stroke-dasharray': '10 14',
    })
  );

  // Dual opposing morphing orbital arcs
  const ring = svgNode('g', { class: 'sync-morph-ring' });
  ring.append(
    svgNode('circle', {
      cx: 12,
      cy: 12,
      r: 8,
      class: 'sync-morph-arc sync-morph-arc-a',
      stroke: `url(#${uid}_a)`,
    }),
    svgNode('circle', {
      cx: 12,
      cy: 12,
      r: 8,
      class: 'sync-morph-arc sync-morph-arc-b',
      stroke: `url(#${uid}_b)`,
    })
  );
  svg.appendChild(ring);

  // Center luminous energy core
  svg.appendChild(
    svgNode('circle', {
      cx: 12,
      cy: 12,
      r: 2.35,
      class: 'sync-morph-core',
      fill: `url(#${uid}_a)`,
    })
  );

  return svg;
}

/**
 * Applies smooth morphing state transitions (`syncing` -> `done` spring settle -> `idle`)
 * to any button containing a `createMorphSyncIcon()`.
 */
export function setSyncButtonVisualState(buttonEl, state) {
  if (!buttonEl) return;
  const wasSyncing = buttonEl.classList.contains('is-syncing');
  buttonEl.classList.toggle('is-syncing', state === 'syncing');
  buttonEl.classList.toggle('is-sync-err', state === 'error');
  if (state === 'done' || (wasSyncing && state === 'idle')) {
    buttonEl.classList.remove('is-sync-done');
    void buttonEl.offsetWidth;
    buttonEl.classList.add('is-sync-done');
    clearTimeout(buttonEl._syncDoneTimer);
    buttonEl._syncDoneTimer = setTimeout(() => {
      buttonEl.classList.remove('is-sync-done');
    }, 680);
  }
}

/**
 * Attaches a seamless springy sliding pill indicator to any `.spring-pill-group`
 * container (used by `.app-switcher` and Calendar `.view-tabs`).
 */
export function attachSpringPillSlider(container, itemSelector, activeClass) {
  if (!container) return { sync: () => {}, moveTo: () => {} };
  container.classList.add('spring-pill-group');
  let indicator = container.querySelector('.spring-pill-indicator');
  if (!indicator) {
    indicator = el('span', { class: 'spring-pill-indicator', 'aria-hidden': 'true' });
    container.prepend(indicator);
  }

  const moveTo = (targetEl, { instant = false } = {}) => {
    if (!targetEl) return;
    const prevTransition = indicator.style.transition;
    if (instant) indicator.style.transition = 'none';
    const left = targetEl.offsetLeft;
    const width = targetEl.offsetWidth;
    if (width > 0) {
      indicator.style.width = `${width}px`;
      indicator.style.transform = `translate3d(${left}px, 0, 0)`;
      indicator.style.opacity = '1';
    }
    if (instant) {
      void indicator.offsetWidth;
      indicator.style.transition = prevTransition;
    }
  };

  const sync = (instant = false) => {
    const active = container.querySelector(`${itemSelector}.${activeClass}`);
    if (active) moveTo(active, { instant });
  };

  requestAnimationFrame(() => sync(true));
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => sync(true));
    ro.observe(container);
  }
  return { sync, moveTo };
}

export function showModal({ title, body, footer = [], onClose = null, wide = false }) {
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onEsc);
    if (onClose) onClose();
  };
  const onEsc = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onEsc);

  const dialog = el(
    'div',
    {
      class: 'modal-dialog glass-pane',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': title,
      style: wide ? { width: 'min(720px, 100%)' } : null,
      onClick: (e) => e.stopPropagation(),
    },
    el(
      'div',
      { class: 'modal-header' },
      el('h2', { class: 'echoes-heading', style: { fontSize: '1.25rem' } }, title),
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close dialog', onClick: close }, '✕')
    ),
    body,
    footer.length ? el('div', { class: 'modal-footer' }, ...footer) : null
  );

  const backdrop = el('div', { class: 'modal-backdrop', onClick: close }, dialog);
  document.body.appendChild(backdrop);
  // Move focus into dialog for keyboard/screen-reader accessibility
  const firstFocus = dialog.querySelector('input, button, select, textarea, [tabindex]');
  if (firstFocus) firstFocus.focus();
  return { close, dialog, backdrop };
}

export class ToastHost {
  constructor() {
    this.container = el('div', { class: 'banner-stack', 'aria-live': 'polite', role: 'status' });
    document.body.appendChild(this.container);
  }

  show(message, { tone = 'info', actionLabel = null, onAction = null, durationMs = 5000 } = {}) {
    const borderColor =
      tone === 'error'
        ? 'var(--semantic-error)'
        : tone === 'success'
        ? 'var(--semantic-success)'
        : tone === 'warn'
        ? 'var(--semantic-warning)'
        : 'var(--glass-border)';

    const toast = el(
      'div',
      { class: 'toast glass-pane', style: { borderColor } },
      el('span', null, message),
      el(
        'div',
        { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
        actionLabel && onAction
          ? el(
              'button',
              {
                type: 'button',
                class: 'btn btn-tonal',
                style: { minHeight: '32px', padding: '4px 10px' },
                onClick: () => {
                  onAction();
                  toast.remove();
                },
              },
              actionLabel
            )
          : null,
        el(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            style: { width: '30px', height: '30px', minWidth: '30px' },
            'aria-label': 'Dismiss notification',
            onClick: () => toast.remove(),
          },
          '✕'
        )
      )
    );
    this.container.appendChild(toast);
    if (durationMs > 0) {
      setTimeout(() => toast.remove(), durationMs);
    }
    return () => toast.remove();
  }
}

const SIGN_IN_AGAIN_CODES = new Set(['SESSION_EXPIRED', 'MISSING_NIP44', 'INCOMPLETE_EXTENSION']);

/**
 * Restores the saved signer session and, instead of failing silently, tells the user why
 * sync is off with a persistent notice offering Retry (or Sign in when retrying cannot help).
 * The returned `restore()` resolves to whether a signer is connected.
 */
export function createSessionRestorer({ sessionStore, signerManager, appId, toast, logger = null, onRestored, onSignIn }) {
  let running = null;
  let dismissNotice = null;
  const clearNotice = () => {
    dismissNotice?.();
    dismissNotice = null;
  };
  signerManager.onChange((state) => {
    if (state.isConnected) clearNotice();
  });

  const attempt = async () => {
    clearNotice();
    try {
      const restored = await restoreSavedSigner({
        sessionStore,
        signerManager,
        perms: APP_MINIMAL_PERMS[appId] || APP_MINIMAL_PERMS.portal,
      });
      if (!restored) return false;
      await onRestored(restored);
      return true;
    } catch (err) {
      logger?.warn('signer', 'Saved signer session could not be restored', { code: err?.code || 'unknown' });
      if (signerManager.getState().isConnected) return true;
      const signInAgain = SIGN_IN_AGAIN_CODES.has(err?.code);
      dismissNotice = toast.show(`Sync is off: ${err?.message || 'your signer could not be reached.'}`, {
        tone: 'warn',
        actionLabel: signInAgain ? 'Sign in' : 'Retry',
        onAction: () => (signInAgain ? onSignIn() : restore()),
        durationMs: 0,
      });
      return false;
    }
  };

  const restore = () => {
    if (signerManager.getState().isConnected) return Promise.resolve(true);
    running ??= attempt().finally(() => {
      running = null;
    });
    return running;
  };
  return { restore };
}

/**
 * Unified NIP-07 + NIP-46 Signer Connection Modal.
 * Strictly prohibits raw nsec/hex private key login.
 */
export function openSignerModal({
  appId,
  appName,
  signerManager,
  defaultBunkerRelays = ['wss://relay.nsec.app', 'wss://nos.lol'],
  profileClientId = DEFAULT_PROFILE_CLIENT_ID,
  customProfileTemplate = '',
  onProfileClientChange = null,
  onConnected,
  onToast,
}) {
  const caps = detectNip07Extension();
  const perms = APP_MINIMAL_PERMS[appId] || APP_MINIMAL_PERMS.portal;
  const statusEl = el('div', { style: { fontSize: '0.88rem', color: 'var(--text-secondary)' } });
  let activeConnectFlow = null;
  let chosenClientId = profileClientId || DEFAULT_PROFILE_CLIENT_ID;
  let chosenCustomTpl = customProfileTemplate || '';

  const setStatus = (msg, isError = false) => {
    statusEl.textContent = msg;
    statusEl.style.color = isError ? 'var(--semantic-error)' : 'var(--text-secondary)';
  };

  // Profile Webapp preference picker during setup
  const clientSelect = el(
    'select',
    { class: 'select', 'aria-label': 'Preferred Nostr web client for profile links' },
    ...NOSTR_PROFILE_CLIENTS.map((c) =>
      el('option', { value: c.id, selected: c.id === chosenClientId }, c.label)
    )
  );
  const customTplInput = el('input', {
    type: 'url',
    class: 'input',
    value: chosenCustomTpl,
    placeholder: 'https://your-client.example/p/{npub}',
    style: { display: chosenClientId === 'custom' ? 'block' : 'none', marginTop: '6px' },
  });
  const notifyClientPref = () => {
    chosenClientId = clientSelect.value;
    chosenCustomTpl = customTplInput.value.trim();
    customTplInput.style.display = chosenClientId === 'custom' ? 'block' : 'none';
    onProfileClientChange?.({ profileClientId: chosenClientId, customProfileTemplate: chosenCustomTpl });
  };
  clientSelect.addEventListener('change', notifyClientPref);
  customTplInput.addEventListener('input', notifyClientPref);

  // --- Tab 1: NIP-07 ---
  const nip07Badge = !caps.available
    ? 'No browser extension detected'
    : !caps.nip44Encrypt || !caps.nip44Decrypt
    ? 'Extension detected, but missing mandatory NIP-44 support — use NIP-46 below'
    : 'NIP-07 extension with NIP-44 ready';

  const nip07Btn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-primary',
      disabled: !caps.available || !caps.nip44Encrypt || !caps.nip44Decrypt,
      onClick: async () => {
        setStatus('Waiting for extension authorization…');
        try {
          const signer = new Nip07Signer();
          const pubkey = await signerManager.connect(signer);
          modal.close();
          if (onConnected) {
            await onConnected({
              signerType: 'nip07',
              pubkeyHex: pubkey,
              nip46Session: null,
              profileClientId: chosenClientId,
              customProfileTemplate: chosenCustomTpl,
            });
          }
        } catch (err) {
          setStatus(err?.message || 'Extension login failed', true);
        }
      },
    },
    'Connect Browser Extension (NIP-07)'
  );

  // --- Tab 2: NIP-46 bunker:// ---
  const bunkerInput = el('input', {
    type: 'text',
    class: 'input',
    placeholder: 'bunker://<signer-pubkey>?relay=wss://...&secret=...',
    autocomplete: 'off',
    spellcheck: 'false',
    'aria-label': 'NIP-46 bunker URI',
  });

  const bunkerBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-tonal',
      onClick: async () => {
        const raw = bunkerInput.value.trim();
        if (!raw) {
          setStatus('Paste a bunker:// connection URI from your remote signer (Amber, nsec.app, etc.).', true);
          return;
        }
        setStatus('Connecting to remote signer over NIP-46… approve the request in your signer app.');
        try {
          const signer = Nip46Signer.fromBunkerUri(raw, {
            perms,
            onAuthUrl: (safeUrl) => {
              onToast?.('Remote signer requested browser approval.', {
                tone: 'warn',
                actionLabel: 'Open Auth URL',
                onAction: () => window.open(safeUrl, '_blank', 'noopener,noreferrer'),
                durationMs: 15000,
              });
            },
          });
          const pubkey = await signerManager.connect(signer);
          modal.close();
          if (onConnected) {
            await onConnected({
              signerType: 'nip46',
              pubkeyHex: pubkey,
              nip46Session: signer.exportSession(),
              profileClientId: chosenClientId,
              customProfileTemplate: chosenCustomTpl,
            });
          }
        } catch (err) {
          setStatus(err?.message || 'NIP-46 bunker connection failed', true);
        }
      },
    },
    'Connect bunker:// URI'
  );

  // --- Tab 3: NIP-46 nostrconnect:// QR ---
  const qrContainer = el('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      gap: '10px',
      padding: '12px',
      borderRadius: 'var(--radius-md)',
      background: 'var(--surface-pressed)',
    },
  });

  const startQrBtn = el(
    'button',
    {
      type: 'button',
      class: 'btn btn-ghost',
      onClick: async () => {
        clearNode(qrContainer);
        try {
          activeConnectFlow?.signer?.disconnect?.();
          activeConnectFlow = Nip46Signer.createNostrConnect({
            relays: defaultBunkerRelays,
            appName,
            appUrl: window.location.origin,
            perms,
            onAuthUrl: (safeUrl) => {
              onToast?.('Remote signer requested browser approval.', {
                tone: 'warn',
                actionLabel: 'Open Auth URL',
                onAction: () => window.open(safeUrl, '_blank', 'noopener,noreferrer'),
                durationMs: 15000,
              });
            },
          });
          const svg = createQrSvgElement(activeConnectFlow.uri, { sizePx: 200 });
          const copyBtn = el(
            'button',
            {
              type: 'button',
              class: 'btn btn-ghost',
              style: { minHeight: '34px', fontSize: '0.82rem' },
              onClick: async () => {
                await navigator.clipboard?.writeText(activeConnectFlow.uri);
                onToast?.('Copied nostrconnect:// URI', { tone: 'success' });
              },
            },
            'Copy nostrconnect:// URI'
          );
          qrContainer.appendChild(svg);
          qrContainer.appendChild(copyBtn);
          qrContainer.appendChild(
            el('div', { style: { fontSize: '0.78rem', color: 'var(--text-muted)', textAlign: 'center' } }, 'Scan with Amber, nsec.app, or any NIP-46 signer. Waiting for authorization…')
          );
          setStatus('Listening on bunker relays for signer handshake…');

          const pubkey = await activeConnectFlow.waitForHandshake();
          await signerManager.connect(activeConnectFlow.signer);
          modal.close();
          if (onConnected) {
            await onConnected({
              signerType: 'nip46',
              pubkeyHex: pubkey,
              nip46Session: activeConnectFlow.signer.exportSession(),
              profileClientId: chosenClientId,
              customProfileTemplate: chosenCustomTpl,
            });
          }
        } catch (err) {
          setStatus(err?.message || 'nostrconnect handshake failed', true);
        }
      },
    },
    'Generate QR Code (nostrconnect://)'
  );

  const body = el(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '16px' } },
    el(
      'p',
      { style: { margin: 0, fontSize: '0.9rem', color: 'var(--text-secondary)' } },
      'Echoes Web never asks for or stores your private key (nsec). Authenticate with your Nostr signer so your keys stay under your exclusive control.'
    ),
    el(
      'section',
      { class: 'surface-card', style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      el('strong', null, '1. Browser Extension (NIP-07)'),
      el('div', { style: { fontSize: '0.84rem', color: 'var(--text-muted)' } }, nip07Badge),
      nip07Btn
    ),
    el(
      'section',
      { class: 'surface-card', style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px' } },
      el('strong', null, '2. Remote Signer (NIP-46 Bunker / QR)'),
      el('div', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, `Requested permissions: ${perms}`),
      bunkerInput,
      el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, bunkerBtn, startQrBtn),
      qrContainer
    ),
    el(
      'section',
      { class: 'surface-card', style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '6px' } },
      el('label', { class: 'field-label', style: { marginBottom: '2px' } }, '3. Preferred Nostr Webapp for Profile Links'),
      clientSelect,
      customTplInput
    ),
    statusEl
  );

  const modal = showModal({
    title: `Sign in to ${appName}`,
    body,
    onClose: () => {
      if (activeConnectFlow && !signerManager.getState().isConnected) {
        activeConnectFlow.signer.disconnect().catch(() => {});
      }
    },
  });
  return modal;
}

/**
 * Renders the top navigation bar, sidebar shell, account menu, sync indicator,
 * and mobile bottom bar.
 */
export function mountAppShell({
  root,
  appId,
  appName,
  iconSrc,
  config,
  navItems = [],
  onSyncClick,
  onSettingsClick,
  onAccountClick,
  onCommandPaletteClick,
  onFabClick = null,
  fabLabel = 'New',
}) {
  clearNode(root);

  const sidebar = el('aside', { class: 'app-sidebar', 'aria-label': `${appName} workspace sidebar` });
  const main = el('main', { class: 'app-main', id: 'main-content', tabindex: '-1' });

  const toggleSidebar = () => sidebar.classList.toggle('open');

  const mobileMenuBtn = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn mobile-menu-btn',
      'aria-label': 'Toggle navigation sidebar',
      onClick: toggleSidebar,
    },
    '☰'
  );

  const appSwitcherLinks = [
    { id: 'portal', label: 'Portal', href: config.origins.portal },
    { id: 'calendar', label: 'Calendar', href: config.origins.calendar },
    { id: 'tasks', label: 'Tasks', href: config.origins.tasks },
    { id: 'notes', label: 'Notes', href: config.origins.notes },
  ].map((item) =>
    el(
      'a',
      {
        href: item.href,
        class: appId === item.id ? 'current' : '',
        'data-app': item.id,
      },
      item.label
    )
  );

  const appSwitcher = el(
    'nav',
    { class: 'app-switcher spring-pill-group', 'aria-label': 'Echoes applications' },
    ...appSwitcherLinks
  );
  const switcherSlider = attachSpringPillSlider(appSwitcher, 'a', 'current');
  const prefersReduced =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

  for (const linkEl of appSwitcherLinks) {
    linkEl.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      if (linkEl.classList.contains('current')) {
        e.preventDefault();
        return;
      }
      if (prefersReduced) return;
      e.preventDefault();
      for (const a of appSwitcherLinks) a.classList.toggle('current', a === linkEl);
      switcherSlider.moveTo(linkEl);
      setTimeout(() => {
        window.location.href = linkEl.href;
      }, 220);
    });
  }

  const syncIcon = createMorphSyncIcon();
  const syncText = el('span', null, 'Local');
  const syncPill = el(
    'button',
    {
      type: 'button',
      class: 'sync-pill sync-morph-btn',
      title: 'Synchronize with configured Nostr relays',
      onClick: () => onSyncClick?.(),
    },
    syncIcon,
    syncText
  );

  const accountAvatar = el('span', { class: 'account-avatar' }, '◌');
  const accountLabel = el('span', { class: 'account-label' }, 'Sign in');
  const accountBtn = el(
    'button',
    {
      type: 'button',
      class: 'account-btn',
      'aria-label': 'Account menu',
      onClick: () => onAccountClick?.(),
    },
    accountAvatar,
    accountLabel
  );

  const cmdBtn = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      title: 'Command palette (Ctrl/Cmd+K)',
      'aria-label': 'Open command palette',
      onClick: () => onCommandPaletteClick?.(),
    },
    '⌘'
  );

  const settingsBtn = el(
    'button',
    {
      type: 'button',
      class: 'icon-btn',
      title: 'Settings',
      'aria-label': 'Open settings',
      onClick: () => onSettingsClick?.(),
    },
    '⚙'
  );

  const topbar = el(
    'header',
    { class: 'app-topbar glass-pane' },
    el(
      'div',
      { class: 'topbar-left' },
      mobileMenuBtn,
      el(
        'a',
        { href: config.origins.portal, class: 'brand-lockup' },
        el('img', { src: iconSrc, alt: '', class: 'brand-icon', width: 32, height: 32 }),
        el('span', null, appName)
      )
    ),
    el('div', { class: 'topbar-center' }, appSwitcher),
    el('div', { class: 'topbar-right' }, syncPill, cmdBtn, settingsBtn, accountBtn)
  );

  const bottomNavButtons = new Map();
  const bottomNav = el(
    'nav',
    { class: 'app-bottomnav glass-pane', 'aria-label': `${appName} mobile navigation` },
    ...navItems.map((item) => {
      const btn = el(
        'button',
        {
          type: 'button',
          class: item.active ? 'active' : '',
          onClick: () => {
            sidebar.classList.remove('open');
            item.onClick();
          },
        },
        el('span', { 'aria-hidden': 'true', style: { fontSize: '1.1rem' } }, item.icon),
        el('span', null, item.label)
      );
      bottomNavButtons.set(item.id, btn);
      return btn;
    })
  );

  const fab = onFabClick
    ? el('button', { type: 'button', class: 'fab', onClick: onFabClick }, '+', el('span', null, fabLabel))
    : null;

  const shell = el(
    'div',
    { class: 'app-shell' },
    el('a', { href: '#main-content', class: 'skip-link' }, 'Skip to workspace'),
    topbar,
    sidebar,
    main,
    bottomNav,
    fab
  );

  root.appendChild(shell);

  return {
    sidebar,
    main,
    closeSidebar: () => sidebar.classList.remove('open'),
    setActiveNav(id) {
      for (const [key, btn] of bottomNavButtons.entries()) {
        btn.classList.toggle('active', key === id);
      }
    },
    updateSyncStatus({ running, pendingCount, lastError, isConnected, relayCount }) {
      if (running) {
        setSyncButtonVisualState(syncPill, 'syncing');
        syncText.textContent = 'Syncing…';
      } else if (lastError) {
        setSyncButtonVisualState(syncPill, 'error');
        syncText.textContent = pendingCount ? `Error (${pendingCount})` : 'Sync error';
      } else if (!isConnected) {
        setSyncButtonVisualState(syncPill, 'idle');
        syncText.textContent = 'Local only';
      } else if (relayCount === 0) {
        setSyncButtonVisualState(syncPill, 'idle');
        syncText.textContent = 'No relays';
      } else if (pendingCount > 0) {
        setSyncButtonVisualState(syncPill, 'idle');
        syncText.textContent = `Queued (${pendingCount})`;
      } else {
        setSyncButtonVisualState(syncPill, 'idle');
        syncText.textContent = 'Synced';
      }
    },
    updateAccount({ pubkeyHex, profile, signerType }) {
      clearNode(accountAvatar);
      if (!pubkeyHex) {
        accountAvatar.textContent = '◌';
        accountLabel.textContent = 'Sign in';
        return;
      }
      const npub = npubEncode(pubkeyHex);
      const label = sanitizeDisplayLabel(profile?.label || '') || truncatePubkey(npub, 10, 5);
      accountLabel.textContent = label;
      accountBtn.title = `${label} (${signerType?.toUpperCase() || 'Nostr'})`;
      if (profile?.picture) {
        accountAvatar.appendChild(
          el('img', { src: profile.picture, alt: '', referrerpolicy: 'no-referrer' })
        );
      } else {
        accountAvatar.textContent = label.slice(0, 2).toUpperCase();
      }
    },
  };
}

export function openCommandPalette({ commands = [] }) {
  const input = el('input', {
    type: 'search',
    class: 'input',
    placeholder: 'Type a command or jump to…',
    'aria-label': 'Command palette search',
  });
  const list = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '360px', overflowY: 'auto' } });

  const render = () => {
    clearNode(list);
    const q = input.value.trim().toLowerCase();
    const matches = commands.filter(
      (c) => !q || c.label.toLowerCase().includes(q) || (c.group || '').toLowerCase().includes(q)
    );
    if (matches.length === 0) {
      list.appendChild(el('div', { style: { padding: '12px', color: 'var(--text-muted)' } }, 'No matching commands'));
      return;
    }
    for (const cmd of matches) {
      list.appendChild(
        el(
          'button',
          {
            type: 'button',
            class: 'surface-card',
            style: {
              padding: '10px 14px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              textAlign: 'left',
            },
            onClick: () => {
              modal.close();
              cmd.action();
            },
          },
          el('span', null, cmd.label),
          cmd.shortcut ? el('span', { class: 'chip' }, cmd.shortcut) : null
        )
      );
    }
  };

  input.addEventListener('input', render);
  render();
  const modal = showModal({
    title: 'Command Palette',
    body: el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } }, input, list),
  });
  return modal;
}

export function openAccountMenuModal({
  appName,
  config,
  signerState,
  profile,
  storageLocked,
  encryptionEnabled,
  profileClientId = DEFAULT_PROFILE_CLIENT_ID,
  customProfileTemplate = '',
  onProfileClientChange = null,
  onSignIn,
  onSwitchAccount,
  onLockWorkspace,
  onDisconnectSigner,
  onDeleteLocalData,
}) {
  const npub = signerState.pubkeyHex ? npubEncode(signerState.pubkeyHex) : null;
  const label = sanitizeDisplayLabel(profile?.label || '') || (npub ? truncatePubkey(npub, 12, 6) : 'Offline local workspace');

  let curClientId = profileClientId || DEFAULT_PROFILE_CLIENT_ID;
  let curCustomTpl = customProfileTemplate || '';

  const visitLink = npub
    ? el(
        'a',
        {
          href: buildProfileUrl(curClientId, npub, curCustomTpl) || `https://firewisp.de/p/${signerState.pubkeyHex}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          class: 'btn btn-primary',
        },
        'Visit Profile ↗'
      )
    : null;

  const clientSelect = el(
    'select',
    { class: 'select', 'aria-label': 'Open profile with Nostr webapp' },
    ...NOSTR_PROFILE_CLIENTS.map((c) =>
      el('option', { value: c.id, selected: c.id === curClientId }, c.label)
    )
  );
  const customInput = el('input', {
    type: 'url',
    class: 'input',
    value: curCustomTpl,
    placeholder: 'https://client.example/p/{npub}',
    style: { display: curClientId === 'custom' ? 'block' : 'none', marginTop: '6px' },
  });

  const updateProfileClient = () => {
    curClientId = clientSelect.value;
    curCustomTpl = customInput.value.trim();
    customInput.style.display = curClientId === 'custom' ? 'block' : 'none';
    if (visitLink && npub) {
      const nextUrl = buildProfileUrl(curClientId, npub, curCustomTpl);
      if (nextUrl) visitLink.href = nextUrl;
    }
    onProfileClientChange?.({ profileClientId: curClientId, customProfileTemplate: curCustomTpl });
  };
  clientSelect.addEventListener('change', updateProfileClient);
  customInput.addEventListener('input', updateProfileClient);

  const body = el(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    el(
      'div',
      { class: 'surface-card', style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      el('strong', null, label),
      npub
        ? el('code', { style: { fontSize: '0.78rem', wordBreak: 'break-all', color: 'var(--text-muted)' } }, npub)
        : el('div', { style: { fontSize: '0.84rem', color: 'var(--text-muted)' } }, 'Not signed in — data is stored locally in this browser origin.'),
      signerState.signerType
        ? el('div', { class: 'chip', style: { alignSelf: 'flex-start' } }, `Signer: ${signerState.signerType.toUpperCase()} (${signerState.status})`)
        : null,
      visitLink
    ),
    el(
      'div',
      { class: 'surface-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '6px' } },
      el('label', { class: 'field-label', style: { marginBottom: '2px' } }, 'Open profile links with'),
      clientSelect,
      customInput
    ),
    el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      !signerState.isConnected
        ? el('button', { type: 'button', class: 'btn btn-primary', onClick: () => { modal.close(); onSignIn(); } }, 'Sign in with NIP-07 / NIP-46')
        : el('button', { type: 'button', class: 'btn btn-tonal', onClick: () => { modal.close(); onSwitchAccount(); } }, 'Switch Account'),
      encryptionEnabled && !storageLocked
        ? el('button', { type: 'button', class: 'btn btn-ghost', onClick: () => { modal.close(); onLockWorkspace(); } }, 'Lock Local Workspace')
        : null,
      signerState.isConnected
        ? el('button', { type: 'button', class: 'btn btn-ghost', onClick: () => { modal.close(); onDisconnectSigner(); } }, 'Disconnect Signer (Keep Local Data)')
        : null,
      el('button', { type: 'button', class: 'btn btn-danger', onClick: () => { modal.close(); onDeleteLocalData(); } }, 'Delete Local Data on This Device')
    ),
    el(
      'div',
      { class: 'surface-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      el('span', { style: { fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-muted)' } }, 'Echoes Ecosystem'),
      el(
        'div',
        { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        el('a', { href: config.origins.portal, class: 'chip', style: { textDecoration: 'none' } }, 'Portal'),
        el('a', { href: config.origins.calendar, class: 'chip', style: { textDecoration: 'none' } }, 'Calendar'),
        el('a', { href: config.origins.tasks, class: 'chip', style: { textDecoration: 'none' } }, 'Tasks'),
        el('a', { href: config.origins.notes, class: 'chip', style: { textDecoration: 'none' } }, 'Notes')
      )
    )
  );

  const modal = showModal({ title: `${appName} Account`, body });
  return modal;
}
