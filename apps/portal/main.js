import {
  el,
  clearNode,
  loadRuntimeConfig,
  sanitizeDisplayLabel,
  truncatePubkey,
  normalizeSecureRelayUrl,
  sanitizeRelayList,
  resolvePlaceAction,
  DEFAULT_PROFILE_CLIENT_ID,
} from './packages/echoes_core/index.js';
import { npubEncode } from './packages/echoes_crypto/index.js';
import {
  RelayPool,
  looksLikeNip44Payload,
  groupCandidatesByCoordinate,
  newestAuthenticEvents,
  getDTag,
  fetchProfile,
  fetchNip65Relays,
} from './packages/echoes_nostr/index.js';
import { SignerManager } from './packages/echoes_signer/index.js';
import { AccountStorage, OriginSessionStore } from './packages/echoes_storage/index.js';
import {
  TASK_COLORS,
  NOTE_COLORS,
  argbToCssHex,
  computeCardSurfaceStyle,
  attachSpringPillSlider,
  createMorphSyncIcon,
  setSyncButtonVisualState,
  openSignerModal,
  openAccountMenuModal,
  showModal,
  ToastHost,
  createSessionRestorer,
} from './packages/echoes_design/index.js';
import {
  CALENDAR_EVENT_KIND,
  CALENDAR_DTAG_PREFIX,
  DEFAULT_CALENDAR_RELAYS,
  SUGGESTED_CALENDAR_RELAYS,
  eventFromJson,
  eventDTag,
} from './integrations/astraea/model.js';
import {
  FORMSTR_CALENDAR_LIST_KIND,
  FORMSTR_PRIVATE_EVENT_KIND,
  NIP52_DATE_EVENT_KIND,
  NIP52_TIME_EVENT_KIND,
  decodeFormstrCalendarList,
  decryptFormstrPrivateEvent,
  decodeNip52Event,
} from './integrations/astraea/formstr.js';
import {
  TASK_EVENT_KIND,
  TASK_DTAG_PREFIX,
  taskFromJson,
  taskDTag,
  sortTasksUpstreamOrder,
} from './integrations/kairos/model.js';
import {
  NOTE_EVENT_KIND,
  DEFAULT_NOTES_RELAYS,
  noteFromJson,
  plainNoteExcerpt,
} from './integrations/echoes/model.js';

const BASE_DASHBOARD_RELAYS = sanitizeRelayList(
  [...DEFAULT_CALENDAR_RELAYS, ...DEFAULT_NOTES_RELAYS],
  16
);

const CACHE_TTL_MS = 120_000; // 2 minutes before automatic background refresh

/**
 * Extensible suite module registry for the Echoes Portal Life Dashboard.
 * New applications (such as Echoes Mail over Nostr) register here so they
 * plug into the Dashboard launcher, search index, and roadmap cleanly.
 */
const SUITE_MODULES = Object.freeze([
  {
    id: 'calendar',
    name: 'Echoes Calendar',
    codename: 'Astraea',
    status: 'active',
    icon: './icons/calendar-192.png',
    protocol: 'kind: 30078 · NIP-44 · Formstr · NIP-52',
    description: 'Encrypted schedule, recurring events, Roadstr maps, and mirrored tasks.',
    repoUrl: 'https://github.com/Lwb89dev/astraea',
    apkUrl: 'https://github.com/Lwb89dev/astraea/releases',
  },
  {
    id: 'tasks',
    name: 'Echoes Tasks',
    codename: 'Kairos',
    status: 'active',
    icon: './icons/tasks-192.png',
    protocol: 'kind: 30789 · NIP-44 · Calendar Mirror',
    description: 'Local-first task lists, due dates, priorities, tags, and privacy pins.',
    repoUrl: 'https://github.com/Lwb89dev/kairos',
    apkUrl: 'https://github.com/Lwb89dev/kairos/releases',
  },
  {
    id: 'notes',
    name: 'Echoes Notes',
    codename: 'Echoes',
    status: 'active',
    icon: './icons/notes-192.png',
    protocol: 'kind: 30078 · Blossom AES-GCM · Sharing',
    description: 'Markdown notes, checklists, chronological diary, and encrypted media.',
    repoUrl: 'https://github.com/Lwb89dev/echoes',
    apkUrl: 'https://github.com/Lwb89dev/echoes/releases',
  },
  {
    id: 'mail',
    name: 'Echoes Mail',
    codename: 'Nostr Mail',
    status: 'planned',
    icon: null,
    protocol: 'NIP-17 / NIP-59 Gift-Wrap · Nostr Bridge',
    description: 'Planned decentralized E2EE email over Nostr — Android app & independent PWA.',
    repoUrl: null,
    apkUrl: null,
  },
]);

function timeOfDayGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function formatShortDate(ts) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}

function formatTimeOnly(ts) {
  try {
    return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
  } catch {
    return '';
  }
}

function formatRelativeAge(ts) {
  if (!ts) return 'never';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function localDayBounds(ref = new Date()) {
  const start = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime();
  const end = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + 1).getTime();
  return { start, end };
}

function eventOccursInWindow(ev, startMs, endMs) {
  const s = Date.parse(ev.startTimeUtc);
  const e = Date.parse(ev.endTimeUtc);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
  if (e - s <= 1) return s >= startMs && s < endMs;
  return s < endMs && e > startMs;
}

async function bootPortal() {
  const config = await loadRuntimeConfig('./echoes-config.json');
  const sessionStore = await new OriginSessionStore('portal').open();
  const toast = new ToastHost();

  const savedTheme = (await sessionStore.getPreference('theme', 'dark')) || 'dark';
  document.documentElement.dataset.theme = savedTheme === 'light' ? 'light' : 'dark';

  let profileClientId =
    (await sessionStore.getPreference('profileClientId', DEFAULT_PROFILE_CLIENT_ID)) ||
    DEFAULT_PROFILE_CLIENT_ID;
  let customProfileTemplate = (await sessionStore.getPreference('customProfileTemplate', '')) || '';

  const saveProfileClientPref = async (pref) => {
    profileClientId = pref.profileClientId;
    customProfileTemplate = pref.customProfileTemplate || '';
    await sessionStore.setPreference('profileClientId', profileClientId);
    await sessionStore.setPreference('customProfileTemplate', customProfileTemplate);
  };

  // Wire configurable origins (never hardcoded production domains)
  const linkMap = {
    'sw-portal': config.origins.portal,
    'sw-calendar': config.origins.calendar,
    'sw-tasks': config.origins.tasks,
    'sw-notes': config.origins.notes,
    'cta-calendar': config.origins.calendar,
    'link-calendar': config.origins.calendar,
    'cta-tasks': config.origins.tasks,
    'link-tasks': config.origins.tasks,
    'cta-notes': config.origins.notes,
    'link-notes': config.origins.notes,
  };
  for (const [id, href] of Object.entries(linkMap)) {
    const node = document.getElementById(id);
    if (node) node.href = href;
  }

  // Attach springy sliding pill animation to Portal top app switcher
  const switcherEl = document.getElementById('portal-app-switcher');
  if (switcherEl) {
    const slider = attachSpringPillSlider(switcherEl, 'a', 'current');
    const links = [...switcherEl.querySelectorAll('a')];
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    for (const a of links) {
      a.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        if (a.classList.contains('current')) {
          e.preventDefault();
          return;
        }
        if (reduced) return;
        e.preventDefault();
        for (const x of links) x.classList.toggle('current', x === a);
        slider.moveTo(a);
        setTimeout(() => {
          window.location.href = a.href;
        }, 220);
      });
    }
  }

  if (config.copy?.headline) {
    const h1 = document.getElementById('portal-headline');
    if (h1) h1.textContent = config.copy.headline;
  }
  if (config.copy?.subheadline) {
    const sub = document.getElementById('portal-subheadline');
    if (sub) sub.textContent = config.copy.subheadline;
  }

  const landingEl = document.getElementById('portal-landing');
  const dashEl = document.getElementById('workspace-dashboard');
  const authBtn = document.getElementById('portal-auth-btn');
  const heroSignInBtn = document.getElementById('hero-signin-btn');
  const syncBtn = document.getElementById('portal-sync-btn');
  const themeBtn = document.getElementById('theme-toggle');

  if (syncBtn) {
    clearNode(syncBtn);
    syncBtn.appendChild(createMorphSyncIcon());
  }

  const signerManager = new SignerManager();
  let pool = null;
  let portalStorage = null;
  let activePubkeyHex = null;
  let currentProfile = null;
  let isSyncing = false;
  let syncBannerNote = null;

  const dashState = {
    calEvents: [],
    tasks: [],
    notes: [],
    tombstoneIds: [], // Nostr ids of deletion markers already decrypted
    relays: [...BASE_DASHBOARD_RELAYS],
    customRelays: [],
    nip65Relays: [],
    lastSyncedAt: null,
    relayStats: null,
    searchQuery: '',
    calFilter: 'upcoming', // upcoming | today | all
    taskFilter: 'active', // active | today | overdue | high
    noteFilter: 'recent', // recent | pinned | checklists | diary
  };

  // Global `/` shortcut to focus dashboard search
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = document.activeElement?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      const input = document.getElementById('portal-dash-search');
      if (input && !dashEl?.hidden) {
        e.preventDefault();
        input.focus();
      }
    }
  });

  const openPortalAccountStorage = async (pubkeyHex) => {
    if (portalStorage && portalStorage.pubkeyHex === pubkeyHex?.toLowerCase()) {
      return portalStorage;
    }
    if (portalStorage) await portalStorage.close();
    portalStorage = await new AccountStorage('portal', pubkeyHex).open();
    portalStorage.onTabEvent((msg) => {
      if (msg.type === 'data_wiped') window.location.reload();
    });
    return portalStorage;
  };

  const getEffectiveRelays = () => {
    return sanitizeRelayList(
      [...BASE_DASHBOARD_RELAYS, ...dashState.nip65Relays, ...dashState.customRelays],
      16
    );
  };

  const persistDashboardCache = async () => {
    if (!portalStorage) return;
    await portalStorage.setKv('dashboard_cache', {
      calEvents: dashState.calEvents,
      tasks: dashState.tasks,
      notes: dashState.notes,
      tombstoneIds: dashState.tombstoneIds,
      nip65Relays: dashState.nip65Relays,
      lastSyncedAt: dashState.lastSyncedAt,
      relayStats: dashState.relayStats,
    });
    if (currentProfile) {
      await portalStorage.setKv('profile', currentProfile);
    }
  };

  const hydrateFromCache = async (pubkeyHex) => {
    const store = await openPortalAccountStorage(pubkeyHex);
    const [cached, cachedProfile, customRelays, prefs] = await Promise.all([
      store.getKv('dashboard_cache'),
      store.getKv('profile'),
      store.getKv('custom_relays', []),
      store.getKv('module_prefs', null),
    ]);
    dashState.customRelays = sanitizeRelayList(Array.isArray(customRelays) ? customRelays : [], 12);
    if (prefs && typeof prefs === 'object') {
      if (prefs.calFilter) dashState.calFilter = prefs.calFilter;
      if (prefs.taskFilter) dashState.taskFilter = prefs.taskFilter;
      if (prefs.noteFilter) dashState.noteFilter = prefs.noteFilter;
    }
    if (cachedProfile?.publicKeyHex === pubkeyHex) {
      currentProfile = cachedProfile;
    } else {
      currentProfile = null;
    }
    if (cached && typeof cached === 'object') {
      dashState.calEvents = Array.isArray(cached.calEvents) ? cached.calEvents : [];
      dashState.tasks = Array.isArray(cached.tasks) ? cached.tasks : [];
      dashState.notes = Array.isArray(cached.notes) ? cached.notes : [];
      dashState.tombstoneIds = Array.isArray(cached.tombstoneIds) ? cached.tombstoneIds : [];
      dashState.nip65Relays = sanitizeRelayList(Array.isArray(cached.nip65Relays) ? cached.nip65Relays : [], 12);
      dashState.lastSyncedAt = typeof cached.lastSyncedAt === 'number' ? cached.lastSyncedAt : null;
      dashState.relayStats = cached.relayStats || null;
      dashState.relays = getEffectiveRelays();
      return true;
    }
    dashState.calEvents = [];
    dashState.tasks = [];
    dashState.notes = [];
    dashState.tombstoneIds = [];
    dashState.nip65Relays = [];
    dashState.lastSyncedAt = null;
    dashState.relayStats = null;
    dashState.relays = getEffectiveRelays();
    return false;
  };

  const saveModulePrefs = () => {
    portalStorage
      ?.setKv('module_prefs', {
        calFilter: dashState.calFilter,
        taskFilter: dashState.taskFilter,
        noteFilter: dashState.noteFilter,
      })
      .catch(() => {});
  };

  themeBtn?.addEventListener('click', async () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    await sessionStore.setPreference('theme', next);
    if (activePubkeyHex) renderDashboard();
  });

  const showLanding = async (wipeCache = false) => {
    await signerManager.disconnect();
    await sessionStore.clearSession();
    if (wipeCache && portalStorage) {
      const store = portalStorage;
      portalStorage = null;
      await store.deleteAllLocalData().catch((err) => {
        toast.show(`Signed out, but the local data is not deleted yet. ${err.message}.`, { tone: 'error' });
      });
    } else if (portalStorage) {
      await portalStorage.close();
      portalStorage = null;
    }
    pool?.closeAll();
    pool = null;
    activePubkeyHex = null;
    currentProfile = null;
    isSyncing = false;
    syncBannerNote = null;
    dashState.calEvents = [];
    dashState.tasks = [];
    dashState.notes = [];
    dashState.tombstoneIds = [];
    dashState.lastSyncedAt = null;
    dashState.searchQuery = '';
    if (dashEl) {
      clearNode(dashEl);
      dashEl.hidden = true;
    }
    if (landingEl) landingEl.hidden = false;
    if (syncBtn) syncBtn.hidden = true;
    if (authBtn) {
      authBtn.className = 'btn btn-primary';
      authBtn.textContent = 'Sign in';
    }
  };

  const updateAccountButton = (pubkeyHex) => {
    if (!authBtn || !pubkeyHex) return;
    const npub = npubEncode(pubkeyHex);
    const label = sanitizeDisplayLabel(currentProfile?.label || '') || truncatePubkey(npub, 9, 5);
    authBtn.className = 'account-btn';
    clearNode(authBtn);
    const av = el('span', { class: 'account-avatar' });
    if (currentProfile?.picture) {
      av.appendChild(el('img', { src: currentProfile.picture, alt: '', referrerpolicy: 'no-referrer' }));
    } else {
      av.textContent = label.slice(0, 2).toUpperCase();
    }
    authBtn.append(av, el('span', { class: 'account-label' }, label));
  };

  const openMailRoadmapModal = () => {
    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '0.9rem', color: 'var(--text-secondary)' } },
      el('p', { style: { margin: 0 } }, `Echoes Mail is planned as the fourth pillar of the Echoes ecosystem — both a native Android app and an independent PWA${config.origins.mail ? ` at ${new URL(config.origins.mail).host}` : ''}.`),
      el(
        'div',
        { class: 'surface-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '6px' } },
        el('strong', { style: { color: 'var(--text-primary)' } }, 'Planned Architecture'),
        el('span', null, '• Single Nostr identity (NIP-07 / NIP-46 on web, Amber / local on Android — zero raw nsec in browser).'),
        el('span', null, '• End-to-end encrypted messaging via NIP-17 / NIP-59 Gift-Wrapped events + NIP-44 v2 payloads.'),
        el('span', null, '• Optional self-hostable Nostr-to-SMTP/IMAP bridge for interacting with legacy email providers.'),
        el('span', null, '• Account-isolated IndexedDB offline inbox cache + unified Portal Dashboard triage & global search.')
      ),
      el(
        'div',
        { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } },
        'Portal already reserves the `mail` origin in runtime config and the extensible `SUITE_MODULES` registry so Echoes Mail drops in cleanly when released.'
      )
    );
    showModal({ title: 'Echoes Mail (Nostr) — Roadmap', body });
  };

  const openRelaysAndCacheModal = () => {
    const relayListEl = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
    const renderRelays = () => {
      clearNode(relayListEl);
      const effective = getEffectiveRelays();
      const healthMap = new Map((pool?.getRelayHealth(effective) || []).map((h) => [h.url, h]));
      for (const r of effective) {
        const h = healthMap.get(r);
        const dotClass = h?.status === 'connected' ? 'ok' : h?.status === 'error' ? 'err' : 'idle';
        const isCustom = dashState.customRelays.includes(r);
        const isNip65 = dashState.nip65Relays.includes(r);
        const tag = isCustom ? 'Custom' : isNip65 ? 'NIP-65' : 'Default';
        relayListEl.appendChild(
          el(
            'div',
            { class: 'surface-card', style: { padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
            el(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' } },
              el('span', { class: `status-dot ${dotClass}` }),
              el('code', { style: { fontSize: '0.8rem', overflow: 'hidden', textOverflow: 'ellipsis' } }, r),
              el('span', { class: 'chip', style: { fontSize: '0.7rem', padding: '1px 7px' } }, tag)
            ),
            isCustom
              ? el('button', {
                  type: 'button',
                  class: 'btn btn-ghost',
                  style: { minHeight: '28px', padding: '2px 8px', fontSize: '0.78rem' },
                  onClick: async () => {
                    dashState.customRelays = dashState.customRelays.filter((x) => x !== r);
                    dashState.relays = getEffectiveRelays();
                    await portalStorage?.setKv('custom_relays', dashState.customRelays);
                    renderRelays();
                    renderDashboard();
                  },
                }, 'Remove')
              : null
          )
        );
      }
    };
    renderRelays();

    const addInput = el('input', { type: 'url', class: 'input', placeholder: 'wss://your-relay.example.com' });
    const addBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn-tonal',
        onClick: async () => {
          const norm = normalizeSecureRelayUrl(addInput.value);
          if (!norm) {
            toast.show('Invalid relay URL (wss:// required for public relays; ws:// allowed on LAN/localhost).', { tone: 'error' });
            return;
          }
          dashState.customRelays = sanitizeRelayList([...dashState.customRelays, norm], 12);
          dashState.relays = getEffectiveRelays();
          await portalStorage?.setKv('custom_relays', dashState.customRelays);
          addInput.value = '';
          renderRelays();
          toast.show(`Added ${norm}. Refreshing dashboard…`, { tone: 'success' });
          if (activePubkeyHex) refreshDashboardFromRelays(activePubkeyHex, true);
        },
      },
      'Add'
    );

    const suggested = SUGGESTED_CALENDAR_RELAYS.filter((r) => !getEffectiveRelays().includes(r));

    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      el(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, `Active Dashboard Relays (${getEffectiveRelays().length})`),
        el('div', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, 'Portal merges built-in Echoes defaults, your NIP-65 relay list (kind: 10002), and any custom relays added here.'),
        relayListEl,
        el('div', { style: { display: 'flex', gap: '8px' } }, addInput, addBtn),
        suggested.length
          ? el(
              'div',
              { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
              ...suggested.map((r) =>
                el('button', {
                  type: 'button',
                  class: 'chip',
                  onClick: async () => {
                    dashState.customRelays = sanitizeRelayList([...dashState.customRelays, r], 12);
                    dashState.relays = getEffectiveRelays();
                    await portalStorage?.setKv('custom_relays', dashState.customRelays);
                    renderRelays();
                    if (activePubkeyHex) refreshDashboardFromRelays(activePubkeyHex, true);
                  },
                }, `+ ${r.replace('wss://', '')}`)
              )
            )
          : null
      ),
      el(
        'section',
        { class: 'surface-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Local Dashboard Cache (IndexedDB)'),
        el('div', { style: { fontSize: '0.82rem', color: 'var(--text-secondary)' } },
          `Cached: ${dashState.calEvents.length} event(s) · ${dashState.tasks.length} task(s) · ${dashState.notes.length} note(s) · Last sync: ${formatRelativeAge(dashState.lastSyncedAt)}`
        ),
        el(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          el('button', {
            type: 'button',
            class: 'btn btn-primary',
            onClick: () => {
              modal.close();
              if (activePubkeyHex) refreshDashboardFromRelays(activePubkeyHex, true);
            },
          }, '↻ Force Full Sync'),
          el('button', {
            type: 'button',
            class: 'btn btn-danger',
            onClick: async () => {
              dashState.calEvents = [];
              dashState.tasks = [];
              dashState.notes = [];
              dashState.tombstoneIds = [];
              dashState.lastSyncedAt = null;
              await portalStorage?.deleteKv('dashboard_cache');
              renderDashboard();
              modal.close();
              toast.show('Portal cache cleared.', { tone: 'info' });
            },
          }, 'Clear Portal Cache')
        )
      )
    );
    const modal = showModal({ title: 'Dashboard Relays & Local Cache', body, wide: true });
  };

  const renderDashboard = () => {
    if (!dashEl || !activePubkeyHex) return;
    if (landingEl) landingEl.hidden = true;
    dashEl.hidden = false;
    if (syncBtn) syncBtn.hidden = false;

    // Preserve search input focus/caret across re-renders
    const prevFocusWasSearch = document.activeElement?.id === 'portal-dash-search';
    const prevSelStart = prevFocusWasSearch ? document.activeElement.selectionStart : null;

    clearNode(dashEl);

    const isDark = document.documentElement.dataset.theme !== 'light';
    const npub = npubEncode(activePubkeyHex);
    const displayName = sanitizeDisplayLabel(currentProfile?.label || '') || truncatePubkey(npub, 10, 6);
    const todayStr = new Intl.DateTimeFormat(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date());

    const nowMs = Date.now();
    const { start: todayStart, end: todayEnd } = localDayBounds();
    const q = dashState.searchQuery.trim().toLowerCase();

    // Compute live workspace metrics
    const todayEvents = dashState.calEvents
      .filter((e) => eventOccursInWindow(e, todayStart, todayEnd))
      .sort((a, b) => Date.parse(a.startTimeUtc) - Date.parse(b.startTimeUtc));
    const upcomingEventsAll = dashState.calEvents
      .filter((e) => Date.parse(e.endTimeUtc) >= nowMs - 3_600_000)
      .sort((a, b) => Date.parse(a.startTimeUtc) - Date.parse(b.startTimeUtc));
    const nextEvent = upcomingEventsAll[0] || null;

    const activeTasksAll = sortTasksUpstreamOrder(dashState.tasks.filter((t) => t.status !== 'done'));
    const overdueTasks = activeTasksAll.filter((t) => t.dueDate && Date.parse(t.dueDate) < nowMs);
    const dueTodayTasks = activeTasksAll.filter((t) => {
      if (!t.dueDate) return false;
      const ms = Date.parse(t.dueDate);
      return ms >= todayStart && ms < todayEnd;
    });
    const pinnedNotes = dashState.notes.filter((n) => n.isPinned);

    const signerState = signerManager.getState();
    const statusDotClass = isSyncing ? 'warn' : dashState.lastSyncedAt ? 'ok' : 'idle';
    const statusLabel = isSyncing
      ? (syncBannerNote || 'Syncing encrypted data from Nostr relays…')
      : dashState.lastSyncedAt
      ? `Cached locally · Synced ${formatRelativeAge(dashState.lastSyncedAt)} · ${getEffectiveRelays().length} relays`
      : (syncBannerNote || 'Ready to sync');

    // 1. Hero Header + Universal Search
    const searchInput = el('input', {
      id: 'portal-dash-search',
      type: 'search',
      class: 'input',
      value: dashState.searchQuery,
      placeholder: 'Search across events, tasks, and notes…',
      'aria-label': 'Search across Echoes workspace',
    });
    searchInput.addEventListener('input', () => {
      dashState.searchQuery = searchInput.value;
      renderDashboard();
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && dashState.searchQuery) {
        dashState.searchQuery = '';
        renderDashboard();
      }
    });

    const hero = el(
      'section',
      { class: 'dashboard-hero glass-pane' },
      el(
        'div',
        { class: 'dashboard-hero-top' },
        el(
          'div',
          { class: 'dashboard-greeting' },
          el('h1', { class: 'echoes-heading' }, `${timeOfDayGreeting()}, ${displayName}`),
          el('div', { style: { fontSize: '0.92rem', color: 'var(--text-secondary)' } }, todayStr),
          el(
            'div',
            { class: 'dashboard-status-row' },
            el('span', { class: `status-dot ${statusDotClass}` }),
            el('span', null, statusLabel)
          )
        ),
        el(
          'div',
          { class: 'dashboard-quick-launch' },
          el(
            'button',
            {
              type: 'button',
              class: `btn btn-ghost sync-morph-btn ${isSyncing ? 'is-syncing' : ''}`,
              disabled: isSyncing,
              onClick: () => refreshDashboardFromRelays(activePubkeyHex, true),
            },
            createMorphSyncIcon(),
            el('span', null, isSyncing ? 'Syncing…' : 'Sync')
          ),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            onClick: openRelaysAndCacheModal,
          }, '⚙ Relays'),
          el('a', { href: config.origins.calendar, class: 'btn btn-tonal' }, '+ Calendar'),
          el('a', { href: config.origins.tasks, class: 'btn btn-tonal' }, '+ Tasks'),
          el('a', { href: config.origins.notes, class: 'btn btn-tonal' }, '+ Notes')
        )
      ),
      el(
        'div',
        { class: 'dashboard-search-bar' },
        el(
          'div',
          { class: 'dashboard-search-input-wrap' },
          el('span', { class: 'dashboard-search-icon', 'aria-hidden': 'true' }, '⌕'),
          searchInput,
          el('span', { class: 'dashboard-search-kbd', 'aria-hidden': 'true' }, '/')
        ),
        q
          ? el('button', {
              type: 'button',
              class: 'btn btn-ghost',
              style: { minHeight: '38px' },
              onClick: () => {
                dashState.searchQuery = '';
                renderDashboard();
              },
            }, 'Clear search')
          : null
      )
    );

    // 2. Daily Pulse KPI Strip
    const pulseGrid = el(
      'section',
      { class: 'dashboard-pulse-grid', 'aria-label': 'Workspace summary' },
      el(
        'button',
        {
          type: 'button',
          class: 'pulse-tile',
          onClick: () => {
            dashState.calFilter = todayEvents.length > 0 ? 'today' : 'upcoming';
            saveModulePrefs();
            renderDashboard();
          },
        },
        el('div', { class: 'pulse-tile-top' }, el('span', null, "Today's Events"), el('span', null, `${dashState.calEvents.length} total`)),
        el('div', { class: 'pulse-tile-value' }, String(todayEvents.length)),
        el('div', { class: 'pulse-tile-sub' }, nextEvent ? `Next: ${nextEvent.title || '(Untitled)'} · ${nextEvent.isAllDay ? nextEvent.startTimeUtc.slice(0, 10) : formatTimeOnly(nextEvent.startTimeUtc)}` : 'No upcoming events')
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'pulse-tile',
          onClick: () => {
            dashState.taskFilter = overdueTasks.length > 0 ? 'overdue' : dueTodayTasks.length > 0 ? 'today' : 'active';
            saveModulePrefs();
            renderDashboard();
          },
        },
        el('div', { class: 'pulse-tile-top' }, el('span', null, 'Pending Tasks'), el('span', null, `${dueTodayTasks.length} today`)),
        el('div', { class: 'pulse-tile-value' }, String(activeTasksAll.length)),
        el(
          'div',
          { class: `pulse-tile-sub ${overdueTasks.length > 0 ? 'pulse-tile-warn' : ''}` },
          overdueTasks.length > 0 ? `${overdueTasks.length} overdue — tap to filter` : dueTodayTasks.length > 0 ? `${dueTodayTasks.length} due today` : 'All caught up'
        )
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'pulse-tile',
          onClick: () => {
            dashState.noteFilter = pinnedNotes.length > 0 ? 'pinned' : 'recent';
            saveModulePrefs();
            renderDashboard();
          },
        },
        el('div', { class: 'pulse-tile-top' }, el('span', null, 'Notes & Diary'), el('span', null, `${pinnedNotes.length} pinned`)),
        el('div', { class: 'pulse-tile-value' }, String(dashState.notes.length)),
        el(
          'div',
          { class: 'pulse-tile-sub' },
          dashState.notes.length > 0
            ? `Latest: ${dashState.notes[0]?.title || 'Diary entry'}`
            : 'No synced notes yet'
        )
      ),
      el(
        'button',
        {
          type: 'button',
          class: 'pulse-tile',
          onClick: openRelaysAndCacheModal,
        },
        el('div', { class: 'pulse-tile-top' }, el('span', null, 'Nostr Network'), el('span', null, signerState.signerType?.toUpperCase() || 'Cached')),
        el('div', { class: 'pulse-tile-value' }, `${getEffectiveRelays().length} relays`),
        el(
          'div',
          { class: 'pulse-tile-sub' },
          dashState.relayStats
            ? `${dashState.relayStats.eoseCount}/${dashState.relayStats.totalRelays} responded · Manage ⚙`
            : 'IndexedDB offline cache active'
        )
      )
    );

    // 3. Today's Focus Strip (only when there are immediate priorities or pinned notes)
    const focusPills = [];
    for (const ev of todayEvents.slice(0, 3)) {
      const st = computeCardSurfaceStyle(argbToCssHex(ev.color, '#6A35F0'), isDark);
      focusPills.push(
        el(
          'a',
          {
            href: config.origins.calendar,
            class: 'focus-pill',
            style: st ? { background: st.background, color: st.color, borderColor: st.borderColor } : null,
          },
          el('span', null, ev.isAllDay ? '📅 Today' : `📅 ${formatTimeOnly(ev.startTimeUtc)}`),
          el('span', { class: 'focus-pill-title' }, ev.title || '(Untitled)')
        )
      );
    }
    for (const t of [...overdueTasks, ...dueTodayTasks].slice(0, 3)) {
      const rawHex = t.color && TASK_COLORS[t.color] ? TASK_COLORS[t.color].hex : null;
      const st = rawHex ? computeCardSurfaceStyle(rawHex, isDark) : null;
      focusPills.push(
        el(
          'a',
          {
            href: config.origins.tasks,
            class: 'focus-pill',
            style: st ? { background: st.background, color: st.color, borderColor: st.borderColor } : null,
          },
          el('span', null, overdueTasks.includes(t) ? '⚑ Overdue' : '☑ Today'),
          el('span', { class: 'focus-pill-title' }, t.title)
        )
      );
    }
    for (const n of pinnedNotes.slice(0, 2)) {
      const rawHex = n.color && NOTE_COLORS[n.color] ? NOTE_COLORS[n.color].hex : null;
      const st = rawHex ? computeCardSurfaceStyle(rawHex, isDark) : null;
      focusPills.push(
        el(
          'a',
          {
            href: config.origins.notes,
            class: 'focus-pill',
            style: st ? { background: st.background, color: st.color, borderColor: st.borderColor } : null,
          },
          el('span', null, '📌'),
          el('span', { class: 'focus-pill-title' }, n.title || 'Pinned note')
        )
      );
    }

    const focusStrip =
      focusPills.length > 0 && !q
        ? el(
            'section',
            { class: 'surface-card dashboard-focus-strip', 'aria-label': 'Focus highlights' },
            el(
              'div',
              { class: 'dashboard-focus-head' },
              el('strong', null, 'Focus Now'),
              el('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } }, 'Today’s schedule, urgent tasks & pinned notes')
            ),
            el('div', { class: 'dashboard-focus-items' }, ...focusPills)
          )
        : null;

    // 4. Filterable 3-Column Color-Continuous Workspace Grid
    const filterByQuery = (text) => !q || String(text || '').toLowerCase().includes(q);

    // Column A: Events
    let filteredEvents;
    if (dashState.calFilter === 'today') {
      filteredEvents = todayEvents;
    } else if (dashState.calFilter === 'all') {
      filteredEvents = [...dashState.calEvents].sort((a, b) => Date.parse(b.startTimeUtc) - Date.parse(a.startTimeUtc));
    } else {
      filteredEvents = upcomingEventsAll;
    }
    filteredEvents = filteredEvents.filter((e) =>
      filterByQuery(`${e.title} ${e.description} ${e.location || ''}`)
    );

    const eventCards = filteredEvents.length
      ? filteredEvents.slice(0, 7).map((ev) => {
          const st = computeCardSurfaceStyle(argbToCssHex(ev.color, '#6A35F0'), isDark);
          const placeAct = ev.place ? resolvePlaceAction(ev.place) : null;
          return el(
            'div',
            {
              class: 'dash-preview-card',
              style: st ? { background: st.background, color: st.color, borderColor: st.borderColor } : null,
            },
            el(
              'a',
              { href: config.origins.calendar, style: { color: 'inherit', textDecoration: 'none' } },
              el('div', { class: 'dash-preview-title' }, ev.title || '(Untitled event)')
            ),
            el(
              'div',
              { class: 'dash-preview-meta', style: { color: st?.mutedColor || 'var(--text-muted)' } },
              el('span', null, ev.isAllDay ? ev.startTimeUtc.slice(0, 10) : formatShortDate(ev.startTimeUtc)),
              ev.recurrence ? el('span', null, `↻ ${ev.recurrence}`) : null,
              ev.location ? el('span', null, `📍 ${ev.location}`) : null,
              placeAct
                ? el(
                    'a',
                    {
                      href: placeAct.primaryHref,
                      ...(placeAct.isAndroid ? {} : { target: '_blank', rel: 'noopener noreferrer' }),
                      style: { color: 'inherit', fontWeight: 700, textDecoration: 'underline' },
                    },
                    placeAct.isAndroid ? 'Roadstr ↗' : 'Map ↗'
                  )
                : null
            )
          );
        })
      : [
          el(
            'div',
            { class: 'dash-preview-card', style: { color: 'var(--text-muted)' } },
            q
              ? 'No matching calendar events.'
              : dashState.calFilter === 'upcoming' && dashState.calEvents.length > 0
              ? `No upcoming events, but ${dashState.calEvents.length} past event(s) are cached — switch to "All".`
              : 'No calendar events found on your active relays yet.'
          ),
        ];

    // Column B: Tasks
    let filteredTasks = activeTasksAll;
    if (dashState.taskFilter === 'today') filteredTasks = dueTodayTasks;
    else if (dashState.taskFilter === 'overdue') filteredTasks = overdueTasks;
    else if (dashState.taskFilter === 'high') filteredTasks = activeTasksAll.filter((t) => (t.priority || 0) >= 2);
    filteredTasks = filteredTasks.filter((t) =>
      filterByQuery(`${t.title} ${t.description || ''} ${(t.tags || []).join(' ')}`)
    );

    const taskCards = filteredTasks.length
      ? filteredTasks.slice(0, 7).map((t) => {
          const rawHex = t.color && TASK_COLORS[t.color] ? TASK_COLORS[t.color].hex : null;
          const st = rawHex ? computeCardSurfaceStyle(rawHex, isDark) : null;
          return el(
            'a',
            {
              href: config.origins.tasks,
              class: 'dash-preview-card',
              style: st ? { background: st.background, color: st.color, borderColor: st.borderColor } : null,
            },
            el('div', { class: 'dash-preview-title' }, t.title),
            el(
              'div',
              { class: 'dash-preview-meta', style: { color: st?.mutedColor || 'var(--text-muted)' } },
              t.dueDate ? el('span', null, `◷ ${formatShortDate(t.dueDate)}`) : el('span', null, 'No due date'),
              t.priority ? el('span', null, `⚑ P${t.priority}`) : null,
              t.mirrorToCalendar ? el('span', null, '📅') : null,
              t.tags?.length ? el('span', null, t.tags.map((g) => `#${g}`).join(' ')) : null
            )
          );
        })
      : [
          el(
            'div',
            { class: 'dash-preview-card', style: { color: 'var(--text-muted)' } },
            q ? 'No matching tasks.' : 'All caught up for this filter.'
          ),
        ];

    // Column C: Notes & Diary
    let filteredNotes = [...dashState.notes].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    if (dashState.noteFilter === 'pinned') filteredNotes = filteredNotes.filter((n) => n.isPinned);
    else if (dashState.noteFilter === 'checklists') filteredNotes = filteredNotes.filter((n) => n.isChecklist);
    else if (dashState.noteFilter === 'diary') filteredNotes = filteredNotes.filter((n) => n.isDiaryEntry);
    filteredNotes = filteredNotes.filter((n) =>
      filterByQuery(`${n.title || ''} ${plainNoteExcerpt(n, 240)} ${(n.tags || []).join(' ')}`)
    );

    const noteCards = filteredNotes.length
      ? filteredNotes.slice(0, 7).map((n) => {
          const rawHex = n.color && NOTE_COLORS[n.color] ? NOTE_COLORS[n.color].hex : null;
          const st = rawHex ? computeCardSurfaceStyle(rawHex, isDark) : null;
          const excerpt = plainNoteExcerpt(n, 120);
          return el(
            'a',
            {
              href: config.origins.notes,
              class: 'dash-preview-card',
              style: st ? { background: st.background, color: st.color, borderColor: st.borderColor } : null,
            },
            el(
              'div',
              { class: 'dash-preview-title' },
              `${n.isPinned ? '📌 ' : ''}${n.title || (n.isDiaryEntry ? 'Diary entry' : '(Untitled note)')}`
            ),
            excerpt
              ? el(
                  'div',
                  { class: 'dash-preview-excerpt', style: { color: st?.mutedColor || 'var(--text-secondary)' } },
                  excerpt
                )
              : null,
            el(
              'div',
              { class: 'dash-preview-meta', style: { color: st?.mutedColor || 'var(--text-muted)' } },
              el('span', null, n.isChecklist ? '☑ Checklist' : n.isDiaryEntry ? '◷ Diary' : '✎ Note'),
              n.attachments?.length ? el('span', null, `📎 ${n.attachments.length}`) : null,
              el('span', null, new Date(n.updatedAt).toLocaleDateString())
            )
          );
        })
      : [
          el(
            'div',
            { class: 'dash-preview-card', style: { color: 'var(--text-muted)' } },
            q ? 'No matching notes.' : 'No notes for this filter.'
          ),
        ];

    const makeFilterRow = (items, activeId, onPick) =>
      el(
        'div',
        { class: 'dashboard-filter-row' },
        ...items.map(([id, label]) =>
          el(
            'button',
            {
              type: 'button',
              class: `chip ${activeId === id ? 'active' : ''}`,
              onClick: () => {
                onPick(id);
                saveModulePrefs();
                renderDashboard();
              },
            },
            label
          )
        )
      );

    const grid = el(
      'div',
      { class: 'dashboard-grid' },
      el(
        'section',
        { class: 'surface-card dashboard-column' },
        el(
          'div',
          { class: 'dashboard-col-header' },
          el(
            'div',
            { class: 'dashboard-col-brand' },
            el('img', { src: './icons/calendar-192.png', alt: '' }),
            el('strong', null, `Events (${filteredEvents.length})`)
          ),
          el('a', { href: config.origins.calendar, class: 'chip', style: { textDecoration: 'none' } }, 'Open ↗')
        ),
        makeFilterRow(
          [
            ['upcoming', 'Upcoming'],
            ['today', `Today (${todayEvents.length})`],
            ['all', `All (${dashState.calEvents.length})`],
          ],
          dashState.calFilter,
          (id) => {
            dashState.calFilter = id;
          }
        ),
        el('div', { class: 'dashboard-cards' }, ...eventCards)
      ),
      el(
        'section',
        { class: 'surface-card dashboard-column' },
        el(
          'div',
          { class: 'dashboard-col-header' },
          el(
            'div',
            { class: 'dashboard-col-brand' },
            el('img', { src: './icons/tasks-192.png', alt: '' }),
            el('strong', null, `Tasks (${filteredTasks.length})`)
          ),
          el('a', { href: config.origins.tasks, class: 'chip', style: { textDecoration: 'none' } }, 'Open ↗')
        ),
        makeFilterRow(
          [
            ['active', 'Active'],
            ['today', `Today (${dueTodayTasks.length})`],
            ['overdue', `Overdue (${overdueTasks.length})`],
            ['high', 'High'],
          ],
          dashState.taskFilter,
          (id) => {
            dashState.taskFilter = id;
          }
        ),
        el('div', { class: 'dashboard-cards' }, ...taskCards)
      ),
      el(
        'section',
        { class: 'surface-card dashboard-column' },
        el(
          'div',
          { class: 'dashboard-col-header' },
          el(
            'div',
            { class: 'dashboard-col-brand' },
            el('img', { src: './icons/notes-192.png', alt: '' }),
            el('strong', null, `Notes (${filteredNotes.length})`)
          ),
          el('a', { href: config.origins.notes, class: 'chip', style: { textDecoration: 'none' } }, 'Open ↗')
        ),
        makeFilterRow(
          [
            ['recent', 'Recent'],
            ['pinned', `Pinned (${pinnedNotes.length})`],
            ['checklists', 'Checklists'],
            ['diary', 'Diary'],
          ],
          dashState.noteFilter,
          (id) => {
            dashState.noteFilter = id;
          }
        ),
        el('div', { class: 'dashboard-cards' }, ...noteCards)
      )
    );

    // 5. Extensible Echoes Suite & Planned Modules (including future Nostr Email)
    const ecoCards = SUITE_MODULES.map((mod) => {
      const isPlanned = mod.status === 'planned';
      const countBadge =
        mod.id === 'calendar'
          ? `${dashState.calEvents.length} events`
          : mod.id === 'tasks'
          ? `${activeTasksAll.length} active`
          : mod.id === 'notes'
          ? `${dashState.notes.length} notes`
          : 'Planned';
      const originHref = config.origins[mod.id] || null;

      return el(
        'article',
        { class: `eco-module-card ${isPlanned ? 'planned' : ''}` },
        el(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          el(
            'div',
            { class: 'eco-module-top' },
            mod.icon
              ? el('span', { class: 'eco-module-icon' }, el('img', { src: mod.icon, alt: '', width: 34, height: 34 }))
              : el('span', { class: 'eco-module-icon mail-badge', 'aria-hidden': 'true' }, '✉'),
            el(
              'div',
              { style: { minWidth: '0' } },
              el('strong', { style: { display: 'block', fontSize: '0.92rem' } }, mod.name),
              el('span', { style: { fontSize: '0.73rem', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' } }, countBadge)
            )
          ),
          el('p', { class: 'eco-module-desc' }, mod.description)
        ),
        el(
          'div',
          { class: 'eco-module-actions' },
          !isPlanned && originHref
            ? el('a', { href: originHref, class: 'btn btn-tonal', style: { minHeight: '32px', padding: '4px 12px', fontSize: '0.82rem' } }, 'Launch')
            : el('button', {
                type: 'button',
                class: 'btn btn-tonal',
                style: { minHeight: '32px', padding: '4px 12px', fontSize: '0.82rem' },
                onClick: openMailRoadmapModal,
              }, 'Roadmap & Spec'),
          mod.apkUrl
            ? el('a', {
                href: mod.apkUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                class: 'chip',
                style: { textDecoration: 'none', fontSize: '0.75rem' },
              }, 'Android APK')
            : el('span', { class: 'chip', style: { fontSize: '0.73rem' } }, 'Android + Web')
        )
      );
    });

    const ecosystem = el(
      'section',
      { class: 'surface-card dashboard-ecosystem', 'aria-label': 'Echoes Suite modules' },
      el(
        'div',
        { class: 'dashboard-eco-head' },
        el(
          'div',
          null,
          el('strong', { style: { fontSize: '0.98rem' } }, 'Echoes Workspace Modules'),
          el('div', { style: { fontSize: '0.8rem', color: 'var(--text-muted)' } }, 'One Nostr identity across independent PWAs & Android apps — extensible for upcoming Nostr Mail.')
        ),
        el('button', { type: 'button', class: 'chip', onClick: openRelaysAndCacheModal }, '⚙ Relays & Cache')
      ),
      el('div', { class: 'dashboard-eco-grid' }, ...ecoCards)
    );

    dashEl.append(...[hero, pulseGrid, focusStrip, grid, ecosystem].filter(Boolean));

    if (prevFocusWasSearch) {
      const restored = document.getElementById('portal-dash-search');
      if (restored) {
        restored.focus();
        if (prevSelStart != null) restored.setSelectionRange(prevSelStart, prevSelStart);
      }
    }
  };

  const refreshDashboardFromRelays = async (pubkeyHex, force = false) => {
    if (isSyncing) return;
    if (!signerManager.getState().isConnected) return;

    // Respect fresh local cache unless user explicitly forced refresh
    if (!force && dashState.lastSyncedAt && Date.now() - dashState.lastSyncedAt < CACHE_TTL_MS) {
      return;
    }

    isSyncing = true;
    syncBannerNote = 'Discovering relays & decrypting locally via Nostr…';
    setSyncButtonVisualState(syncBtn, 'syncing');
    renderDashboard();

    pool?.closeAll();
    pool = new RelayPool();
    // After a sign-out or account switch this refresh must not touch the new account's data
    const refreshPool = pool;
    const isCurrent = () => activePubkeyHex === pubkeyHex && pool === refreshPool;

    const seedRelays = getEffectiveRelays();
    const [profile, nip65] = await Promise.all([
      fetchProfile(refreshPool, pubkeyHex, seedRelays).catch(() => null),
      fetchNip65Relays(refreshPool, pubkeyHex, seedRelays).catch(() => []),
    ]);
    if (!isCurrent()) return;
    if (profile) {
      currentProfile = profile;
      updateAccountButton(pubkeyHex);
    }
    if (nip65.length > 0) {
      dashState.nip65Relays = sanitizeRelayList(nip65, 12);
    }

    const relays = getEffectiveRelays();
    dashState.relays = relays;

    try {
      // Clean independent parallel queries per protocol, each paged past the relay's per-REQ cap
      const [res30078, resTasks, resCompat] = await Promise.all([
        refreshPool.fetchAllEvents(
          relays,
          { authors: [pubkeyHex], kinds: [CALENDAR_EVENT_KIND] },
          {
            timeoutMs: 12_000,
            maxEvents: 20_000,
            maxAggregateChars: 48 * 1024 * 1024,
            keep: (ev) => {
              const d = getDTag(ev);
              return d != null && !d.startsWith('astraea-invite:') && !d.startsWith('checkmarks:');
            },
          }
        ),
        refreshPool.fetchAllEvents(
          relays,
          { authors: [pubkeyHex], kinds: [TASK_EVENT_KIND] },
          {
            timeoutMs: 12_000,
            maxEvents: 10_000,
            keep: (ev) => Boolean(getDTag(ev)?.startsWith(TASK_DTAG_PREFIX)),
          }
        ),
        refreshPool.fetchAllEvents(
          relays,
          {
            authors: [pubkeyHex],
            kinds: [
              FORMSTR_CALENDAR_LIST_KIND,
              FORMSTR_PRIVATE_EVENT_KIND,
              NIP52_DATE_EVENT_KIND,
              NIP52_TIME_EVENT_KIND,
            ],
          },
          { timeoutMs: 12_000, maxEvents: 10_000 }
        ),
      ]);

      const eventsPerRelay = [res30078, resTasks, resCompat].flatMap((r) => Object.values(r.eventsByRelay));
      const eoseSet = new Set([
        ...(res30078.eoseRelays || []),
        ...(resTasks.eoseRelays || []),
        ...(resCompat.eoseRelays || []),
      ]);

      const calMap = new Map();
      const tasks = [];
      const notes = [];
      const formstrRawByCoord = new Map();
      const formstrLists = [];

      // Nostr events are immutable, so items decrypted in an earlier refresh are reused by
      // event id instead of asking the signer again.
      const byEventId = (items) => new Map(items.filter((x) => x.nostrEventId).map((x) => [x.nostrEventId, x]));
      const knownEvents = byEventId(dashState.calEvents);
      const knownTasks = byEventId(dashState.tasks);
      const knownNotes = byEventId(dashState.notes);
      const knownTombstones = new Set(dashState.tombstoneIds);
      const tombstoneIds = [];

      const isNativeCalendarEvent = (ev) =>
        ev.kind === CALENDAR_EVENT_KIND && getDTag(ev).startsWith(CALENDAR_DTAG_PREFIX);
      const byCoord = groupCandidatesByCoordinate(eventsPerRelay, { maxCoordinates: 20_000 });
      const newestEvents = newestAuthenticEvents(byCoord, { expectedPubkey: pubkeyHex }, {
        // Items decrypted earlier were verified then
        findKnown: (ev) =>
          knownTombstones.has(ev.id) ||
          (isNativeCalendarEvent(ev) && knownEvents.has(ev.id)) ||
          (ev.kind === TASK_EVENT_KIND && knownTasks.has(ev.id)) ||
          (ev.kind === NOTE_EVENT_KIND && knownNotes.has(ev.id)),
      });
      for await (const { ev } of newestEvents) {
        if (!isCurrent()) return;
        const isNativeEvent = isNativeCalendarEvent(ev);
        if (knownTombstones.has(ev.id)) {
          tombstoneIds.push(ev.id);
          continue;
        }
        if (isNativeEvent && knownEvents.has(ev.id)) {
          const known = knownEvents.get(ev.id);
          calMap.set(known.id, known);
          continue;
        }
        if (ev.kind === TASK_EVENT_KIND && knownTasks.has(ev.id)) {
          tasks.push(knownTasks.get(ev.id));
          continue;
        }
        if (ev.kind === NOTE_EVENT_KIND && !isNativeEvent) {
          if (knownNotes.has(ev.id)) {
            notes.push(knownNotes.get(ev.id));
            continue;
          }
          // Outbound share copies and plaintext records of other apps are not notes
          if (ev.tags.some((t) => t[0] === 'p') || !looksLikeNip44Payload(ev.content)) continue;
        }
        const d = getDTag(ev) || '';
        if (ev.kind === FORMSTR_PRIVATE_EVENT_KIND) {
          formstrRawByCoord.set(`${ev.kind}:${pubkeyHex}:${d}`, ev);
          continue;
        }
        if (ev.kind === NIP52_DATE_EVENT_KIND || ev.kind === NIP52_TIME_EVENT_KIND) {
          const p = decodeNip52Event(ev);
          if (p) calMap.set(p.id, p);
          continue;
        }
        try {
          const pt = await signerManager.nip44Decrypt(pubkeyHex, ev.content);
          const obj = JSON.parse(pt);
          if (ev.kind === CALENDAR_EVENT_KIND && d.startsWith(CALENDAR_DTAG_PREFIX)) {
            const parsed = eventFromJson(obj);
            if (eventDTag(parsed.id) !== d) continue;
            if (parsed.deleted) tombstoneIds.push(ev.id);
            else calMap.set(parsed.id, { ...parsed, nostrEventId: ev.id });
          } else if (ev.kind === FORMSTR_CALENDAR_LIST_KIND) {
            const list = decodeFormstrCalendarList(d, pt, ev.id, ev.created_at);
            if (list) formstrLists.push(list);
          } else if (ev.kind === TASK_EVENT_KIND && d.startsWith(TASK_DTAG_PREFIX)) {
            const parsed = taskFromJson(obj);
            if (taskDTag(parsed.id) !== d) continue;
            if (parsed.deleted) tombstoneIds.push(ev.id);
            else tasks.push({ ...parsed, nostrEventId: ev.id });
          } else if (ev.kind === NOTE_EVENT_KIND) {
            const parsed = noteFromJson(obj);
            if (parsed.id === d) notes.push({ ...parsed, nostrEventId: ev.id });
          }
        } catch {
          // Foreign or undecryptable. If the signer failed on an update, keep the older copy
          const older = (items, prefix) => items.find((x) => prefix + x.id === d);
          if (isNativeEvent) {
            const known = older(dashState.calEvents, CALENDAR_DTAG_PREFIX);
            if (known) calMap.set(known.id, known);
          } else if (ev.kind === TASK_EVENT_KIND || ev.kind === NOTE_EVENT_KIND) {
            const isTask = ev.kind === TASK_EVENT_KIND;
            const known = isTask ? older(dashState.tasks, TASK_DTAG_PREFIX) : older(dashState.notes, '');
            if (known) (isTask ? tasks : notes).push(known);
          }
        }
      }

      for (const list of formstrLists) {
        for (const ref of list.eventRefs) {
          const fev = formstrRawByCoord.get(`${ref.kind}:${ref.authorPubkey}:${ref.eventDTag}`);
          if (!fev || !ref.viewKey) continue;
          try {
            const parsed = await decryptFormstrPrivateEvent(fev, ref.viewKey, 'UTC', list.color);
            if (parsed && !calMap.has(parsed.id)) calMap.set(parsed.id, parsed);
          } catch {
            /* ignore */
          }
        }
      }

      if (!isCurrent()) return;
      dashState.calEvents = [...calMap.values()];
      dashState.tasks = tasks;
      dashState.notes = notes;
      dashState.tombstoneIds = tombstoneIds;
      dashState.lastSyncedAt = Date.now();
      dashState.relayStats = { eoseCount: eoseSet.size, totalRelays: relays.length };
      syncBannerNote = null;
      await persistDashboardCache();
      setSyncButtonVisualState(syncBtn, 'done');
      if (force) {
        toast.show(
          `Dashboard synced (${dashState.calEvents.length} events · ${dashState.tasks.length} tasks · ${dashState.notes.length} notes).`,
          { tone: 'success' }
        );
      }
    } catch (err) {
      if (!isCurrent()) return;
      syncBannerNote = `Offline / relay refresh issue: ${err?.message || 'showing cached data'}`;
      setSyncButtonVisualState(syncBtn, 'error');
      if (force) toast.show(syncBannerNote, { tone: 'warn' });
    } finally {
      if (isCurrent()) {
        isSyncing = false;
        renderDashboard();
      }
    }
  };

  const enterDashboard = async (pubkeyHex, { forceRefresh = false } = {}) => {
    if (activePubkeyHex !== pubkeyHex) {
      // Abandon a refresh still running for the previous account
      pool?.closeAll();
      pool = null;
      isSyncing = false;
      syncBannerNote = null;
    }
    activePubkeyHex = pubkeyHex;
    const hadCache = await hydrateFromCache(pubkeyHex);
    updateAccountButton(pubkeyHex);
    // Render immediately from IndexedDB cache — zero waiting when returning to Portal!
    renderDashboard();
    // Refresh in background only if forced, uncached, or cache TTL expired
    const cacheStale = !hadCache || !dashState.lastSyncedAt || Date.now() - dashState.lastSyncedAt >= CACHE_TTL_MS;
    if (forceRefresh || cacheStale) {
      refreshDashboardFromRelays(pubkeyHex, forceRefresh).catch(() => {});
    }
  };

  const openSignIn = () => {
    openSignerModal({
      appId: 'portal',
      appName: 'Echoes',
      signerManager,
      profileClientId,
      customProfileTemplate,
      onProfileClientChange: saveProfileClientPref,
      onToast: (m, o) => toast.show(m, o),
      onConnected: async ({ signerType, pubkeyHex, nip46Session, profileClientId: cid, customProfileTemplate: tpl }) => {
        if (cid) await saveProfileClientPref({ profileClientId: cid, customProfileTemplate: tpl });
        await sessionStore.setSession({ signerType, pubkeyHex, nip46Session });
        await enterDashboard(pubkeyHex, { forceRefresh: false });
      },
    });
  };

  const openAccountMenu = () => {
    openAccountMenuModal({
      appName: 'Echoes',
      config,
      signerState: signerManager.getState(),
      profile: currentProfile,
      storageLocked: false,
      encryptionEnabled: false,
      profileClientId,
      customProfileTemplate,
      onProfileClientChange: saveProfileClientPref,
      onSignIn: openSignIn,
      onSwitchAccount: openSignIn,
      onLockWorkspace: () => {},
      onDisconnectSigner: () => showLanding(false),
      onDeleteLocalData: () => showLanding(true),
    });
  };

  authBtn?.addEventListener('click', () => {
    if (activePubkeyHex) openAccountMenu();
    else openSignIn();
  });
  heroSignInBtn?.addEventListener('click', openSignIn);
  syncBtn?.addEventListener('click', () => {
    if (activePubkeyHex) refreshDashboardFromRelays(activePubkeyHex, true);
  });

  // Auto-restore dashboard INSTANTLY from IndexedDB cache before connecting signer!
  const savedSession = await sessionStore.getSession();
  if (savedSession?.pubkeyHex) {
    activePubkeyHex = savedSession.pubkeyHex;
    const hadCache = await hydrateFromCache(savedSession.pubkeyHex);
    if (hadCache) {
      updateAccountButton(savedSession.pubkeyHex);
      renderDashboard();
    }
    const restorer = createSessionRestorer({
      sessionStore,
      signerManager,
      appId: 'portal',
      toast,
      onSignIn: openSignIn,
      onRestored: ({ pubkeyHex }) => enterDashboard(pubkeyHex, { forceRefresh: false }),
    });
    window.addEventListener('online', () => restorer.restore());
    // Without a cache there is no dashboard to show yet: stay on the landing page, but keep
    // the saved session so that Retry can still use it.
    if (!(await restorer.restore()) && !hadCache) activePubkeyHex = null;
  }
}

bootPortal();
