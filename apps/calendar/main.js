import {
  el,
  clearNode,
  loadRuntimeConfig,
  DiagnosticsLogger,
  I18n,
  SUPPORTED_LOCALES,
  DEFAULT_PROFILE_CLIENT_ID,
  normalizeSecureRelayUrl,
  sanitizeRelayList,
  resolvePlaceAction,
  nextMonotonicTimestampMs,
  isHex64,
  truncatePubkey,
} from './packages/echoes_core/index.js';
import { npubEncode, npubDecode } from './packages/echoes_crypto/index.js';
import { RelayPool, fetchProfile, fetchNip65Relays, resolveNip05 } from './packages/echoes_nostr/index.js';
import { SignerManager } from './packages/echoes_signer/index.js';
import {
  AccountStorage,
  OriginSessionStore,
  inspectBrowserStorage,
  requestPersistentStorage,
} from './packages/echoes_storage/index.js';
import { SyncEngine } from './packages/echoes_sync/index.js';
import {
  CALENDAR_APP_ACCENTS,
  CALENDAR_EVENT_COLORS,
  argbToCssHex,
  computeCardSurfaceStyle,
  attachSpringPillSlider,
  mountAppShell,
  openSignerModal,
  openAccountMenuModal,
  openCommandPalette,
  showModal,
  ToastHost,
  createSessionRestorer,
} from './packages/echoes_design/index.js';
import { PwaManager, ReminderScheduler, ShortcutRegistry } from './packages/echoes_platform/index.js';
import {
  DEFAULT_CALENDAR_RELAYS,
  SUGGESTED_CALENDAR_RELAYS,
  REMINDER_PRESETS_MINUTES,
  PLACE_SCHEMA_ID,
  createCalendarEvent,
  expandOccurrences,
  exportCalendarData,
  importCalendarData,
  CalendarSyncService,
} from './integrations/astraea/index.js';

const APP_ID = 'calendar';
const APP_NAME = 'Echoes Calendar';

const COMMON_TIMEZONES = [
  'UTC',
  'Europe/Rome',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Europe/Madrid',
  'Europe/Warsaw',
  'Europe/Athens',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Sao_Paulo',
  'Asia/Tokyo',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Australia/Sydney',
];

function localDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function toDatetimeLocalValue(isoUtc) {
  const d = new Date(isoUtc);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function toDateValue(isoUtc) {
  const d = new Date(isoUtc);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function isMirroredTask(ev) {
  return typeof ev.description === 'string' && (ev.description.startsWith('Task from Echoes Tasks') || ev.description === 'Kairos task');
}

/** Settings that belong to one account and must not carry over to the next one. */
function defaultAccountSettings() {
  return { relays: [...DEFAULT_CALENDAR_RELAYS], relaysCustomized: false, homeRelayUrl: null };
}

class CalendarApp {
  constructor() {
    this.logger = new DiagnosticsLogger(APP_ID);
    this.i18n = new I18n('./locales');
    this.relayPool = new RelayPool();
    this.signerManager = new SignerManager();
    this.shortcuts = new ShortcutRegistry();
    this.toast = new ToastHost();
    this.reminders = new ReminderScheduler({
      onReminderFire: (item) => {
        this.toast.show(`Reminder: ${item.title}`, { tone: 'warn', durationMs: 10_000 });
      },
    });
    this.config = null;
    this.sessionStore = null;
    this.storage = null;
    this.syncService = null;
    this.syncEngine = null;
    this.sessionRestorer = null;
    this.shell = null;
    this.pwa = null;

    this.state = {
      viewMode: 'month', // month | week | day | agenda
      agendaScope: 'upcoming', // upcoming | all
      focusedDate: new Date(),
      selectedDate: new Date(),
      selectedEventId: null,
      searchQuery: '',
      showNativeEvents: true,
      showMirroredTasks: true,
      events: [],
      profile: null,
      lastSyncSummary: null,
      lastDeletedUndo: null,
      hasUnsavedEdit: false,
      settings: {
        ...defaultAccountSettings(),
        theme: 'dark',
        accent: 'bitcoin',
        locale: 'system',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        notificationsEnabled: true,
        profileClientId: DEFAULT_PROFILE_CLIENT_ID,
        customProfileTemplate: '',
      },
    };
    this.viewTabsEl = null;
    this.viewTabsSlider = null;
    this.viewTabButtons = new Map();
    this.workspaceContentEl = null;
    this.periodTitleEl = null;
  }

  async init() {
    this.config = await loadRuntimeConfig('./echoes-config.json');
    this.sessionStore = await new OriginSessionStore(APP_ID).open();
    const savedTheme = (await this.sessionStore.getPreference('theme', 'dark')) || 'dark';
    const savedAccent = (await this.sessionStore.getPreference('accent', 'bitcoin')) || 'bitcoin';
    const savedLocale = (await this.sessionStore.getPreference('locale', 'system')) || 'system';
    const savedClient = (await this.sessionStore.getPreference('profileClientId', DEFAULT_PROFILE_CLIENT_ID)) || DEFAULT_PROFILE_CLIENT_ID;
    const savedCustomTpl = (await this.sessionStore.getPreference('customProfileTemplate', '')) || '';
    this.state.settings.theme = savedTheme;
    this.state.settings.accent = savedAccent;
    this.state.settings.locale = savedLocale;
    this.state.settings.profileClientId = savedClient;
    this.state.settings.customProfileTemplate = savedCustomTpl;
    this.applyTheme();
    await this.i18n.init(savedLocale);

    this.pwa = new PwaManager({
      swUrl: './sw.js',
      hasUnsavedChanges: () => this.state.hasUnsavedEdit,
      onUpdateReady: (apply) => {
        this.toast.show('A new version of Echoes Calendar is ready.', {
          tone: 'info',
          actionLabel: 'Update now',
          onAction: () => {
            if (!apply()) {
              this.toast.show('Save or close your active editor before updating.', { tone: 'warn' });
            }
          },
          durationMs: 0,
        });
      },
    });
    this.pwa.init();

    this.mountShell();
    this.registerShortcuts();

    // Restore prior session metadata (NIP-07 or NIP-46 in IndexedDB)
    const savedSession = await this.sessionStore.getSession();
    await this.openAccountWorkspace(savedSession?.pubkeyHex || null);

    this.sessionRestorer = createSessionRestorer({
      sessionStore: this.sessionStore,
      signerManager: this.signerManager,
      appId: APP_ID,
      toast: this.toast,
      logger: this.logger,
      onSignIn: () => this.openSignIn(),
      onRestored: async ({ pubkeyHex, accountChanged }) => {
        if (accountChanged) await this.openAccountWorkspace(pubkeyHex);
        this.refreshProfile(pubkeyHex);
        this.discoverUserRelaysAndSync(pubkeyHex, false).catch(() => {});
      },
    });
    this.sessionRestorer.restore();

    window.addEventListener('online', () => {
      if (this.signerManager.getState().isConnected) this.syncNow(false).catch(() => {});
      else this.sessionRestorer.restore();
    });
  }

  applyTheme() {
    document.documentElement.dataset.theme = this.state.settings.theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.accent = CALENDAR_APP_ACCENTS[this.state.settings.accent]
      ? this.state.settings.accent
      : 'bitcoin';
  }

  getAllRelays() {
    const combined = [...(this.state.settings.relays || [])];
    if (this.state.settings.homeRelayUrl) combined.push(this.state.settings.homeRelayUrl);
    return sanitizeRelayList(combined, 16);
  }

  mountShell() {
    const root = document.getElementById('app');
    this.shell = mountAppShell({
      root,
      appId: APP_ID,
      appName: APP_NAME,
      iconSrc: './icons/icon-192.png',
      config: this.config,
      navItems: [
        { id: 'month', icon: '▦', label: 'Month', active: true, onClick: () => this.setViewMode('month') },
        { id: 'week', icon: '▤', label: 'Week', onClick: () => this.setViewMode('week') },
        { id: 'day', icon: '◫', label: 'Day', onClick: () => this.setViewMode('day') },
        { id: 'agenda', icon: '☰', label: 'Agenda', onClick: () => this.setViewMode('agenda') },
      ],
      onSyncClick: () => this.syncNow(true),
      onSettingsClick: () => this.openSettingsModal(),
      onAccountClick: () => this.openAccountMenu(),
      onCommandPaletteClick: () => this.openCommands(),
      onFabClick: () => this.openEventEditor(),
      fabLabel: 'New event',
    });

    this.signerManager.onChange(() => {
      this.updateChromeState();
    });
  }

  registerShortcuts() {
    this.shortcuts.register({
      id: 'cmd-palette',
      key: 'k',
      ctrlOrMeta: true,
      allowInInput: true,
      description: 'Open command palette',
      action: () => this.openCommands(),
    });
    this.shortcuts.register({
      id: 'new-event',
      key: 'n',
      description: 'Create new event',
      group: 'Calendar',
      action: () => this.openEventEditor(),
    });
    this.shortcuts.register({
      id: 'today',
      key: 't',
      description: 'Jump to today',
      group: 'Calendar',
      action: () => this.goToday(),
    });
    this.shortcuts.register({ id: 'view-month', key: '1', description: 'Month view', group: 'Views', action: () => this.setViewMode('month') });
    this.shortcuts.register({ id: 'view-week', key: '2', description: 'Week view', group: 'Views', action: () => this.setViewMode('week') });
    this.shortcuts.register({ id: 'view-day', key: '3', description: 'Day view', group: 'Views', action: () => this.setViewMode('day') });
    this.shortcuts.register({ id: 'view-agenda', key: '4', description: 'Agenda view', group: 'Views', action: () => this.setViewMode('agenda') });
    this.shortcuts.register({ id: 'prev', key: 'arrowleft', description: 'Previous period', group: 'Navigation', action: () => this.stepPeriod(-1) });
    this.shortcuts.register({ id: 'next', key: 'arrowright', description: 'Next period', group: 'Navigation', action: () => this.stepPeriod(1) });
    this.shortcuts.register({ id: 'help', key: '?', shift: true, description: 'Keyboard shortcuts', group: 'General', action: () => this.openShortcutsHelp() });
    this.shortcuts.attach();
  }

  async openAccountWorkspace(pubkeyHex) {
    if (this.syncEngine) this.syncEngine.dispose();
    const previousPubkey = this.storage?.pubkeyHex;
    if (this.storage) await this.storage.close();

    this.storage = await new AccountStorage(APP_ID, pubkeyHex).open();
    // Relays chosen before the first sign-in are kept
    if (previousPubkey && previousPubkey !== this.storage.pubkeyHex) {
      Object.assign(this.state.settings, defaultAccountSettings());
      this.state.events = [];
      this.state.selectedEventId = null;
      this.state.searchQuery = '';
      this.state.lastSyncSummary = null;
      this.state.lastDeletedUndo = null;
    }
    this.storage.onTabEvent((msg) => {
      if (msg.type === 'record_updated' || msg.type === 'record_deleted') {
        this.reloadEvents().catch(() => {});
      } else if (msg.type === 'locked' || msg.type === 'encryption_changed') {
        this.reloadEvents().catch(() => {});
      } else if (msg.type === 'data_wiped') {
        window.location.reload();
      }
    });

    const savedSettings = await this.storage.getKv('settings');
    if (savedSettings) {
      this.state.settings = { ...this.state.settings, ...savedSettings };
      // Upgrade older 2-relay default profiles automatically unless user explicitly customized relays
      if (!savedSettings.relaysCustomized) {
        const merged = sanitizeRelayList([...(this.state.settings.relays || []), ...DEFAULT_CALENDAR_RELAYS], 16);
        if (merged.length !== (this.state.settings.relays || []).length) {
          this.state.settings.relays = merged;
          await this.storage.setKv('settings', this.state.settings);
        }
      }
    }
    this.applyTheme();
    this.reminders.setEnabled(this.state.settings.notificationsEnabled !== false);

    this.syncService = new CalendarSyncService({
      storage: this.storage,
      relayPool: this.relayPool,
      signerManager: this.signerManager,
      logger: this.logger,
    });
    this.syncEngine = new SyncEngine({
      storage: this.storage,
      signerManager: this.signerManager,
      logger: this.logger,
      onStatusChange: () => this.updateChromeState(),
      onPullProgress: () => this.showPulledEvents(),
      pullRemote: async (relays, opts) => {
        const res = await this.syncService.pullRemote(relays, opts);
        this.state.lastSyncSummary = { ...res, syncedAt: Date.now() };
        if (res.mergedCount > 0) await this.reloadEvents();
        else this.renderSidebar();
        return res;
      },
      redeliver: (event, relays) => this.relayPool.publishEvent(relays, event),
      processQueueItem: async (item, relays) => {
        const rec = await this.storage.getRecord(item.recordId);
        if (!rec) return { done: true };
        const res = await this.syncService.publishNativeEvent(rec, relays);
        if (res.done) await this.reloadEvents();
        return res;
      },
    });

    const cachedProfile = await this.storage.getKv('profile');
    this.state.profile = cachedProfile?.publicKeyHex === pubkeyHex ? cachedProfile : null;
    await this.reloadEvents();
    this.updateChromeState();
  }

  async discoverUserRelaysAndSync(pubkeyHex, userInitiated = false) {
    const { storage } = this;
    try {
      const nip65 = await fetchNip65Relays(this.relayPool, pubkeyHex, this.getAllRelays());
      if (this.storage !== storage) return; // The account was switched meanwhile
      if (nip65.length > 0) {
        const merged = sanitizeRelayList([...this.state.settings.relays, ...nip65], 16);
        if (merged.length !== this.state.settings.relays.length) {
          this.state.settings.relays = merged;
          await this.storage.setKv('settings', this.state.settings);
          this.updateChromeState();
        }
      }
    } catch { /* non-fatal */ }
    await this.syncNow(userInitiated);
  }

  async refreshProfile(pubkeyHex) {
    const { storage } = this;
    try {
      const profile = await fetchProfile(this.relayPool, pubkeyHex, this.getAllRelays());
      if (profile && this.storage === storage) {
        this.state.profile = profile;
        await this.storage.setKv('profile', profile);
        this.updateChromeState();
      }
    } catch { /* non-fatal */ }
  }

  async reloadEvents() {
    if (this.storage.isLocked()) {
      this.state.events = [];
      this.render();
      return;
    }
    await this.loadEventsFromStorage();
    this.rescheduleReminders();
    this.render();
  }

  async loadEventsFromStorage() {
    const all = await this.storage.getAllRecords();
    this.state.events = all
      .filter((e) => !e.deleted)
      .sort((a, b) => Date.parse(a.startTimeUtc) - Date.parse(b.startTimeUtc));
  }

  /** Shows events merged so far without rebuilding the sidebar (keeps search focus). */
  async showPulledEvents() {
    if (this.storage.isLocked()) return;
    await this.loadEventsFromStorage();
    this.renderMainWorkspace();
  }

  rescheduleReminders() {
    const now = Date.now();
    const horizon = now + 24 * 60 * 60 * 1000;
    const items = [];
    for (const ev of this.state.events) {
      if (!ev.reminders?.length) continue;
      const occs = expandOccurrences(ev, now, horizon + 24 * 3600_000, 8);
      for (const occ of occs) {
        for (const rem of ev.reminders) {
          const fireAtMs = occ.startMs - rem.minutesBefore * 60_000;
          items.push({
            key: `${ev.id}:${occ.startMs}:${rem.minutesBefore}`,
            fireAtMs,
            title: ev.title || 'Calendar event',
            body: rem.minutesBefore === 0 ? 'Starting now' : `Starts in ${rem.minutesBefore} min`,
            recordId: ev.id,
          });
        }
      }
    }
    this.reminders.reschedule(items);
  }

  updateChromeState() {
    if (!this.shell) return;
    const s = this.signerManager.getState();
    const syncState = this.syncEngine?.getState() || { running: false, pendingCount: 0, lastError: null };
    this.shell.updateAccount({
      pubkeyHex: s.pubkeyHex,
      profile: this.state.profile,
      signerType: s.signerType,
    });
    this.shell.updateSyncStatus({
      ...syncState,
      isConnected: s.isConnected,
      relayCount: this.getAllRelays().length,
    });
  }

  async syncNow(userInitiated = false) {
    if (this.storage.isLocked()) return;
    const relays = this.getAllRelays();
    if (!this.signerManager.getState().isConnected) {
      if (userInitiated) this.openSignIn();
      return;
    }
    if (relays.length === 0) {
      if (userInitiated) this.toast.show('Configure at least one relay in Settings to sync.', { tone: 'warn' });
      return;
    }
    const res = await this.syncEngine.runSync({ force: userInitiated, relays });
    const pd = res.pullDetails || this.state.lastSyncSummary;
    if (userInitiated) {
      if (res.ok) {
        if (this.state.events.length === 0 && pd) {
          const eoseN = pd.eoseRelays?.length ?? 0;
          const totalR = pd.relaysQueried ?? relays.length;
          if (pd.decryptErrors > 0) {
            this.toast.show(
              `Found ${pd.epochsCount} calendar event(s) on relays, but ${pd.decryptErrors} failed NIP-44 decryption (${pd.lastErrorCode || 'signer error'}).`,
              { tone: 'warn', actionLabel: 'Diagnostics', onAction: () => this.openSyncDiagnosticsModal(), durationMs: 9000 }
            );
          } else {
            this.toast.show(
              `Synced ${eoseN}/${totalR} relays (${pd.raw30078Count ?? pd.rawCount} kind-30078, ${pd.epochsCount} Astraea, ${pd.formstrCount ?? 0} Formstr).`,
              { tone: 'info', actionLabel: 'Diagnostics', onAction: () => this.openSyncDiagnosticsModal(), durationMs: 9000 }
            );
          }
        } else {
          this.toast.show(
            `Synced (${res.pulled} updated, ${res.pushed} published · ${this.state.events.length} total).`,
            { tone: 'success' }
          );
        }
      } else {
        this.toast.show(res.error || 'Some events could not be acknowledged yet.', { tone: 'warn' });
      }
    }
  }

  setViewMode(mode) {
    this.state.viewMode = mode;
    this.shell.setActiveNav(mode);
    this.render();
  }

  goToday() {
    this.state.focusedDate = new Date();
    this.state.selectedDate = new Date();
    this.render();
  }

  stepPeriod(delta) {
    const d = new Date(this.state.focusedDate);
    if (this.state.viewMode === 'month') d.setMonth(d.getMonth() + delta);
    else if (this.state.viewMode === 'week') d.setDate(d.getDate() + delta * 7);
    else d.setDate(d.getDate() + delta);
    this.state.focusedDate = d;
    this.state.selectedDate = new Date(d);
    this.render();
  }

  getFilteredEvents() {
    const q = this.state.searchQuery.trim().toLowerCase();
    return this.state.events.filter((ev) => {
      const mirrored = isMirroredTask(ev);
      if (mirrored && !this.state.showMirroredTasks) return false;
      if (!mirrored && !this.state.showNativeEvents) return false;
      if (!q) return true;
      return (
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.description || '').toLowerCase().includes(q) ||
        (ev.location || '').toLowerCase().includes(q)
      );
    });
  }

  async saveEvent(fields, existingEvent = null) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    const ev = createCalendarEvent({ ...fields, syncOwnerPubkey: pubkey }, existingEvent);
    await this.storage.putRecord(ev.id, ev);
    await this.syncEngine.enqueue({ id: ev.id, type: 'upsert', recordId: ev.id, updatedAtMs: ev.updatedAt });
    this.state.selectedEventId = ev.id;
    await this.reloadEvents();
    this.syncNow(false).catch(() => {});
    return ev;
  }

  async deleteEvent(ev) {
    const prevSnapshot = structuredClone(ev);
    const tombstone = {
      ...ev,
      deleted: true,
      synced: false,
      updatedAt: nextMonotonicTimestampMs(ev.updatedAt),
    };
    await this.storage.putRecord(ev.id, tombstone);
    await this.syncEngine.enqueue({ id: ev.id, type: 'delete', recordId: ev.id, updatedAtMs: tombstone.updatedAt });
    if (this.state.selectedEventId === ev.id) this.state.selectedEventId = null;
    this.state.lastDeletedUndo = prevSnapshot;
    await this.reloadEvents();
    this.syncNow(false).catch(() => {});

    this.toast.show(`Deleted "${ev.title || 'event'}".`, {
      tone: 'info',
      actionLabel: 'Undo',
      onAction: async () => {
        const restored = {
          ...prevSnapshot,
          deleted: false,
          synced: false,
          updatedAt: nextMonotonicTimestampMs(tombstone.updatedAt),
        };
        await this.storage.putRecord(restored.id, restored);
        await this.syncEngine.enqueue({ id: restored.id, type: 'upsert', recordId: restored.id, updatedAtMs: restored.updatedAt });
        await this.reloadEvents();
        this.syncNow(false).catch(() => {});
      },
      durationMs: 7000,
    });
  }

  async rescheduleEventDrop(eventId, targetDate, targetHour = null) {
    const ev = this.state.events.find((e) => e.id === eventId);
    if (!ev) return;
    const oldStart = new Date(ev.startTimeUtc);
    const durMs = Math.max(0, Date.parse(ev.endTimeUtc) - Date.parse(ev.startTimeUtc));
    const newStart = new Date(targetDate);
    if (targetHour != null) {
      newStart.setHours(targetHour, oldStart.getMinutes(), 0, 0);
    } else {
      newStart.setHours(oldStart.getHours(), oldStart.getMinutes(), 0, 0);
    }
    const newEnd = new Date(newStart.getTime() + durMs);
    await this.saveEvent(
      {
        ...ev,
        startTimeUtc: newStart.toISOString(),
        endTimeUtc: newEnd.toISOString(),
      },
      ev
    );
    this.toast.show(`Rescheduled "${ev.title}"`, { tone: 'success' });
  }

  // ---------- Rendering ----------

  render() {
    clearNode(this.shell.sidebar);
    if (this.storage?.isLocked()) {
      clearNode(this.shell.main);
      this.viewTabsEl = null;
      this.renderLockedView();
      return;
    }

    this.renderSidebar();
    this.renderMainWorkspace();
  }

  renderLockedView() {
    const pwInput = el('input', { type: 'password', class: 'input', placeholder: 'Workspace passphrase', 'aria-label': 'Workspace passphrase' });
    const errEl = el('div', { style: { color: 'var(--semantic-error)', fontSize: '0.86rem' } });
    const unlock = async () => {
      const ok = await this.storage.unlock(pwInput.value);
      if (!ok) {
        errEl.textContent = 'Incorrect passphrase.';
        return;
      }
      await this.reloadEvents();
    };
    const card = el(
      'div',
      { class: 'surface-card glass-pane', style: { maxWidth: '420px', margin: '48px auto', padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px' } },
      el('h1', { class: 'echoes-heading', style: { fontSize: '1.3rem' } }, 'Calendar Workspace Locked'),
      el('p', { style: { margin: 0, color: 'var(--text-secondary)', fontSize: '0.9rem' } }, 'Enter your local passphrase to decrypt your cached calendar on this device.'),
      pwInput,
      errEl,
      el('button', { type: 'button', class: 'btn btn-primary', onClick: unlock }, 'Unlock')
    );
    pwInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
    this.shell.main.appendChild(card);
  }

  renderSidebar() {
    const newBtn = el(
      'button',
      { type: 'button', class: 'btn btn-primary', onClick: () => { this.shell.closeSidebar(); this.openEventEditor(); } },
      '+ New Event'
    );

    const searchInput = el('input', {
      type: 'search',
      class: 'input',
      placeholder: 'Search events…',
      value: this.state.searchQuery,
      'aria-label': 'Search calendar events',
    });
    searchInput.addEventListener('input', () => {
      this.state.searchQuery = searchInput.value;
      this.renderMainWorkspace();
    });

    const miniCal = this.buildMiniCalendar();

    const sources = el(
      'section',
      { class: 'surface-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      el('strong', { style: { fontSize: '0.84rem' } }, 'Calendars'),
      el(
        'label',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.88rem' } },
        el('input', {
          type: 'checkbox',
          checked: this.state.showNativeEvents,
          onChange: (e) => { this.state.showNativeEvents = e.target.checked; this.renderMainWorkspace(); },
        }),
        'Personal Events (Astraea)'
      ),
      el(
        'label',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.88rem' } },
        el('input', {
          type: 'checkbox',
          checked: this.state.showMirroredTasks,
          onChange: (e) => { this.state.showMirroredTasks = e.target.checked; this.renderMainWorkspace(); },
        }),
        'Tasks from Echoes Tasks'
      )
    );

    const nextUpcoming = this.state.events.find((ev) => Date.parse(ev.endTimeUtc) >= Date.now()) || this.state.events[0] || null;
    const summary = this.state.lastSyncSummary;
    const tzBadge = el(
      'section',
      { class: 'surface-card', style: { padding: '12px', fontSize: '0.8rem', color: 'var(--text-muted)', display: 'flex', flexDirection: 'column', gap: '6px' } },
      el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
        el('strong', { style: { color: 'var(--text-primary)', fontSize: '0.84rem' } }, `Events stored: ${this.state.events.length}`),
        this.state.events.length > 0
          ? el('button', {
              type: 'button',
              class: 'chip',
              onClick: () => {
                this.state.agendaScope = 'all';
                this.setViewMode('agenda');
                this.shell.closeSidebar();
              },
            }, 'View all')
          : null
      ),
      nextUpcoming
        ? el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            style: { minHeight: '30px', padding: '4px 8px', fontSize: '0.78rem', justifyContent: 'flex-start', textAlign: 'left' },
            onClick: () => {
              const target = new Date(nextUpcoming.startTimeUtc);
              this.state.focusedDate = target;
              this.state.selectedDate = target;
              this.state.selectedEventId = nextUpcoming.id;
              this.render();
              this.shell.closeSidebar();
            },
          }, `Jump → ${nextUpcoming.title || '(Untitled)'} (${this.i18n.formatDate(nextUpcoming.startTimeUtc, { month: 'short', day: 'numeric' })})`)
        : null,
      summary
        ? el('span', null, `Last sync: ${summary.eoseRelays?.length ?? 0}/${summary.relaysQueried ?? 0} relays · ${summary.epochsCount + summary.formstrCount + summary.nip52Count} found${summary.decryptErrors ? ` · ${summary.decryptErrors} decrypt err` : ''}`)
        : null,
      this.signerManager.getState().isConnected
        ? el(
            'div',
            { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
            el('button', {
              type: 'button',
              class: 'chip',
              onClick: () => this.openSyncDiagnosticsModal(),
            }, 'Sync Diagnostics'),
            this.state.events.length === 0
              ? el('button', {
                  type: 'button',
                  class: 'chip',
                  onClick: () => this.openSettingsModal(),
                }, 'Relays ⚙')
              : null
          )
        : null,
      el('span', null, `Display TZ: ${this.state.settings.timezone}`)
    );

    clearNode(this.shell.sidebar);
    this.shell.sidebar.append(newBtn, searchInput, miniCal, sources, tzBadge);
  }

  buildMiniCalendar() {
    const f = this.state.focusedDate;
    const year = f.getFullYear();
    const month = f.getMonth();
    const first = new Date(year, month, 1);
    const startOffset = first.getDay();
    const gridStart = new Date(year, month, 1 - startOffset);
    const todayKey = localDateKey(new Date());
    const selKey = localDateKey(this.state.selectedDate);

    const grid = el('div', { class: 'mini-cal-grid' });
    for (const d of ['S', 'M', 'T', 'W', 'T', 'F', 'S']) {
      grid.appendChild(el('div', { class: 'mini-cal-dow' }, d));
    }
    for (let i = 0; i < 42; i++) {
      const day = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const key = localDateKey(day);
      const cls = ['mini-cal-day'];
      if (day.getMonth() !== month) cls.push('other');
      if (key === todayKey) cls.push('today');
      if (key === selKey) cls.push('selected');
      grid.appendChild(
        el(
          'button',
          {
            type: 'button',
            class: cls.join(' '),
            onClick: () => {
              this.state.selectedDate = day;
              this.state.focusedDate = day;
              this.render();
            },
          },
          String(day.getDate())
        )
      );
    }

    return el(
      'section',
      { class: 'surface-card mini-cal' },
      el(
        'div',
        { class: 'mini-cal-header' },
        el('span', null, this.i18n.formatDate(f, { month: 'long', year: 'numeric' })),
        el(
          'div',
          { style: { display: 'flex', gap: '4px' } },
          el('button', { type: 'button', class: 'icon-btn', style: { width: '28px', height: '28px', minWidth: '28px' }, 'aria-label': 'Previous month', onClick: () => this.stepPeriod(-1) }, '‹'),
          el('button', { type: 'button', class: 'icon-btn', style: { width: '28px', height: '28px', minWidth: '28px' }, 'aria-label': 'Next month', onClick: () => this.stepPeriod(1) }, '›')
        )
      ),
      grid
    );
  }

  _ensureToolbarMounted() {
    if (this.viewTabsEl && this.shell.main.contains(this.viewTabsEl)) return;
    clearNode(this.shell.main);
    this.viewTabButtons.clear();

    this.periodTitleEl = el('h1', { class: 'cal-period-title' }, '');
    const tabBtns = ['month', 'week', 'day', 'agenda'].map((m) => {
      const btn = el(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': this.state.viewMode === m ? 'true' : 'false',
          class: this.state.viewMode === m ? 'active' : '',
          onClick: () => this.setViewMode(m),
        },
        m[0].toUpperCase() + m.slice(1)
      );
      this.viewTabButtons.set(m, btn);
      return btn;
    });

    this.viewTabsEl = el(
      'div',
      { class: 'view-tabs spring-pill-group', role: 'tablist', 'aria-label': 'Calendar view' },
      ...tabBtns
    );
    this.viewTabsSlider = attachSpringPillSlider(this.viewTabsEl, 'button', 'active');

    const toolbar = el(
      'div',
      { class: 'cal-toolbar' },
      el(
        'div',
        { class: 'cal-toolbar-group' },
        el('button', { type: 'button', class: 'btn btn-ghost', onClick: () => this.goToday() }, 'Today'),
        el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous', onClick: () => this.stepPeriod(-1) }, '‹'),
        el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Next', onClick: () => this.stepPeriod(1) }, '›'),
        this.periodTitleEl
      ),
      this.viewTabsEl
    );

    this.workspaceContentEl = el('div', { style: { display: 'contents' } });
    const center = el('div', { class: 'cal-center' }, toolbar, this.workspaceContentEl);
    this.inspectorHostEl = el('div', { style: { display: 'contents' } });
    this.shell.main.appendChild(el('div', { class: 'cal-workspace' }, center, this.inspectorHostEl));
  }

  renderMainWorkspace() {
    this._ensureToolbarMounted();
    const f = this.state.focusedDate;
    this.periodTitleEl.textContent =
      this.state.viewMode === 'month'
        ? this.i18n.formatDate(f, { month: 'long', year: 'numeric' })
        : this.state.viewMode === 'agenda'
        ? (this.state.agendaScope === 'all' ? `All Synced Events (${this.getFilteredEvents().length})` : 'Upcoming 60 Days')
        : this.i18n.formatDate(f, { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' });

    // Spring-slide active pill without recreating the tab bar DOM!
    for (const [mode, btn] of this.viewTabButtons.entries()) {
      const isAct = mode === this.state.viewMode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    }
    this.viewTabsSlider?.sync(false);

    let viewNode;
    if (this.state.viewMode === 'month') viewNode = this.buildMonthView();
    else if (this.state.viewMode === 'week') viewNode = this.buildWeekView();
    else if (this.state.viewMode === 'day') viewNode = this.buildDayView();
    else viewNode = this.buildAgendaView();

    clearNode(this.workspaceContentEl);
    this.workspaceContentEl.appendChild(viewNode);

    clearNode(this.inspectorHostEl);
    this.inspectorHostEl.appendChild(this.buildInspectorPanel());
  }

  buildEventPill(occ) {
    const isDark = this.state.settings.theme !== 'light';
    const style = computeCardSurfaceStyle(argbToCssHex(occ.event.color), isDark);
    const timePrefix = occ.event.isAllDay
      ? ''
      : `${this.i18n.formatTime(occ.startMs, this.state.settings.timezone)} `;
    const btn = el(
      'button',
      {
        type: 'button',
        class: 'cal-event-pill',
        draggable: 'true',
        style: style ? { background: style.background, color: style.color } : null,
        onClick: (e) => {
          e.stopPropagation();
          this.state.selectedEventId = occ.event.id;
          this.renderMainWorkspace();
        },
        onDblclick: (e) => {
          e.stopPropagation();
          this.openEventEditor(occ.event);
        },
      },
      `${timePrefix}${occ.event.title || '(Untitled)'}`
    );
    btn.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData('text/plain', occ.event.id);
    });
    return btn;
  }

  buildMonthView() {
    const f = this.state.focusedDate;
    const year = f.getFullYear();
    const month = f.getMonth();
    const first = new Date(year, month, 1);
    const gridStart = new Date(year, month, 1 - first.getDay());
    const gridEnd = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + 42);

    const events = this.getFilteredEvents();
    const occs = events.flatMap((ev) => expandOccurrences(ev, gridStart.getTime() - 86_400_000, gridEnd.getTime() + 86_400_000));
    const todayKey = localDateKey(new Date());
    const selKey = localDateKey(this.state.selectedDate);

    const occMatchesDay = (o, day, dayStart, dayEnd) => {
      if (o.event.isAllDay) {
        const key = localDateKey(day);
        const sKey = new Date(o.startMs).toISOString().slice(0, 10);
        const eKey = new Date(o.endMs).toISOString().slice(0, 10);
        return key >= sKey && key <= eKey;
      }
      return o.isPoint ? o.startMs >= dayStart && o.startMs < dayEnd : o.startMs < dayEnd && o.endMs > dayStart;
    };

    const grid = el('div', { class: 'month-grid' });
    for (let i = 0; i < 42; i++) {
      const day = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const dayStart = day.getTime();
      const dayEnd = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
      const key = localDateKey(day);
      const dayOccs = occs.filter((o) => occMatchesDay(o, day, dayStart, dayEnd));

      const cls = ['month-cell'];
      if (day.getMonth() !== month) cls.push('other-month');
      if (key === todayKey) cls.push('today');
      if (key === selKey) cls.push('selected');

      const cell = el(
        'div',
        {
          class: cls.join(' '),
          tabindex: '0',
          role: 'button',
          'aria-label': `${this.i18n.formatDate(day, { dateStyle: 'full' })}, ${dayOccs.length} events`,
          onClick: () => {
            this.state.selectedDate = day;
            this.render();
          },
          onDblclick: () => this.openEventEditor(null, day),
        },
        el('span', { class: 'month-day-num' }, String(day.getDate())),
        ...dayOccs.slice(0, 3).map((o) => this.buildEventPill(o)),
        dayOccs.length > 3
          ? el('span', { style: { fontSize: '0.72rem', color: 'var(--text-muted)' } }, `+${dayOccs.length - 3} more`)
          : null,
        dayOccs.length > 0
          ? el(
              'div',
              { class: 'month-dots' },
              ...dayOccs.slice(0, 3).map((o) =>
                el('span', { class: 'month-dot', style: { background: argbToCssHex(o.event.color) } })
              )
            )
          : null
      );

      cell.addEventListener('dragover', (e) => { e.preventDefault(); cell.classList.add('drop-target'); });
      cell.addEventListener('dragleave', () => cell.classList.remove('drop-target'));
      cell.addEventListener('drop', (e) => {
        e.preventDefault();
        cell.classList.remove('drop-target');
        const evId = e.dataTransfer?.getData('text/plain');
        if (evId) this.rescheduleEventDrop(evId, day);
      });

      grid.appendChild(cell);
    }

    // Selected-day agenda directly beneath month grid (Astraea mobile + desktop pattern)
    const selStart = new Date(this.state.selectedDate.getFullYear(), this.state.selectedDate.getMonth(), this.state.selectedDate.getDate());
    const selEnd = new Date(selStart.getFullYear(), selStart.getMonth(), selStart.getDate() + 1);
    const selOccs = occs.filter((o) => occMatchesDay(o, selStart, selStart.getTime(), selEnd.getTime()));

    const dayAgenda = el(
      'section',
      { class: 'surface-card', style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' } },
      el(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
        el('strong', null, this.i18n.formatDate(selStart, { weekday: 'long', month: 'long', day: 'numeric' })),
        el('button', { type: 'button', class: 'btn btn-tonal', style: { minHeight: '34px' }, onClick: () => this.openEventEditor(null, selStart) }, '+ Add')
      ),
      selOccs.length === 0
        ? el('div', { style: { color: 'var(--text-muted)', fontSize: '0.88rem' } }, 'No events scheduled for this day.')
        : el('div', { class: 'agenda-list' }, ...selOccs.map((o) => this.buildEventCard(o)))
    );

    return el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      el(
        'section',
        { class: 'surface-card month-grid-wrap' },
        el('div', { class: 'month-dows' }, ...['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => el('div', null, d))),
        grid
      ),
      dayAgenda
    );
  }

  buildWeekView() {
    const f = this.state.focusedDate;
    const weekStart = new Date(f.getFullYear(), f.getMonth(), f.getDate() - f.getDay());
    const weekEnd = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + 7);
    const days = Array.from({ length: 7 }, (_, i) => new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + i));
    const occs = this.getFilteredEvents().flatMap((ev) => expandOccurrences(ev, weekStart.getTime(), weekEnd.getTime()));
    const todayKey = localDateKey(new Date());

    const header = el(
      'div',
      { class: 'week-header-row' },
      el('div', null),
      ...days.map((d) =>
        el(
          'div',
          { class: `week-day-head ${localDateKey(d) === todayKey ? 'today' : ''}` },
          this.i18n.formatDate(d, { weekday: 'short', day: 'numeric' })
        )
      )
    );

    const rows = [];
    for (let h = 6; h <= 22; h++) {
      const slots = days.map((d) => {
        const slotStart = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime();
        const slotEnd = slotStart + 3_600_000;
        const matches = occs.filter((o) => !o.event.isAllDay && o.startMs >= slotStart && o.startMs < slotEnd);
        const slot = el(
          'div',
          {
            class: 'timeline-slot',
            onClick: () => {
              const dt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0);
              this.openEventEditor(null, dt);
            },
          },
          ...matches.map((o) => this.buildEventPill(o))
        );
        slot.addEventListener('dragover', (e) => { e.preventDefault(); slot.classList.add('drop-target'); });
        slot.addEventListener('dragleave', () => slot.classList.remove('drop-target'));
        slot.addEventListener('drop', (e) => {
          e.preventDefault();
          slot.classList.remove('drop-target');
          const evId = e.dataTransfer?.getData('text/plain');
          if (evId) this.rescheduleEventDrop(evId, d, h);
        });
        return slot;
      });
      rows.push(
        el('div', { class: 'timeline-row week-row' }, el('div', { class: 'timeline-hour' }, `${String(h).padStart(2, '0')}:00`), ...slots)
      );
    }

    return el('section', { class: 'surface-card timeline-wrap' }, header, ...rows);
  }

  buildDayView() {
    const f = this.state.focusedDate;
    const dayStart = new Date(f.getFullYear(), f.getMonth(), f.getDate());
    const dayEnd = new Date(f.getFullYear(), f.getMonth(), f.getDate() + 1);
    const occs = this.getFilteredEvents().flatMap((ev) => expandOccurrences(ev, dayStart.getTime(), dayEnd.getTime()));
    const allDay = occs.filter((o) => o.event.isAllDay);

    const rows = [];
    if (allDay.length) {
      rows.push(
        el(
          'div',
          { style: { padding: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap', borderBottom: '1px solid var(--border-subtle)' } },
          el('span', { class: 'chip' }, 'All day'),
          ...allDay.map((o) => this.buildEventPill(o))
        )
      );
    }

    for (let h = 0; h < 24; h++) {
      const slotStart = new Date(f.getFullYear(), f.getMonth(), f.getDate(), h).getTime();
      const slotEnd = slotStart + 3_600_000;
      const matches = occs.filter((o) => !o.event.isAllDay && o.startMs >= slotStart && o.startMs < slotEnd);
      const slot = el(
        'div',
        {
          class: 'timeline-slot',
          onClick: () => this.openEventEditor(null, new Date(f.getFullYear(), f.getMonth(), f.getDate(), h, 0)),
        },
        ...matches.map((o) => this.buildEventCard(o))
      );
      slot.addEventListener('dragover', (e) => { e.preventDefault(); slot.classList.add('drop-target'); });
      slot.addEventListener('dragleave', () => slot.classList.remove('drop-target'));
      slot.addEventListener('drop', (e) => {
        e.preventDefault();
        slot.classList.remove('drop-target');
        const evId = e.dataTransfer?.getData('text/plain');
        if (evId) this.rescheduleEventDrop(evId, dayStart, h);
      });
      rows.push(
        el('div', { class: 'timeline-row' }, el('div', { class: 'timeline-hour' }, `${String(h).padStart(2, '0')}:00`), slot)
      );
    }

    return el('section', { class: 'surface-card timeline-wrap' }, ...rows);
  }

  buildAgendaView() {
    const filtered = this.getFilteredEvents();
    const scopeBar = el(
      'div',
      { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap' } },
      el('button', {
        type: 'button',
        class: `chip ${this.state.agendaScope === 'upcoming' ? 'active' : ''}`,
        onClick: () => { this.state.agendaScope = 'upcoming'; this.renderMainWorkspace(); },
      }, 'Upcoming 60 Days'),
      el('button', {
        type: 'button',
        class: `chip ${this.state.agendaScope === 'all' ? 'active' : ''}`,
        onClick: () => { this.state.agendaScope = 'all'; this.renderMainWorkspace(); },
      }, `All Events (${filtered.length})`)
    );

    let occs;
    if (this.state.agendaScope === 'all') {
      occs = filtered
        .map((ev) => ({
          event: ev,
          startMs: Date.parse(ev.startTimeUtc),
          endMs: Date.parse(ev.endTimeUtc),
          isPoint: Date.parse(ev.endTimeUtc) - Date.parse(ev.startTimeUtc) <= 1,
          isRecurringInstance: false,
        }))
        .sort((a, b) => a.startMs - b.startMs);
    } else {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const end = new Date(start.getTime() + 60 * 86_400_000);
      occs = filtered
        .flatMap((ev) => expandOccurrences(ev, start.getTime(), end.getTime()))
        .sort((a, b) => a.startMs - b.startMs);
    }

    if (occs.length === 0) {
      return el(
        'div',
        null,
        scopeBar,
        el(
          'section',
          { class: 'surface-card', style: { padding: '28px', textAlign: 'center', color: 'var(--text-muted)', display: 'flex', flexDirection: 'column', gap: '10px', alignItems: 'center' } },
          el('span', null, this.state.agendaScope === 'all'
            ? 'No calendar events stored yet. Click "+ New Event" or verify your Nostr relays in Settings.'
            : (filtered.length > 0
              ? `No events in the next 60 days, but you have ${filtered.length} event(s) on other dates.`
              : 'No upcoming events in the next 60 days. Click "+ New Event" to create one.')),
          this.state.agendaScope === 'upcoming' && filtered.length > 0
            ? el('button', {
                type: 'button',
                class: 'btn btn-tonal',
                onClick: () => { this.state.agendaScope = 'all'; this.renderMainWorkspace(); },
              }, `Show all ${filtered.length} event(s)`)
            : null
        )
      );
    }

    const groups = new Map();
    for (const o of occs) {
      const k = localDateKey(new Date(o.startMs));
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(o);
    }

    return el(
      'div',
      null,
      scopeBar,
      el(
        'div',
        { class: 'agenda-list' },
        ...[...groups.entries()].map(([, list]) =>
          el(
            'section',
            { class: 'agenda-day-group' },
            el('div', { class: 'agenda-day-label' }, this.i18n.formatDate(list[0].startMs, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })),
            ...list.map((o) => this.buildEventCard(o))
          )
        )
      )
    );
  }

  buildEventCard(occ) {
    const isDark = this.state.settings.theme !== 'light';
    const style = computeCardSurfaceStyle(argbToCssHex(occ.event.color), isDark);
    const timeLabel = occ.event.isAllDay
      ? 'All day'
      : `${this.i18n.formatTime(occ.startMs, this.state.settings.timezone)} – ${this.i18n.formatTime(occ.endMs, this.state.settings.timezone)}`;

    return el(
      'button',
      {
        type: 'button',
        class: 'event-card',
        style: style ? { background: style.background, color: style.color } : null,
        onClick: (e) => {
          e.stopPropagation();
          this.state.selectedEventId = occ.event.id;
          this.renderMainWorkspace();
        },
      },
      el('strong', null, occ.event.title || '(Untitled)'),
      el(
        'div',
        { style: { fontSize: '0.82rem', color: style?.mutedColor || 'var(--text-muted)', display: 'flex', gap: '10px', flexWrap: 'wrap' } },
        el('span', null, timeLabel),
        occ.event.location ? el('span', null, `📍 ${occ.event.location}`) : null,
        occ.event.recurrence ? el('span', null, `↻ ${occ.event.recurrence}`) : null,
        isMirroredTask(occ.event) ? el('span', null, '✓ Echoes Task') : null
      )
    );
  }

  buildInspectorPanel() {
    const ev = this.state.events.find((e) => e.id === this.state.selectedEventId);
    if (!ev) {
      return el(
        'aside',
        { class: 'surface-card cal-inspector', 'aria-label': 'Event details' },
        el('strong', null, 'Event Details'),
        el('p', { style: { margin: 0, color: 'var(--text-muted)', fontSize: '0.88rem' } }, 'Select an event to view details, location, attendees, and sync status, or double-click any calendar slot to create one.')
      );
    }

    const placeAction = ev.place ? resolvePlaceAction(ev.place) : null;

    return el(
      'aside',
      { class: 'surface-card cal-inspector', 'aria-label': 'Selected event details' },
      el(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' } },
        el('h2', { class: 'echoes-heading', style: { fontSize: '1.15rem' } }, ev.title || '(Untitled)'),
        el('span', { class: 'swatch-btn', style: { width: '16px', height: '16px', background: argbToCssHex(ev.color), flexShrink: '0' } })
      ),
      el(
        'div',
        { class: 'detail-kv' },
        el('span', { class: 'detail-kv-label' }, 'When'),
        el('span', null, ev.isAllDay ? `${toDateValue(ev.startTimeUtc)} (All day)` : `${this.i18n.formatDateTime(ev.startTimeUtc, ev.timezone)} → ${this.i18n.formatDateTime(ev.endTimeUtc, ev.timezone)}`),
        el('span', { style: { fontSize: '0.78rem', color: 'var(--text-muted)' } }, `Timezone: ${ev.timezone}`)
      ),
      ev.recurrence
        ? el('div', { class: 'detail-kv' }, el('span', { class: 'detail-kv-label' }, 'Recurrence'), el('span', null, `${ev.recurrence}${ev.recurrenceEnd ? ` until ${toDateValue(ev.recurrenceEnd)}` : ''}`))
        : null,
      ev.location
        ? el(
            'div',
            { class: 'detail-kv' },
            el('span', { class: 'detail-kv-label' }, 'Location'),
            el('span', null, ev.location),
            placeAction
              ? el(
                  'div',
                  { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '4px' } },
                  placeAction.isAndroid
                    ? el('a', { href: placeAction.roadstrIntentUrl, class: 'chip active', style: { textDecoration: 'none' } }, 'Navigate with Roadstr ↗')
                    : el('a', { href: placeAction.osmUrl, target: '_blank', rel: 'noopener noreferrer', class: 'chip', style: { textDecoration: 'none' } }, 'Open in OpenStreetMap ↗'),
                  placeAction.isAndroid
                    ? el('a', { href: placeAction.osmUrl, target: '_blank', rel: 'noopener noreferrer', style: { fontSize: '0.8rem', color: 'var(--text-muted)', alignSelf: 'center' } }, 'OpenStreetMap')
                    : el('a', { href: placeAction.geoUri, style: { fontSize: '0.8rem', color: 'var(--text-muted)', alignSelf: 'center' } }, 'Open geo: app')
                )
              : null
          )
        : null,
      ev.reminders?.length
        ? el('div', { class: 'detail-kv' }, el('span', { class: 'detail-kv-label' }, 'Reminders'), el('span', null, ev.reminders.map((r) => (r.minutesBefore === 0 ? 'At start' : `${r.minutesBefore}m before`)).join(', ')))
        : null,
      ev.attendees?.length
        ? el(
            'div',
            { class: 'detail-kv' },
            el('span', { class: 'detail-kv-label' }, `Attendees (${ev.attendees.length})`),
            ...ev.attendees.map((a) =>
              el('span', { style: { fontSize: '0.82rem' } }, `${a.displayName || truncatePubkey(a.npub || a.pubkeyHex)} · ${a.inviteSentAt ? 'Invited' : 'Pending invite'}`)
            )
          )
        : null,
      ev.description
        ? el('div', { class: 'detail-kv' }, el('span', { class: 'detail-kv-label' }, 'Description'), el('p', { style: { margin: 0, whiteSpace: 'pre-wrap' } }, ev.description))
        : null,
      el(
        'div',
        { class: 'chip', style: { alignSelf: 'flex-start' } },
        ev.synced ? '✓ Synced to Nostr (kind: 30078)' : 'Saved locally (pending sync)'
      ),
      el(
        'div',
        { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        el('button', { type: 'button', class: 'btn btn-tonal', onClick: () => this.openEventEditor(ev) }, 'Edit'),
        el('button', { type: 'button', class: 'btn btn-danger', onClick: () => this.deleteEvent(ev) }, 'Delete')
      )
    );
  }

  // ---------- Modals (Event Editor, Settings, Account, Commands) ----------

  openEventEditor(existing = null, defaultDate = null) {
    this.state.hasUnsavedEdit = true;
    const baseStart = existing
      ? new Date(existing.startTimeUtc)
      : defaultDate
      ? new Date(defaultDate)
      : new Date(Date.now() + 3_600_000);
    if (!existing && defaultDate && defaultDate.getHours() === 0) baseStart.setHours(9, 0, 0, 0);
    const baseEnd = existing ? new Date(existing.endTimeUtc) : new Date(baseStart.getTime() + 3_600_000);

    const titleInput = el('input', { type: 'text', class: 'input', value: existing?.title || '', placeholder: 'Event title', required: true });
    const allDayCheck = el('input', { type: 'checkbox', checked: Boolean(existing?.isAllDay) });
    const startInput = el('input', { type: existing?.isAllDay ? 'date' : 'datetime-local', class: 'input', value: existing?.isAllDay ? toDateValue(baseStart) : toDatetimeLocalValue(baseStart) });
    const endInput = el('input', { type: existing?.isAllDay ? 'date' : 'datetime-local', class: 'input', value: existing?.isAllDay ? toDateValue(baseEnd) : toDatetimeLocalValue(baseEnd) });

    allDayCheck.addEventListener('change', () => {
      const isAll = allDayCheck.checked;
      const curStart = startInput.value ? new Date(startInput.value) : baseStart;
      const curEnd = endInput.value ? new Date(endInput.value) : baseEnd;
      startInput.type = isAll ? 'date' : 'datetime-local';
      endInput.type = isAll ? 'date' : 'datetime-local';
      startInput.value = isAll ? toDateValue(curStart) : toDatetimeLocalValue(curStart);
      endInput.value = isAll ? toDateValue(curEnd) : toDatetimeLocalValue(curEnd);
    });

    const tzList = [...new Set([this.state.settings.timezone, existing?.timezone, ...COMMON_TIMEZONES].filter(Boolean))];
    const tzSelect = el(
      'select',
      { class: 'select' },
      ...tzList.map((z) => el('option', { value: z, selected: z === (existing?.timezone || this.state.settings.timezone) }, z))
    );

    const recSelect = el(
      'select',
      { class: 'select' },
      ...['', 'daily', 'weekly', 'monthly', 'yearly'].map((r) =>
        el('option', { value: r, selected: r === (existing?.recurrence || '') }, r ? r[0].toUpperCase() + r.slice(1) : 'Does not repeat')
      )
    );
    const recEndInput = el('input', { type: 'date', class: 'input', value: existing?.recurrenceEnd ? toDateValue(existing.recurrenceEnd) : '' });

    let selectedColor = existing?.color || '0xFF6A35F0';
    const swatchRow = el('div', { class: 'swatch-row' });
    const renderSwatches = () => {
      clearNode(swatchRow);
      for (const c of CALENDAR_EVENT_COLORS) {
        swatchRow.appendChild(
          el('button', {
            type: 'button',
            class: `swatch-btn ${selectedColor === c.id ? 'selected' : ''}`,
            style: { background: c.hex },
            'aria-label': `Color ${c.name}`,
            onClick: () => { selectedColor = c.id; renderSwatches(); },
          })
        );
      }
    };
    renderSwatches();

    const selectedReminders = new Set((existing?.reminders || []).map((r) => r.minutesBefore));
    const remRow = el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } });
    const renderReminders = () => {
      clearNode(remRow);
      for (const mins of REMINDER_PRESETS_MINUTES) {
        const active = selectedReminders.has(mins);
        remRow.appendChild(
          el(
            'button',
            {
              type: 'button',
              class: `chip ${active ? 'active' : ''}`,
              onClick: () => {
                if (active) selectedReminders.delete(mins);
                else selectedReminders.add(mins);
                renderReminders();
              },
            },
            mins === 0 ? 'At start' : mins >= 1440 ? `${mins / 1440}d` : `${mins}m`
          )
        );
      }
    };
    renderReminders();

    let resolvedPlace = existing?.place || null;
    const locInput = el('input', { type: 'text', class: 'input', value: existing?.location || '', placeholder: 'Location (optional)' });
    const placeStatus = el('div', { style: { fontSize: '0.8rem', color: 'var(--text-muted)' } }, resolvedPlace ? `Mapped: ${resolvedPlace.latitude.toFixed(4)}, ${resolvedPlace.longitude.toFixed(4)}` : 'Optional: lookup sends only this text to OpenStreetMap Nominatim.');
    const resolvePlaceBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn-ghost',
        style: { minHeight: '34px', fontSize: '0.82rem' },
        onClick: async () => {
          const q = locInput.value.trim();
          if (!q) return;
          placeStatus.textContent = 'Querying OpenStreetMap Nominatim…';
          try {
            const res = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`);
            const data = await res.json();
            if (Array.isArray(data) && data[0]) {
              const p = data[0];
              resolvedPlace = {
                schema: PLACE_SCHEMA_ID,
                latitude: Number(p.lat),
                longitude: Number(p.lon),
                source: 'osm-nominatim',
                name: p.name || q,
                displayName: p.display_name,
              };
              placeStatus.textContent = `Resolved: ${p.display_name}`;
            } else {
              placeStatus.textContent = 'No matching place found; text kept as-is.';
            }
          } catch {
            placeStatus.textContent = 'Place lookup unavailable offline.';
          }
        },
      },
      'Lookup on OSM'
    );

    const attendees = [...(existing?.attendees || [])];
    const attInput = el('input', { type: 'text', class: 'input', placeholder: 'Add attendee: npub1… or user@domain.com' });
    const attList = el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } });
    const renderAttendees = () => {
      clearNode(attList);
      for (const a of attendees) {
        attList.appendChild(
          el(
            'span',
            { class: 'chip' },
            a.displayName || a.nip05 || truncatePubkey(a.npub || a.pubkeyHex),
            el('button', {
              type: 'button',
              style: { border: 'none', background: 'transparent', padding: '0 2px' },
              'aria-label': 'Remove attendee',
              onClick: () => {
                const idx = attendees.indexOf(a);
                if (idx >= 0) attendees.splice(idx, 1);
                renderAttendees();
              },
            }, '✕')
          )
        );
      }
    };
    renderAttendees();

    const addAttBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn-ghost',
        style: { minHeight: '36px' },
        onClick: async () => {
          const raw = attInput.value.trim();
          if (!raw) return;
          let pubHex = null;
          let nip05 = null;
          if (raw.startsWith('npub1')) {
            try { pubHex = npubDecode(raw); } catch { /* ignore */ }
          } else if (isHex64(raw.toLowerCase())) {
            pubHex = raw.toLowerCase();
          } else if (raw.includes('@')) {
            const found = await resolveNip05(raw);
            if (found) { pubHex = found.pubkeyHex; nip05 = found.nip05; }
          }
          if (!pubHex) {
            this.toast.show('Could not resolve attendee pubkey or NIP-05.', { tone: 'warn' });
            return;
          }
          if (!attendees.some((a) => a.pubkeyHex === pubHex)) {
            attendees.push({ pubkeyHex: pubHex, npub: npubEncode(pubHex), ...(nip05 ? { nip05 } : {}), status: 'invited' });
            renderAttendees();
          }
          attInput.value = '';
        },
      },
      'Add'
    );

    const descInput = el('textarea', { class: 'textarea', placeholder: 'Description (encrypted with NIP-44)' }, existing?.description || '');

    const onSave = async () => {
      const title = titleInput.value.trim();
      if (!title) {
        this.toast.show('Please enter an event title.', { tone: 'warn' });
        titleInput.focus();
        return;
      }
      const isAllDay = allDayCheck.checked;
      let startIso;
      let endIso;
      if (isAllDay) {
        startIso = `${startInput.value}T00:00:00.000Z`;
        endIso = `${endInput.value || startInput.value}T00:00:00.000Z`;
      } else {
        startIso = new Date(startInput.value).toISOString();
        endIso = new Date(endInput.value || startInput.value).toISOString();
      }
      await this.saveEvent(
        {
          title,
          description: descInput.value,
          startTimeUtc: startIso,
          endTimeUtc: endIso,
          timezone: tzSelect.value,
          isAllDay,
          recurrence: recSelect.value || null,
          recurrenceEnd: recSelect.value && recEndInput.value ? `${recEndInput.value}T23:59:59.000Z` : null,
          reminders: [...selectedReminders].map((minutesBefore) => ({ minutesBefore })),
          color: selectedColor,
          location: locInput.value.trim() || null,
          place: locInput.value.trim() ? resolvedPlace : null,
          attendees,
        },
        existing
      );
      this.state.hasUnsavedEdit = false;
      modal.close();
      this.toast.show(existing ? 'Event updated.' : 'Event created.', { tone: 'success' });
    };

    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      el('div', null, el('label', { class: 'field-label' }, 'Title'), titleInput),
      el('label', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, allDayCheck, 'All-day event'),
      el(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' } },
        el('div', null, el('label', { class: 'field-label' }, 'Start'), startInput),
        el('div', null, el('label', { class: 'field-label' }, 'End'), endInput)
      ),
      el(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' } },
        el('div', null, el('label', { class: 'field-label' }, 'Timezone'), tzSelect),
        el('div', null, el('label', { class: 'field-label' }, 'Repeat'), recSelect)
      ),
      el('div', null, el('label', { class: 'field-label' }, 'Repeat until (optional)'), recEndInput),
      el('div', null, el('label', { class: 'field-label' }, 'Color'), swatchRow),
      el('div', null, el('label', { class: 'field-label' }, 'Reminders'), remRow),
      el(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        el('label', { class: 'field-label' }, 'Location'),
        el('div', { style: { display: 'flex', gap: '8px' } }, locInput, resolvePlaceBtn),
        placeStatus
      ),
      el(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        el('label', { class: 'field-label' }, 'Attendees (ADR-007 E2EE invites)'),
        el('div', { style: { display: 'flex', gap: '8px' } }, attInput, addAttBtn),
        attList
      ),
      el('div', null, el('label', { class: 'field-label' }, 'Description'), descInput)
    );

    const modal = showModal({
      title: existing ? 'Edit Event' : 'New Event',
      body,
      wide: true,
      onClose: () => { this.state.hasUnsavedEdit = false; },
      footer: [
        el('button', { type: 'button', class: 'btn btn-ghost', onClick: () => modal.close() }, 'Cancel'),
        el('button', { type: 'button', class: 'btn btn-primary', onClick: onSave }, existing ? 'Save changes' : 'Create event'),
      ],
    });
  }

  async saveProfileClientPref({ profileClientId, customProfileTemplate }) {
    this.state.settings.profileClientId = profileClientId;
    this.state.settings.customProfileTemplate = customProfileTemplate;
    await this.sessionStore.setPreference('profileClientId', profileClientId);
    await this.sessionStore.setPreference('customProfileTemplate', customProfileTemplate);
    if (this.storage) await this.storage.setKv('settings', this.state.settings);
  }

  openSignIn() {
    openSignerModal({
      appId: APP_ID,
      appName: APP_NAME,
      signerManager: this.signerManager,
      profileClientId: this.state.settings.profileClientId,
      customProfileTemplate: this.state.settings.customProfileTemplate,
      onProfileClientChange: (pref) => this.saveProfileClientPref(pref),
      onToast: (m, o) => this.toast.show(m, o),
      onConnected: async ({ signerType, pubkeyHex, nip46Session, profileClientId, customProfileTemplate }) => {
        if (profileClientId) await this.saveProfileClientPref({ profileClientId, customProfileTemplate });
        await this.sessionStore.setSession({ signerType, pubkeyHex, nip46Session });
        await this.openAccountWorkspace(pubkeyHex);
        this.refreshProfile(pubkeyHex);
        await this.discoverUserRelaysAndSync(pubkeyHex, true);
      },
    });
  }

  openAccountMenu() {
    openAccountMenuModal({
      appName: APP_NAME,
      config: this.config,
      signerState: this.signerManager.getState(),
      profile: this.state.profile,
      storageLocked: this.storage.isLocked(),
      encryptionEnabled: this.storage.encryptionEnabled,
      profileClientId: this.state.settings.profileClientId,
      customProfileTemplate: this.state.settings.customProfileTemplate,
      onProfileClientChange: (pref) => this.saveProfileClientPref(pref),
      onSignIn: () => this.openSignIn(),
      onSwitchAccount: () => this.openSignIn(),
      onLockWorkspace: () => {
        this.storage.lock();
        this.render();
      },
      onDisconnectSigner: async () => {
        await this.signerManager.disconnect();
        await this.sessionStore.clearSession();
        await this.openAccountWorkspace(null);
        this.toast.show('Signer disconnected. Local device data preserved.', { tone: 'info' });
      },
      onDeleteLocalData: async () => {
        // Also forget the session: it could decrypt and download everything again
        await this.signerManager.disconnect();
        await this.sessionStore.clearSession();
        const error = await this.storage.deleteAllLocalData().then(() => null, (err) => err);
        await this.openAccountWorkspace(null);
        if (error) {
          this.toast.show(`Signed out, but the local data is not deleted yet. ${error.message}.`, { tone: 'error' });
          return;
        }
        this.toast.show('Local calendar data deleted from this browser. You are signed out.', { tone: 'warn' });
      },
    });
  }

  async openSettingsModal() {
    const storageInfo = await inspectBrowserStorage();

    const themeSelect = el(
      'select',
      { class: 'select' },
      el('option', { value: 'dark', selected: this.state.settings.theme === 'dark' }, 'Dark (Echoes default)'),
      el('option', { value: 'light', selected: this.state.settings.theme === 'light' }, 'Light')
    );
    themeSelect.addEventListener('change', async () => {
      this.state.settings.theme = themeSelect.value;
      await this.sessionStore.setPreference('theme', themeSelect.value);
      await this.storage.setKv('settings', this.state.settings);
      this.applyTheme();
      this.render();
    });

    const accentSelect = el(
      'select',
      { class: 'select' },
      ...Object.values(CALENDAR_APP_ACCENTS).map((a) =>
        el('option', { value: a.id, selected: this.state.settings.accent === a.id }, a.label)
      )
    );
    accentSelect.addEventListener('change', async () => {
      this.state.settings.accent = accentSelect.value;
      await this.sessionStore.setPreference('accent', accentSelect.value);
      await this.storage.setKv('settings', this.state.settings);
      this.applyTheme();
    });

    const langSelect = el(
      'select',
      { class: 'select' },
      el('option', { value: 'system', selected: this.state.settings.locale === 'system' }, 'System default'),
      ...SUPPORTED_LOCALES.map((l) =>
        el('option', { value: l.code, selected: this.state.settings.locale === l.code }, `${l.label} (${l.code})`)
      )
    );
    langSelect.addEventListener('change', async () => {
      this.state.settings.locale = langSelect.value;
      await this.sessionStore.setPreference('locale', langSelect.value);
      await this.i18n.setLocale(langSelect.value);
      this.render();
    });

    const tzSelect = el(
      'select',
      { class: 'select' },
      ...[...new Set([this.state.settings.timezone, ...COMMON_TIMEZONES])].map((z) =>
        el('option', { value: z, selected: this.state.settings.timezone === z }, z)
      )
    );
    tzSelect.addEventListener('change', async () => {
      this.state.settings.timezone = tzSelect.value;
      await this.storage.setKv('settings', this.state.settings);
      this.render();
    });

    // Relay management
    const relayListEl = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
    const renderRelays = () => {
      clearNode(relayListEl);
      const health = new Map(this.relayPool.getRelayHealth(this.getAllRelays()).map((h) => [h.url, h]));
      for (const r of this.state.settings.relays) {
        const h = health.get(r);
        const dotClass = h?.status === 'connected' ? 'ok' : h?.status === 'error' ? 'err' : 'idle';
        relayListEl.appendChild(
          el(
            'div',
            { class: 'surface-card', style: { padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
            el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' } }, el('span', { class: `status-dot ${dotClass}` }), el('code', { style: { fontSize: '0.8rem', overflow: 'hidden', textOverflow: 'ellipsis' } }, r)),
            el('button', {
              type: 'button',
              class: 'btn btn-ghost',
              style: { minHeight: '30px', padding: '2px 10px' },
              onClick: async () => {
                this.state.settings.relays = this.state.settings.relays.filter((x) => x !== r);
                this.state.settings.relaysCustomized = true;
                this.relayPool.dropDeselectedRelays(this.getAllRelays());
                await this.storage.setKv('settings', this.state.settings);
                renderRelays();
                this.updateChromeState();
              },
            }, 'Remove')
          )
        );
      }
    };
    renderRelays();

    const addRelayInput = el('input', { type: 'url', class: 'input', placeholder: 'wss://relay.example.com' });
    const addRelayBtn = el('button', {
      type: 'button',
      class: 'btn btn-tonal',
      onClick: async () => {
        const norm = normalizeSecureRelayUrl(addRelayInput.value);
        if (!norm) {
          this.toast.show('Invalid relay URL (wss:// required for public hosts; ws:// only for LAN/localhost).', { tone: 'error' });
          return;
        }
        this.state.settings.relays = sanitizeRelayList([...this.state.settings.relays, norm], 16);
        this.state.settings.relaysCustomized = true;
        await this.storage.setKv('settings', this.state.settings);
        addRelayInput.value = '';
        renderRelays();
        this.updateChromeState();
        this.syncNow(true).catch(() => {});
      },
    }, 'Add');

    const homeRelayInput = el('input', { type: 'url', class: 'input', value: this.state.settings.homeRelayUrl || '', placeholder: 'Optional personal home relay (wss://… or ws://192.168.…)' });
    const saveHomeRelayBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost',
      onClick: async () => {
        const raw = homeRelayInput.value.trim();
        if (!raw) {
          this.state.settings.homeRelayUrl = null;
        } else {
          const norm = normalizeSecureRelayUrl(raw);
          if (!norm) {
            this.toast.show('Invalid home relay URL.', { tone: 'error' });
            return;
          }
          this.state.settings.homeRelayUrl = norm;
        }
        this.relayPool.dropDeselectedRelays(this.getAllRelays());
        await this.storage.setKv('settings', this.state.settings);
        this.toast.show('Home relay updated.', { tone: 'success' });
      },
    }, 'Save');

    // Data Export / Import (.ics and encrypted .ics.json)
    const exportPw = el('input', { type: 'password', class: 'input', placeholder: 'Optional passphrase for encrypted .ics.json' });
    const exportBtn = el('button', {
      type: 'button',
      class: 'btn btn-tonal',
      onClick: async () => {
        const { filename, mime, content } = await exportCalendarData(this.state.events, exportPw.value);
        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = el('a', { href: url, download: filename });
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.toast.show(`Exported ${filename}`, { tone: 'success' });
      },
    }, 'Export Calendar');

    const importFile = el('input', { type: 'file', accept: '.ics,.ical,.json' });
    importFile.addEventListener('change', async () => {
      const file = importFile.files?.[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) {
        this.toast.show('Import file exceeds 10 MiB limit.', { tone: 'error' });
        return;
      }
      const text = await file.text();
      try {
        const res = await importCalendarData(text, exportPw.value);
        let added = 0;
        for (const { event, isAstraeaOrigin } of res.items) {
          const existing = await this.storage.getRecord(event.id);
          if (!existing || (isAstraeaOrigin && event.updatedAt > existing.updatedAt)) {
            await this.storage.putRecord(event.id, event);
            added++;
          }
        }
        await this.reloadEvents();
        this.toast.show(`Imported ${added} event(s).`, { tone: 'success' });
      } catch (err) {
        this.toast.show(
          err?.message === 'PASSWORD_REQUIRED'
            ? 'Enter the backup passphrase in the field above, then select the file again.'
            : `Import failed: ${err?.message}`,
          { tone: 'error' }
        );
      }
    });

    // Local encryption at rest
    const encPw = el('input', { type: 'password', class: 'input', placeholder: 'Passphrase (min 8 chars)' });
    const encBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost',
      onClick: async () => {
        try {
          if (this.storage.encryptionEnabled) {
            await this.storage.disableEncryption(encPw.value);
            this.toast.show('Local passphrase encryption disabled.', { tone: 'info' });
          } else {
            await this.storage.enableEncryption(encPw.value);
            this.toast.show('Local workspace encrypted with PBKDF2 + AES-256-GCM.', { tone: 'success' });
          }
          modal.close();
        } catch (err) {
          this.toast.show(err?.message || 'Encryption update failed', { tone: 'error' });
        }
      },
    }, this.storage.encryptionEnabled ? 'Disable Local Encryption' : 'Enable Local Encryption');

    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '16px' } },
      el(
        'section',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' } },
        el('div', null, el('label', { class: 'field-label' }, 'Theme'), themeSelect),
        el('div', null, el('label', { class: 'field-label' }, 'Accent Color'), accentSelect),
        el('div', null, el('label', { class: 'field-label' }, 'Language (27 locales)'), langSelect),
        el('div', null, el('label', { class: 'field-label' }, 'Display Timezone'), tzSelect)
      ),
      el(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Nostr Relays'),
        relayListEl,
        el('div', { style: { display: 'flex', gap: '8px' } }, addRelayInput, addRelayBtn),
        el(
          'div',
          { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          ...SUGGESTED_CALENDAR_RELAYS.filter((r) => !this.state.settings.relays.includes(r)).map((r) =>
            el('button', {
              type: 'button',
              class: 'chip',
              onClick: async () => {
                this.state.settings.relays = sanitizeRelayList([...this.state.settings.relays, r], 16);
                await this.storage.setKv('settings', this.state.settings);
                renderRelays();
              },
            }, `+ ${r.replace('wss://', '')}`)
          )
        ),
        el('label', { class: 'field-label' }, 'Home / Backup Relay'),
        el('div', { style: { display: 'flex', gap: '8px' } }, homeRelayInput, saveHomeRelayBtn)
      ),
      el(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Notifications & Reminders'),
        el('div', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, 'Web reminders fire while Echoes Calendar is open. Closed-app background alarms require Android Astraea.'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost',
          onClick: async () => {
            const p = await this.reminders.requestNotificationPermission();
            this.toast.show(`Browser notification permission: ${p}`, { tone: 'info' });
          },
        }, `Browser Notifications: ${this.reminders.getNotificationPermission()}`)
      ),
      el(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Data Import / Export (.ics & encrypted .ics.json)'),
        exportPw,
        el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, exportBtn, importFile)
      ),
      el(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Local Storage & Encryption'),
        el('div', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, `Storage persisted: ${storageInfo.persisted ?? 'unknown'} · Used: ${storageInfo.usageBytes != null ? `${Math.round(storageInfo.usageBytes / 1024)} KB` : 'n/a'}. Browser storage may still be evicted by OS rules.`),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost',
          onClick: async () => {
            const ok = await requestPersistentStorage();
            this.toast.show(ok ? 'Persistent browser storage granted.' : 'Browser did not grant persistent storage.', { tone: 'info' });
          },
        }, 'Request Persistent Storage'),
        el('div', { style: { display: 'flex', gap: '8px' } }, encPw, encBtn)
      ),
      el(
        'section',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Install PWA & Diagnostics'),
        el('div', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, this.pwa.getInstallInstructions()),
        el(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          this.pwa.canPromptInstall()
            ? el('button', { type: 'button', class: 'btn btn-primary', onClick: () => this.pwa.promptInstall() }, 'Install Echoes Calendar')
            : null,
          el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            onClick: () => {
              const txt = this.logger.exportDiagnostics({ relayCount: this.getAllRelays().length, eventCount: this.state.events.length });
              const blob = new Blob([txt], { type: 'application/json' });
              const url = URL.createObjectURL(blob);
              el('a', { href: url, download: 'echoes-calendar-diagnostics.json' }).click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            },
          }, 'Export Redacted Diagnostics')
        )
      )
    );

    const modal = showModal({ title: 'Calendar Settings', body, wide: true });
  }

  openCommands() {
    openCommandPalette({
      commands: [
        { label: 'New event', shortcut: 'N', action: () => this.openEventEditor() },
        { label: 'Jump to Today', shortcut: 'T', action: () => this.goToday() },
        { label: 'Switch to Month view', shortcut: '1', action: () => this.setViewMode('month') },
        { label: 'Switch to Week view', shortcut: '2', action: () => this.setViewMode('week') },
        { label: 'Switch to Day view', shortcut: '3', action: () => this.setViewMode('day') },
        { label: 'Switch to Agenda view', shortcut: '4', action: () => this.setViewMode('agenda') },
        { label: 'Sync now', action: () => this.syncNow(true) },
        { label: 'Open Settings', action: () => this.openSettingsModal() },
        { label: 'Keyboard shortcuts', shortcut: '?', action: () => this.openShortcutsHelp() },
        { label: 'Open Echoes Tasks', action: () => { window.location.href = this.config.origins.tasks; } },
        { label: 'Open Echoes Notes', action: () => { window.location.href = this.config.origins.notes; } },
      ],
    });
  }

  openSyncDiagnosticsModal() {
    const s = this.signerManager.getState();
    const sum = this.state.lastSyncSummary;
    const relays = this.getAllRelays();
    const relayRows = relays.map((url) => {
      const st = sum?.perRelayStats?.[url];
      const dotCls = st?.status === 'eose' ? 'ok' : st?.status === 'error' || st?.status === 'closed' ? 'err' : 'warn';
      const detail = st
        ? `${st.status.toUpperCase()} · ${st.eventCount} raw event(s)${st.reason ? ` (${st.reason})` : ''}`
        : 'Not queried yet';
      return el(
        'div',
        { class: 'surface-card', style: { padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: '0' } }, el('span', { class: `status-dot ${dotCls}` }), el('code', { style: { fontSize: '0.78rem' } }, url)),
        el('span', { style: { fontSize: '0.78rem', color: 'var(--text-secondary)' } }, detail)
      );
    });

    const addRelayInput = el('input', { type: 'url', class: 'input', placeholder: 'Add Android Astraea relay (wss://…)' });
    const addRelayBtn = el(
      'button',
      {
        type: 'button',
        class: 'btn btn-tonal',
        onClick: async () => {
          const norm = normalizeSecureRelayUrl(addRelayInput.value);
          if (!norm) {
            this.toast.show('Invalid relay URL (wss:// required for public hosts).', { tone: 'error' });
            return;
          }
          this.state.settings.relays = sanitizeRelayList([...this.state.settings.relays, norm], 16);
          this.state.settings.relaysCustomized = true;
          await this.storage.setKv('settings', this.state.settings);
          modal.close();
          await this.syncNow(true);
          this.openSyncDiagnosticsModal();
        },
      },
      'Add & Sync'
    );

    const metrics = sum
      ? el(
          'div',
          { class: 'surface-card', style: { padding: '12px', fontSize: '0.82rem', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px 12px' } },
          el('span', null, `Raw kind:30078 fetched: ${sum.raw30078Count ?? 0}`),
          el('span', null, `Astraea d=epochs:* found: ${sum.epochsCount ?? 0}`),
          el('span', null, `Formstr events decoded: ${sum.formstrCount ?? 0}`),
          el('span', null, `NIP-52 events decoded: ${sum.nip52Count ?? 0}`),
          el('span', null, `Active events merged: ${sum.activeCount ?? 0}`),
          el('span', null, `Deleted tombstones: ${sum.tombstoneCount ?? 0}`),
          el('span', null, `Already up to date: ${sum.unchangedCount ?? 0}`),
          el('span', null, `Signature/auth errors: ${sum.authErrors ?? 0}`),
          el('span', null, `NIP-44 decrypt errors: ${sum.decryptErrors ?? 0}`),
          el('span', null, `JSON parse errors: ${sum.parseErrors ?? 0}`),
          el('span', null, `d-tag mismatches: ${sum.dTagMismatches ?? 0}`),
          sum.truncated || sum.incompleteRelays?.length
            ? el(
                'span',
                { style: { gridColumn: '1 / -1', color: 'var(--semantic-warning)' } },
                `Partial history: ${sum.truncated ? 'local safety limit reached' : `${sum.incompleteRelays.length} relay(s) stopped before the end`}`
              )
            : null,
          sum.lastErrorCode
            ? el('span', { style: { gridColumn: '1 / -1', color: 'var(--semantic-warning)' } }, `Last error: ${sum.lastErrorCode}`)
            : null
        )
      : el('div', { style: { fontSize: '0.85rem', color: 'var(--text-muted)' } }, 'No sync cycle has completed yet. Click "Re-sync Now" below.');

    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      el(
        'div',
        { style: { fontSize: '0.82rem', color: 'var(--text-secondary)' } },
        `Signer: ${s.isConnected ? `${s.signerType?.toUpperCase()} (${truncatePubkey(npubEncode(s.pubkeyHex), 12, 6)})` : 'Not connected'} · Local stored events: ${this.state.events.length}`
      ),
      metrics,
      el('strong', { style: { fontSize: '0.88rem' } }, `Relays Queried (${relays.length})`),
      el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '220px', overflowY: 'auto' } }, ...relayRows),
      el('div', { style: { display: 'flex', gap: '8px' } }, addRelayInput, addRelayBtn)
    );

    const modal = showModal({
      title: 'Calendar Sync Diagnostics',
      body,
      wide: true,
      footer: [
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          onClick: async () => {
            modal.close();
            await this.syncNow(true);
            this.openSyncDiagnosticsModal();
          },
        }, 'Re-sync Now'),
        el('button', { type: 'button', class: 'btn btn-ghost', onClick: () => modal.close() }, 'Close'),
      ],
    });
  }

  openShortcutsHelp() {
    const rows = this.shortcuts.list().map((s) =>
      el(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--border-subtle)' } },
        el('span', null, s.description),
        el('span', { class: 'chip' }, s.combo)
      )
    );
    showModal({ title: 'Keyboard Shortcuts', body: el('div', null, ...rows) });
  }
}

new CalendarApp().init();
