/**
 * Shared Echoes Web Application Shell:
 * - Consistent desktop & mobile chrome across Calendar, Tasks, and Notes
 * - Configurable origin-safe Application Switcher (zero credentials in URLs)
 * - Unified Signer Authentication Modal (NIP-07 with NIP-44 probe + NIP-46 bunker:// & nostrconnect:// QR)
 * - Account Menu separating Switch Account / Lock Workspace / Disconnect Signer / Delete Local Data
 * - Command Palette (Ctrl/Cmd+K) & Keyboard Shortcut Reference
 * - Toast / Reminder Banner stack & Non-disruptive PWA Update prompt
 */

import { el, clearNode, sanitizeDisplayLabel, truncatePubkey } from '../echoes_core/index.js';
import { createQrSvgElement, npubEncode } from '../echoes_crypto/index.js';
import {
  detectNip07Extension,
  Nip07Signer,
  Nip46Signer,
  APP_MINIMAL_PERMS,
} from '../echoes_signer/index.js';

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

/**
 * Unified NIP-07 + NIP-46 Signer Connection Modal.
 * Strictly prohibits raw nsec/hex private key login.
 */
export function openSignerModal({
  appId,
  appName,
  signerManager,
  defaultBunkerRelays = ['wss://relay.nsec.app', 'wss://nos.lol'],
  onConnected,
  onToast,
}) {
  const caps = detectNip07Extension();
  const perms = APP_MINIMAL_PERMS[appId] || APP_MINIMAL_PERMS.portal;
  const statusEl = el('div', { style: { fontSize: '0.88rem', color: 'var(--text-secondary)' } });
  let activeConnectFlow = null;

  const setStatus = (msg, isError = false) => {
    statusEl.textContent = msg;
    statusEl.style.color = isError ? 'var(--semantic-error)' : 'var(--text-secondary)';
  };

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
          if (onConnected) await onConnected({ signerType: 'nip07', pubkeyHex: pubkey, nip46Session: null });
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

  const appSwitcher = el(
    'nav',
    { class: 'app-switcher', 'aria-label': 'Echoes applications' },
    el('a', { href: config.origins.portal, class: appId === 'portal' ? 'current' : '' }, 'Portal'),
    el('a', { href: config.origins.calendar, class: appId === 'calendar' ? 'current' : '' }, 'Calendar'),
    el('a', { href: config.origins.tasks, class: appId === 'tasks' ? 'current' : '' }, 'Tasks'),
    el('a', { href: config.origins.notes, class: appId === 'notes' ? 'current' : '' }, 'Notes')
  );

  const syncDot = el('span', { class: 'status-dot idle', 'aria-hidden': 'true' });
  const syncText = el('span', null, 'Local');
  const syncPill = el(
    'button',
    {
      type: 'button',
      class: 'sync-pill',
      title: 'Synchronize with configured Nostr relays',
      onClick: () => onSyncClick?.(),
    },
    syncDot,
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
      ),
      appSwitcher
    ),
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
        syncDot.className = 'status-dot warn';
        syncText.textContent = 'Syncing…';
      } else if (lastError) {
        syncDot.className = 'status-dot err';
        syncText.textContent = pendingCount ? `Error (${pendingCount})` : 'Sync error';
      } else if (!isConnected) {
        syncDot.className = 'status-dot idle';
        syncText.textContent = 'Local only';
      } else if (relayCount === 0) {
        syncDot.className = 'status-dot warn';
        syncText.textContent = 'No relays';
      } else if (pendingCount > 0) {
        syncDot.className = 'status-dot warn';
        syncText.textContent = `Queued (${pendingCount})`;
      } else {
        syncDot.className = 'status-dot ok';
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
  onSignIn,
  onSwitchAccount,
  onLockWorkspace,
  onDisconnectSigner,
  onDeleteLocalData,
}) {
  const npub = signerState.pubkeyHex ? npubEncode(signerState.pubkeyHex) : null;
  const label = sanitizeDisplayLabel(profile?.label || '') || (npub ? truncatePubkey(npub, 12, 6) : 'Offline local workspace');

  const body = el(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    el(
      'div',
      { class: 'surface-card', style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '6px' } },
      el('strong', null, label),
      npub
        ? el('code', { style: { fontSize: '0.78rem', wordBreak: 'break-all', color: 'var(--text-muted)' } }, npub)
        : el('div', { style: { fontSize: '0.84rem', color: 'var(--text-muted)' } }, 'Not signed in — data is stored locally in this browser origin.'),
      signerState.signerType
        ? el('div', { class: 'chip', style: { alignSelf: 'flex-start' } }, `Signer: ${signerState.signerType.toUpperCase()} (${signerState.status})`)
        : null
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
