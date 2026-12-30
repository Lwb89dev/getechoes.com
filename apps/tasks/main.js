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
  nextMonotonicTimestampMs,
} from './packages/echoes_core/index.js';
import { RelayPool, fetchProfile, fetchNip65Relays } from './packages/echoes_nostr/index.js';
import { SignerManager } from './packages/echoes_signer/index.js';
import {
  AccountStorage,
  OriginSessionStore,
  inspectBrowserStorage,
  requestPersistentStorage,
} from './packages/echoes_storage/index.js';
import { SyncEngine } from './packages/echoes_sync/index.js';
import {
  TASK_COLORS,
  computeCardSurfaceStyle,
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
  DEFAULT_TASKS_RELAYS,
  SUGGESTED_TASKS_RELAYS,
  TASK_REMINDER_PRESETS,
  taskFromJson,
  createOrUpdateTask,
  sortTasksUpstreamOrder,
  shouldMirrorToCalendar,
  TasksSyncService,
} from './integrations/kairos/index.js';

const APP_ID = 'tasks';
const APP_NAME = 'Echoes Tasks';

function startOfLocalDayMs(d = new Date()) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function toDatetimeLocal(isoUtc) {
  const d = new Date(isoUtc);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Settings that belong to one account and must not carry over to the next one. */
function defaultAccountSettings() {
  return { relays: [...DEFAULT_TASKS_RELAYS], homeRelayUrl: null };
}

class TasksApp {
  constructor() {
    this.logger = new DiagnosticsLogger(APP_ID);
    this.i18n = new I18n('./locales');
    this.relayPool = new RelayPool();
    this.signerManager = new SignerManager();
    this.shortcuts = new ShortcutRegistry();
    this.toast = new ToastHost();
    this.reminders = new ReminderScheduler({
      onReminderFire: (item) => {
        this.toast.show(`Task Reminder: ${item.title}`, { tone: 'warn', durationMs: 10_000 });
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
      smartList: 'all', // all | today | upcoming | overdue | completed
      tagFilter: null,
      searchQuery: '',
      sortBy: 'upstream', // upstream | priority | updated
      showCompletedDrawer: false,
      selectedTaskId: null,
      multiSelected: new Set(),
      tasks: [],
      profile: null,
      hasUnsavedEdit: false,
      settings: {
        ...defaultAccountSettings(),
        theme: 'dark',
        locale: 'system',
        notificationsEnabled: true,
        profileClientId: DEFAULT_PROFILE_CLIENT_ID,
        customProfileTemplate: '',
      },
    };
  }

  async init() {
    this.config = await loadRuntimeConfig('./echoes-config.json');
    this.sessionStore = await new OriginSessionStore(APP_ID).open();
    this.state.settings.theme = (await this.sessionStore.getPreference('theme', 'dark')) || 'dark';
    this.state.settings.locale = (await this.sessionStore.getPreference('locale', 'system')) || 'system';
    this.state.settings.profileClientId = (await this.sessionStore.getPreference('profileClientId', DEFAULT_PROFILE_CLIENT_ID)) || DEFAULT_PROFILE_CLIENT_ID;
    this.state.settings.customProfileTemplate = (await this.sessionStore.getPreference('customProfileTemplate', '')) || '';
    this.applyTheme();
    await this.i18n.init(this.state.settings.locale);

    this.pwa = new PwaManager({
      swUrl: './sw.js',
      hasUnsavedChanges: () => this.state.hasUnsavedEdit,
      onUpdateReady: (apply) => {
        this.toast.show('A new version of Echoes Tasks is ready.', {
          tone: 'info',
          actionLabel: 'Update now',
          onAction: () => {
            if (!apply()) this.toast.show('Finish editing before updating.', { tone: 'warn' });
          },
          durationMs: 0,
        });
      },
    });
    this.pwa.init();

    this.mountShell();
    this.registerShortcuts();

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
  }

  getAllRelays() {
    const list = [...(this.state.settings.relays || [])];
    if (this.state.settings.homeRelayUrl) list.push(this.state.settings.homeRelayUrl);
    return sanitizeRelayList(list, 12);
  }

  mountShell() {
    this.shell = mountAppShell({
      root: document.getElementById('app'),
      appId: APP_ID,
      appName: APP_NAME,
      iconSrc: './icons/icon-192.png',
      config: this.config,
      navItems: [
        { id: 'all', icon: '☑', label: 'All', active: true, onClick: () => this.setSmartList('all') },
        { id: 'today', icon: '☀', label: 'Today', onClick: () => this.setSmartList('today') },
        { id: 'upcoming', icon: '◷', label: 'Upcoming', onClick: () => this.setSmartList('upcoming') },
        { id: 'completed', icon: '✓', label: 'Done', onClick: () => this.setSmartList('completed') },
      ],
      onSyncClick: () => this.syncNow(true),
      onSettingsClick: () => this.openSettingsModal(),
      onAccountClick: () => this.openAccountMenu(),
      onCommandPaletteClick: () => this.openCommands(),
      onFabClick: () => this.openTaskEditor(),
      fabLabel: 'New task',
    });

    this.signerManager.onChange(() => this.updateChromeState());
  }

  registerShortcuts() {
    this.shortcuts.register({ id: 'cmd', key: 'k', ctrlOrMeta: true, allowInInput: true, description: 'Command palette', action: () => this.openCommands() });
    this.shortcuts.register({ id: 'new', key: 'n', description: 'Create new task', group: 'Tasks', action: () => this.openTaskEditor() });
    this.shortcuts.register({ id: 'all', key: '1', description: 'Show All tasks', group: 'Views', action: () => this.setSmartList('all') });
    this.shortcuts.register({ id: 'today', key: '2', description: 'Show Today', group: 'Views', action: () => this.setSmartList('today') });
    this.shortcuts.register({ id: 'upcoming', key: '3', description: 'Show Upcoming', group: 'Views', action: () => this.setSmartList('upcoming') });
    this.shortcuts.register({ id: 'overdue', key: '4', description: 'Show Overdue', group: 'Views', action: () => this.setSmartList('overdue') });
    this.shortcuts.register({ id: 'done', key: '5', description: 'Show Completed', group: 'Views', action: () => this.setSmartList('completed') });
    this.shortcuts.register({ id: 'help', key: '?', shift: true, description: 'Keyboard shortcuts', action: () => this.openShortcutsHelp() });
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
      this.state.tasks = [];
      this.state.selectedTaskId = null;
      this.state.multiSelected.clear();
      this.state.tagFilter = null;
      this.state.searchQuery = '';
    }
    this.storage.onTabEvent((msg) => {
      if (msg.type === 'record_updated' || msg.type === 'record_deleted') this.reloadTasks().catch(() => {});
      else if (msg.type === 'locked' || msg.type === 'encryption_changed') this.reloadTasks().catch(() => {});
      else if (msg.type === 'data_wiped') window.location.reload();
    });

    const saved = await this.storage.getKv('settings');
    if (saved) this.state.settings = { ...this.state.settings, ...saved };
    this.applyTheme();
    this.reminders.setEnabled(this.state.settings.notificationsEnabled !== false);

    this.syncService = new TasksSyncService({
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
      onPullProgress: () => this.showPulledTasks(),
      pullRemote: async (relays, opts) => {
        const res = await this.syncService.pullRemote(relays, opts);
        if (res.mergedCount > 0) await this.reloadTasks();
        return res;
      },
      redeliver: (event, relays) => this.relayPool.publishEvent(relays, event),
      processQueueItem: async (item, relays) => {
        const rec = await this.storage.getRecord(item.recordId);
        if (!rec) return { done: true };
        const res = await this.syncService.processTaskOperation(rec, relays);
        if (res.done) await this.reloadTasks();
        return res;
      },
    });

    const cachedProfile = await this.storage.getKv('profile');
    this.state.profile = cachedProfile?.publicKeyHex === pubkeyHex ? cachedProfile : null;
    await this.reloadTasks();
    this.updateChromeState();
  }

  async discoverUserRelaysAndSync(pubkeyHex, userInitiated = false) {
    const { storage } = this;
    try {
      const nip65 = await fetchNip65Relays(this.relayPool, pubkeyHex, this.getAllRelays());
      if (this.storage !== storage) return; // The account was switched meanwhile
      if (nip65.length > 0) {
        this.state.settings.relays = sanitizeRelayList([...this.state.settings.relays, ...nip65], 12);
        await this.storage.setKv('settings', this.state.settings);
        this.updateChromeState();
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
    } catch { /* ignore */ }
  }

  async reloadTasks() {
    if (this.storage.isLocked()) {
      this.state.tasks = [];
      this.render();
      return;
    }
    await this.loadTasksFromStorage();
    this.rescheduleReminders();
    this.render();
  }

  async loadTasksFromStorage() {
    const all = await this.storage.getAllRecords();
    this.state.tasks = sortTasksUpstreamOrder(all.filter((t) => !t.deleted));
  }

  /** Shows tasks merged so far, unless that would interrupt typing or a selection. */
  async showPulledTasks() {
    if (this.storage.isLocked()) return;
    await this.loadTasksFromStorage();
    const isTyping = this.shell.main.contains(document.activeElement) &&
      document.activeElement.matches('input, textarea, select');
    if (!isTyping && this.state.multiSelected.size === 0) this.renderWorkspace();
  }

  rescheduleReminders() {
    const items = [];
    for (const t of this.state.tasks) {
      if (t.status === 'done' || !t.dueDate || !t.reminders?.length) continue;
      const dueMs = Date.parse(t.dueDate);
      for (const rem of t.reminders) {
        items.push({
          key: `${t.id}:${dueMs}:${rem.minutesBefore}`,
          fireAtMs: dueMs - rem.minutesBefore * 60_000,
          title: t.title,
          body: rem.minutesBefore === 0 ? 'Due now' : `Due in ${rem.minutesBefore} min`,
          recordId: t.id,
        });
      }
    }
    this.reminders.reschedule(items);
  }

  updateChromeState() {
    if (!this.shell) return;
    const s = this.signerManager.getState();
    const sync = this.syncEngine?.getState() || { running: false, pendingCount: 0, lastError: null };
    this.shell.updateAccount({ pubkeyHex: s.pubkeyHex, profile: this.state.profile, signerType: s.signerType });
    this.shell.updateSyncStatus({ ...sync, isConnected: s.isConnected, relayCount: this.getAllRelays().length });
  }

  async syncNow(userInitiated = false) {
    if (this.storage.isLocked()) return;
    const relays = this.getAllRelays();
    if (!this.signerManager.getState().isConnected) {
      if (userInitiated) this.openSignIn();
      return;
    }
    if (relays.length === 0) {
      if (userInitiated) this.toast.show('Add at least one relay in Settings to synchronize.', { tone: 'warn' });
      return;
    }
    const res = await this.syncEngine.runSync({ force: userInitiated, relays });
    if (userInitiated) {
      this.toast.show(
        res.ok ? `Synced (${res.pulled} pulled, ${res.pushed} published).` : (res.error || 'Sync incomplete.'),
        { tone: res.ok ? 'success' : 'warn' }
      );
    }
  }

  setSmartList(list) {
    this.state.smartList = list;
    this.state.tagFilter = null;
    this.shell.setActiveNav(list);
    this.render();
  }

  async saveTask(fields, existing = null) {
    const pubkey = this.signerManager.getState().pubkeyHex;
    const task = createOrUpdateTask({ ...fields, syncOwnerPubkey: pubkey }, existing);
    await this.storage.putRecord(task.id, task);
    if (!task.localOnly || task.nostrEventId || task.calendarNostrEventId || task.calendarMirrorRetractionPending) {
      await this.syncEngine.enqueue({
        id: task.id,
        type: task.localOnly ? 'retract' : 'upsert',
        recordId: task.id,
        updatedAtMs: Date.parse(task.updatedAt),
      });
    }
    this.state.selectedTaskId = task.id;
    await this.reloadTasks();
    this.syncNow(false).catch(() => {});
    return task;
  }

  async toggleTaskStatus(task) {
    const nextStatus = task.status === 'done' ? 'pending' : 'done';
    await this.saveTask({ ...task, status: nextStatus }, task);
  }

  async deleteTask(task) {
    const prevSnapshot = structuredClone(task);
    const updatedMs = nextMonotonicTimestampMs(Date.parse(task.updatedAt));
    const tombstone = {
      ...task,
      deleted: true,
      synced: false,
      deletionRequestPending: !task.localOnly,
      calendarMirrorRetractionPending: Boolean(task.calendarNostrEventId || task.mirrorToCalendar),
      updatedAt: new Date(updatedMs).toISOString(),
    };
    await this.storage.putRecord(task.id, tombstone);
    if (!task.localOnly || task.nostrEventId || task.calendarNostrEventId) {
      await this.syncEngine.enqueue({
        id: task.id,
        type: 'delete',
        recordId: task.id,
        updatedAtMs: updatedMs,
      });
    }
    if (this.state.selectedTaskId === task.id) this.state.selectedTaskId = null;
    this.state.multiSelected.delete(task.id);
    await this.reloadTasks();
    this.syncNow(false).catch(() => {});

    this.toast.show(`Deleted "${task.title}"`, {
      tone: 'info',
      actionLabel: 'Undo',
      onAction: async () => {
        const restored = {
          ...prevSnapshot,
          deleted: false,
          synced: false,
          updatedAt: new Date(nextMonotonicTimestampMs(updatedMs)).toISOString(),
        };
        await this.storage.putRecord(restored.id, restored);
        if (!restored.localOnly) {
          await this.syncEngine.enqueue({ id: restored.id, type: 'upsert', recordId: restored.id, updatedAtMs: Date.parse(restored.updatedAt) });
        }
        await this.reloadTasks();
        this.syncNow(false).catch(() => {});
      },
      durationMs: 7000,
    });
  }

  getListCounts() {
    const now = Date.now();
    const todayStart = startOfLocalDayMs();
    const tomorrowStart = todayStart + 86_400_000;
    const pending = this.state.tasks.filter((t) => t.status !== 'done');
    const completed = this.state.tasks.filter((t) => t.status === 'done');
    return {
      all: pending.length,
      today: pending.filter((t) => t.dueDate && Date.parse(t.dueDate) >= todayStart && Date.parse(t.dueDate) < tomorrowStart).length,
      upcoming: pending.filter((t) => t.dueDate && Date.parse(t.dueDate) >= tomorrowStart).length,
      overdue: pending.filter((t) => t.dueDate && Date.parse(t.dueDate) < now).length,
      completed: completed.length,
    };
  }

  getVisibleTasks() {
    const now = Date.now();
    const todayStart = startOfLocalDayMs();
    const tomorrowStart = todayStart + 86_400_000;
    const q = this.state.searchQuery.trim().toLowerCase();

    let list = this.state.tasks.filter((t) => {
      if (this.state.tagFilter && !(t.tags || []).includes(this.state.tagFilter)) return false;
      if (q) {
        const hit =
          t.title.toLowerCase().includes(q) ||
          (t.description || '').toLowerCase().includes(q) ||
          (t.tags || []).some((tg) => tg.toLowerCase().includes(q));
        if (!hit) return false;
      }
      if (this.state.smartList === 'completed') return t.status === 'done';
      if (this.state.smartList === 'today') {
        return t.status !== 'done' && t.dueDate && Date.parse(t.dueDate) >= todayStart && Date.parse(t.dueDate) < tomorrowStart;
      }
      if (this.state.smartList === 'upcoming') {
        return t.status !== 'done' && t.dueDate && Date.parse(t.dueDate) >= tomorrowStart;
      }
      if (this.state.smartList === 'overdue') {
        return t.status !== 'done' && t.dueDate && Date.parse(t.dueDate) < now;
      }
      return t.status !== 'done';
    });

    if (this.state.sortBy === 'priority') {
      list = [...list].sort((a, b) => (b.priority || 0) - (a.priority || 0));
    } else if (this.state.sortBy === 'updated') {
      list = [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return list;
  }

  // ---------- Rendering ----------

  render() {
    clearNode(this.shell.sidebar);
    clearNode(this.shell.main);

    if (this.storage?.isLocked()) {
      this.renderLockedView();
      return;
    }

    this.renderSidebar();
    this.renderWorkspace();
  }

  renderLockedView() {
    const pw = el('input', { type: 'password', class: 'input', placeholder: 'Workspace passphrase' });
    const err = el('div', { style: { color: 'var(--semantic-error)', fontSize: '0.86rem' } });
    const unlock = async () => {
      if (!(await this.storage.unlock(pw.value))) {
        err.textContent = 'Incorrect passphrase.';
        return;
      }
      await this.reloadTasks();
    };
    pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
    this.shell.main.appendChild(
      el(
        'div',
        { class: 'surface-card glass-pane', style: { maxWidth: '420px', margin: '48px auto', padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px' } },
        el('h1', { class: 'echoes-heading', style: { fontSize: '1.3rem' } }, 'Tasks Workspace Locked'),
        el('p', { style: { margin: 0, color: 'var(--text-secondary)', fontSize: '0.9rem' } }, 'Enter your local passphrase to unlock your encrypted task store.'),
        pw,
        err,
        el('button', { type: 'button', class: 'btn btn-primary', onClick: unlock }, 'Unlock')
      )
    );
  }

  renderSidebar() {
    const counts = this.getListCounts();
    const newBtn = el('button', { type: 'button', class: 'btn btn-primary', onClick: () => { this.shell.closeSidebar(); this.openTaskEditor(); } }, '+ New Task');

    const search = el('input', {
      type: 'search',
      class: 'input',
      placeholder: 'Search tasks or tags…',
      value: this.state.searchQuery,
      'aria-label': 'Search tasks',
    });
    search.addEventListener('input', () => {
      this.state.searchQuery = search.value;
      this.renderWorkspace();
    });

    const smartItems = [
      { id: 'all', label: 'All Tasks', count: counts.all },
      { id: 'today', label: 'Today', count: counts.today },
      { id: 'upcoming', label: 'Upcoming', count: counts.upcoming },
      { id: 'overdue', label: 'Overdue', count: counts.overdue },
      { id: 'completed', label: 'Completed', count: counts.completed },
    ];
    const smartNav = el(
      'nav',
      { class: 'smart-nav', 'aria-label': 'Task smart lists' },
      ...smartItems.map((it) =>
        el(
          'button',
          {
            type: 'button',
            class: `smart-nav-btn ${this.state.smartList === it.id && !this.state.tagFilter ? 'active' : ''}`,
            onClick: () => { this.shell.closeSidebar(); this.setSmartList(it.id); },
          },
          el('span', null, it.label),
          el('span', { class: 'chip', style: { minHeight: '22px', padding: '0 8px' } }, String(it.count))
        )
      )
    );

    // Tag list derived from upstream Task.tags
    const tagCounts = new Map();
    for (const t of this.state.tasks) {
      if (t.status === 'done') continue;
      for (const tg of t.tags || []) tagCounts.set(tg, (tagCounts.get(tg) || 0) + 1);
    }

    const tagsSection =
      tagCounts.size > 0
        ? el(
            'section',
            { class: 'surface-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
            el('strong', { style: { fontSize: '0.84rem' } }, 'Tags'),
            el(
              'div',
              { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
              ...[...tagCounts.entries()].map(([tg, c]) =>
                el(
                  'button',
                  {
                    type: 'button',
                    class: `chip ${this.state.tagFilter === tg ? 'active' : ''}`,
                    onClick: () => {
                      this.state.tagFilter = this.state.tagFilter === tg ? null : tg;
                      this.shell.closeSidebar();
                      this.render();
                    },
                  },
                  `#${tg} (${c})`
                )
              )
            )
          )
        : null;

    this.shell.sidebar.append(newBtn, search, smartNav);
    if (tagsSection) this.shell.sidebar.append(tagsSection);
  }

  renderWorkspace() {
    clearNode(this.shell.main);
    const listTitleMap = {
      all: 'All Tasks',
      today: 'Today',
      upcoming: 'Upcoming',
      overdue: 'Overdue',
      completed: 'Completed',
    };
    const heading = this.state.tagFilter ? `#${this.state.tagFilter}` : listTitleMap[this.state.smartList];

    const sortSelect = el(
      'select',
      { class: 'select', style: { width: 'auto', minHeight: '36px', padding: '4px 10px' }, 'aria-label': 'Sort tasks' },
      el('option', { value: 'upstream', selected: this.state.sortBy === 'upstream' }, 'Sort: Due date (Kairos)'),
      el('option', { value: 'priority', selected: this.state.sortBy === 'priority' }, 'Sort: Priority'),
      el('option', { value: 'updated', selected: this.state.sortBy === 'updated' }, 'Sort: Recently updated')
    );
    sortSelect.addEventListener('change', () => {
      this.state.sortBy = sortSelect.value;
      this.renderWorkspace();
    });

    // Quick task creation bar (desktop productivity)
    const quickInput = el('input', {
      type: 'text',
      class: 'input',
      placeholder: 'Quick add task… (Enter to save)',
      'aria-label': 'Quick add task title',
    });
    const quickAdd = async () => {
      const title = quickInput.value.trim();
      if (!title) return;
      const dueDate = this.state.smartList === 'today' ? new Date(new Date().setHours(23, 59, 0, 0)).toISOString() : null;
      await this.saveTask({
        title,
        dueDate,
        tags: this.state.tagFilter ? [this.state.tagFilter] : [],
      });
      quickInput.value = '';
    };
    quickInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') quickAdd(); });
    const quickBar = el(
      'div',
      { class: 'surface-card quick-add-bar' },
      quickInput,
      el('button', { type: 'button', class: 'btn btn-primary', onClick: quickAdd }, 'Add')
    );

    // Multi-select batch bar
    const batchBar =
      this.state.multiSelected.size > 0
        ? el(
            'div',
            { class: 'batch-bar' },
            el('strong', null, `${this.state.multiSelected.size} selected`),
            el(
              'div',
              { style: { display: 'flex', gap: '6px' } },
              el('button', {
                type: 'button',
                class: 'btn btn-tonal',
                style: { minHeight: '32px' },
                onClick: async () => {
                  for (const id of [...this.state.multiSelected]) {
                    const t = this.state.tasks.find((x) => x.id === id);
                    if (t && t.status !== 'done') await this.toggleTaskStatus(t);
                  }
                  this.state.multiSelected.clear();
                  this.renderWorkspace();
                },
              }, 'Complete'),
              el('button', {
                type: 'button',
                class: 'btn btn-danger',
                style: { minHeight: '32px' },
                onClick: async () => {
                  for (const id of [...this.state.multiSelected]) {
                    const t = this.state.tasks.find((x) => x.id === id);
                    if (t) await this.deleteTask(t);
                  }
                  this.state.multiSelected.clear();
                },
              }, 'Delete'),
              el('button', {
                type: 'button',
                class: 'btn btn-ghost',
                style: { minHeight: '32px' },
                onClick: () => { this.state.multiSelected.clear(); this.renderWorkspace(); },
              }, 'Clear')
            )
          )
        : null;

    const visible = this.getVisibleTasks();
    const completedAll = this.state.tasks.filter((t) => t.status === 'done');

    const listEl =
      visible.length === 0
        ? el(
            'div',
            { class: 'surface-card', style: { padding: '28px', textAlign: 'center', color: 'var(--text-muted)' } },
            'No tasks in this view. Type above or press N to create a task.'
          )
        : el('div', { class: 'task-list' }, ...visible.map((t) => this.buildTaskRow(t)));

    // Upstream Kairos collapsible Completed drawer when viewing 'all'
    const completedDrawer =
      this.state.smartList === 'all' && completedAll.length > 0
        ? el(
            'section',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' } },
            el(
              'button',
              {
                type: 'button',
                class: 'btn btn-ghost',
                style: { alignSelf: 'flex-start' },
                onClick: () => {
                  this.state.showCompletedDrawer = !this.state.showCompletedDrawer;
                  this.renderWorkspace();
                },
              },
              `${this.state.showCompletedDrawer ? '▾' : '▸'} Completed (${completedAll.length})`
            ),
            this.state.showCompletedDrawer
              ? el('div', { class: 'task-list' }, ...completedAll.map((t) => this.buildTaskRow(t)))
              : null
          )
        : null;

    const headerRow = el(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
      el('h1', { class: 'echoes-heading', style: { fontSize: '1.35rem' } }, heading),
      sortSelect
    );

    const center = el('div', { class: 'tasks-center' }, headerRow, quickBar, batchBar, listEl, completedDrawer);
    const inspector = this.buildInspector();

    this.shell.main.appendChild(el('div', { class: 'tasks-workspace' }, center, inspector));
  }

  buildTaskRow(task) {
    const isDark = this.state.settings.theme !== 'light';
    const rawHex = task.color && TASK_COLORS[task.color] ? TASK_COLORS[task.color].hex : null;
    const style = rawHex ? computeCardSurfaceStyle(rawHex, isDark) : null;
    const isDone = task.status === 'done';
    const isOverdue = !isDone && task.dueDate && Date.parse(task.dueDate) < Date.now();
    const isSelected = this.state.selectedTaskId === task.id;

    return el(
      'article',
      {
        class: `task-row surface-card ${isSelected ? 'selected' : ''}`,
        style: style ? { background: style.background, color: style.color, borderColor: style.borderColor } : null,
        onClick: (e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey) {
            if (this.state.multiSelected.has(task.id)) this.state.multiSelected.delete(task.id);
            else this.state.multiSelected.add(task.id);
          } else {
            this.state.selectedTaskId = task.id;
          }
          this.renderWorkspace();
        },
      },
      el(
        'button',
        {
          type: 'button',
          class: `task-check ${isDone ? 'done' : ''}`,
          'aria-label': isDone ? `Reopen ${task.title}` : `Complete ${task.title}`,
          onClick: (e) => {
            e.stopPropagation();
            this.toggleTaskStatus(task);
          },
        },
        isDone ? el('span', null, '✓') : null
      ),
      el(
        'div',
        { class: 'task-body' },
        el('div', { class: `task-title ${isDone ? 'done' : ''}` }, task.title),
        el(
          'div',
          { class: 'task-meta', style: { color: style?.mutedColor || 'var(--text-muted)' } },
          task.dueDate
            ? el('span', { style: isOverdue && !style ? { color: 'var(--semantic-error)', fontWeight: 700 } : null }, `◷ ${this.i18n.formatDateTime(task.dueDate)}`)
            : null,
          task.priority ? el('span', null, `⚑ P${task.priority}`) : null,
          task.tags?.length ? el('span', null, task.tags.map((t) => `#${t}`).join(' · ')) : null,
          task.reminders?.length ? el('span', null, `🔔 ${task.reminders.length}`) : null,
          shouldMirrorToCalendar(task) ? el('span', null, '📅 Calendar') : null,
          task.localOnly ? el('span', null, '🔒 Local only') : task.synced ? el('span', null, '☁ Synced') : null
        )
      )
    );
  }

  buildInspector() {
    const task = this.state.tasks.find((t) => t.id === this.state.selectedTaskId);
    if (!task) {
      return el(
        'aside',
        { class: 'surface-card task-inspector', 'aria-label': 'Task details' },
        el('strong', null, 'Task Details'),
        el('p', { style: { margin: 0, color: 'var(--text-muted)', fontSize: '0.88rem' } }, 'Select a task to inspect details, priority, reminders, and Echoes Calendar mirroring. Hold Ctrl/Cmd + click rows for multi-select.')
      );
    }

    const mirrorStatus = !task.mirrorToCalendar
      ? 'Not mirrored'
      : task.calendarNostrEventId
      ? 'Mirrored to Echoes Calendar (kind: 30078)'
      : 'Scheduled for Calendar mirror on next sync';

    return el(
      'aside',
      { class: 'surface-card task-inspector', 'aria-label': 'Selected task details' },
      el('h2', { class: 'echoes-heading', style: { fontSize: '1.15rem' } }, task.title),
      task.description
        ? el('p', { style: { margin: 0, whiteSpace: 'pre-wrap', fontSize: '0.92rem' } }, task.description)
        : null,
      el('div', { style: { fontSize: '0.86rem', color: 'var(--text-secondary)' } }, `Status: ${task.status === 'done' ? 'Completed' : 'Pending'}`),
      task.dueDate
        ? el('div', { style: { fontSize: '0.86rem' } }, `Due: ${this.i18n.formatDateTime(task.dueDate)}`)
        : null,
      task.priority
        ? el('div', { style: { fontSize: '0.86rem' } }, `Priority: ${task.priority} / 5`)
        : null,
      task.tags?.length
        ? el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } }, ...task.tags.map((tg) => el('span', { class: 'chip' }, `#${tg}`)))
        : null,
      task.reminders?.length
        ? el('div', { style: { fontSize: '0.84rem', color: 'var(--text-muted)' } }, `Reminders: ${task.reminders.map((r) => (r.minutesBefore === 0 ? 'At due time' : `${r.minutesBefore}m before`)).join(', ')}`)
        : null,
      el('div', { class: 'chip', style: { alignSelf: 'flex-start' } }, `Calendar: ${mirrorStatus}`),
      el(
        'div',
        { class: 'chip', style: { alignSelf: 'flex-start' } },
        task.localOnly ? '🔒 Local only (never published)' : task.synced ? '✓ Synced (kind: 30789)' : 'Pending Nostr sync'
      ),
      el(
        'div',
        { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        el('button', { type: 'button', class: 'btn btn-primary', onClick: () => this.toggleTaskStatus(task) }, task.status === 'done' ? 'Reopen' : 'Complete'),
        el('button', { type: 'button', class: 'btn btn-tonal', onClick: () => this.openTaskEditor(task) }, 'Edit'),
        el('button', { type: 'button', class: 'btn btn-danger', onClick: () => this.deleteTask(task) }, 'Delete')
      )
    );
  }

  openTaskEditor(existing = null) {
    this.state.hasUnsavedEdit = true;
    const titleInput = el('input', { type: 'text', class: 'input', value: existing?.title || '', placeholder: 'What needs to be done?', maxlength: 512 });
    const descInput = el('textarea', { class: 'textarea', placeholder: 'Notes & details (encrypted with NIP-44)' }, existing?.description || '');
    const dueInput = el('input', { type: 'datetime-local', class: 'input', value: existing?.dueDate ? toDatetimeLocal(existing.dueDate) : '' });
    const tagsInput = el('input', { type: 'text', class: 'input', value: (existing?.tags || []).join(', '), placeholder: 'work, errands, nostr (comma-separated)' });

    let priority = existing?.priority ?? null;
    const prioWrap = el('div', { class: 'priority-seg' });
    const renderPrio = () => {
      clearNode(prioWrap);
      for (const p of [null, 1, 2, 3, 4, 5]) {
        prioWrap.appendChild(
          el('button', {
            type: 'button',
            class: priority === p ? 'active' : '',
            onClick: () => { priority = p; renderPrio(); },
          }, p == null ? 'None' : String(p))
        );
      }
    };
    renderPrio();

    let color = existing?.color ?? null;
    const swatchRow = el('div', { class: 'swatch-row' });
    const renderSwatches = () => {
      clearNode(swatchRow);
      swatchRow.appendChild(
        el('button', {
          type: 'button',
          class: `swatch-btn ${color === null ? 'selected' : ''}`,
          style: { background: 'var(--surface-elevated)' },
          'aria-label': 'Default surface color',
          onClick: () => { color = null; renderSwatches(); },
        }, '∅')
      );
      for (const c of Object.values(TASK_COLORS)) {
        swatchRow.appendChild(
          el('button', {
            type: 'button',
            class: `swatch-btn ${color === c.name ? 'selected' : ''}`,
            style: { background: c.hex },
            'aria-label': `Color ${c.label}`,
            onClick: () => { color = c.name; renderSwatches(); },
          })
        );
      }
    };
    renderSwatches();

    const remindersSet = new Set((existing?.reminders || []).map((r) => r.minutesBefore));
    const remRow = el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } });
    const renderRems = () => {
      clearNode(remRow);
      for (const m of TASK_REMINDER_PRESETS) {
        remRow.appendChild(
          el('button', {
            type: 'button',
            class: `chip ${remindersSet.has(m) ? 'active' : ''}`,
            disabled: !dueInput.value,
            onClick: () => {
              if (remindersSet.has(m)) remindersSet.delete(m);
              else remindersSet.add(m);
              renderRems();
            },
          }, m === 0 ? 'At due time' : m >= 1440 ? '1d' : `${m}m`)
        );
      }
    };

    const syncCheck = el('input', { type: 'checkbox', checked: !existing?.localOnly });
    const mirrorCheck = el('input', { type: 'checkbox', checked: Boolean(existing?.mirrorToCalendar), disabled: !dueInput.value || !syncCheck.checked });

    const refreshDueDependent = () => {
      const hasDue = Boolean(dueInput.value);
      if (hasDue && remindersSet.size === 0 && !existing) remindersSet.add(60); // Upstream default 60m
      mirrorCheck.disabled = !hasDue || !syncCheck.checked;
      if (!hasDue || !syncCheck.checked) mirrorCheck.checked = false;
      renderRems();
    };
    dueInput.addEventListener('change', refreshDueDependent);
    syncCheck.addEventListener('change', refreshDueDependent);
    renderRems();

    const onSave = async () => {
      const title = titleInput.value.trim();
      if (!title) {
        this.toast.show('Task title is required.', { tone: 'warn' });
        titleInput.focus();
        return;
      }
      const dueDate = dueInput.value ? new Date(dueInput.value).toISOString() : null;
      const tags = tagsInput.value.split(',').map((s) => s.trim()).filter(Boolean);
      await this.saveTask(
        {
          title,
          description: descInput.value.trim() || null,
          dueDate,
          tags,
          priority,
          color,
          reminders: dueDate ? [...remindersSet].map((minutesBefore) => ({ minutesBefore })) : [],
          localOnly: !syncCheck.checked,
          mirrorToCalendar: Boolean(dueDate && syncCheck.checked && mirrorCheck.checked),
        },
        existing
      );
      this.state.hasUnsavedEdit = false;
      modal.close();
      this.toast.show(existing ? 'Task updated.' : 'Task created.', { tone: 'success' });
    };

    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      el('div', null, el('label', { class: 'field-label' }, 'Title'), titleInput),
      el('div', null, el('label', { class: 'field-label' }, 'Description'), descInput),
      el(
        'div',
        { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' } },
        el('div', null, el('label', { class: 'field-label' }, 'Due date & time'), dueInput),
        el('div', null, el('label', { class: 'field-label' }, 'Tags'), tagsInput)
      ),
      el('div', null, el('label', { class: 'field-label' }, 'Priority (1–5)'), prioWrap),
      el('div', null, el('label', { class: 'field-label' }, 'Color'), swatchRow),
      el('div', null, el('label', { class: 'field-label' }, 'Reminders (requires due date)'), remRow),
      el('label', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, syncCheck, 'Sync to Nostr (kind: 30789, NIP-44 encrypted)'),
      el('label', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, mirrorCheck, 'Mirror to Echoes Calendar (Astraea kind: 30078)')
    );

    const modal = showModal({
      title: existing ? 'Edit Task' : 'New Task',
      body,
      wide: true,
      onClose: () => { this.state.hasUnsavedEdit = false; },
      footer: [
        el('button', { type: 'button', class: 'btn btn-ghost', onClick: () => modal.close() }, 'Cancel'),
        el('button', { type: 'button', class: 'btn btn-primary', onClick: onSave }, existing ? 'Save' : 'Create Task'),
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
      onLockWorkspace: () => { this.storage.lock(); this.render(); },
      onDisconnectSigner: async () => {
        await this.signerManager.disconnect();
        await this.sessionStore.clearSession();
        await this.openAccountWorkspace(null);
        this.toast.show('Signer disconnected. Local data preserved.', { tone: 'info' });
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
        this.toast.show('Local tasks deleted from this browser. You are signed out.', { tone: 'warn' });
      },
    });
  }

  async openSettingsModal() {
    const storageInfo = await inspectBrowserStorage();

    const themeSelect = el(
      'select',
      { class: 'select' },
      el('option', { value: 'dark', selected: this.state.settings.theme === 'dark' }, 'Dark'),
      el('option', { value: 'light', selected: this.state.settings.theme === 'light' }, 'Light')
    );
    themeSelect.addEventListener('change', async () => {
      this.state.settings.theme = themeSelect.value;
      await this.sessionStore.setPreference('theme', themeSelect.value);
      await this.storage.setKv('settings', this.state.settings);
      this.applyTheme();
      this.render();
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

    const relayListEl = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
    const renderRelays = () => {
      clearNode(relayListEl);
      const health = new Map(this.relayPool.getRelayHealth(this.getAllRelays()).map((h) => [h.url, h]));
      for (const r of this.state.settings.relays) {
        const h = health.get(r);
        relayListEl.appendChild(
          el(
            'div',
            { class: 'surface-card', style: { padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, el('span', { class: `status-dot ${h?.status === 'connected' ? 'ok' : h?.status === 'error' ? 'err' : 'idle'}` }), el('code', { style: { fontSize: '0.8rem' } }, r)),
            el('button', {
              type: 'button',
              class: 'btn btn-ghost',
              style: { minHeight: '30px', padding: '2px 10px' },
              onClick: async () => {
                this.state.settings.relays = this.state.settings.relays.filter((x) => x !== r);
                this.relayPool.dropDeselectedRelays(this.getAllRelays());
                await this.storage.setKv('settings', this.state.settings);
                renderRelays();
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
        if (!norm) { this.toast.show('Invalid relay URL.', { tone: 'error' }); return; }
        this.state.settings.relays = sanitizeRelayList([...this.state.settings.relays, norm], 12);
        await this.storage.setKv('settings', this.state.settings);
        addRelayInput.value = '';
        renderRelays();
      },
    }, 'Add');

    const exportBtn = el('button', {
      type: 'button',
      class: 'btn btn-tonal',
      onClick: () => {
        const payload = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), tasks: this.state.tasks }, null, 2);
        const url = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
        el('a', { href: url, download: 'echoes-tasks-export.json' }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
    }, 'Export JSON');

    const importFile = el('input', { type: 'file', accept: '.json' });
    importFile.addEventListener('change', async () => {
      const f = importFile.files?.[0];
      if (!f || f.size > 10 * 1024 * 1024) return;
      try {
        const json = JSON.parse(await f.text());
        let added = 0;
        for (const raw of Array.isArray(json.tasks) ? json.tasks : []) {
          const t = taskFromJson(raw);
          const existing = await this.storage.getRecord(t.id);
          if (!existing || Date.parse(t.updatedAt) > Date.parse(existing.updatedAt)) {
            await this.storage.putRecord(t.id, t);
            added++;
          }
        }
        await this.reloadTasks();
        this.toast.show(`Imported ${added} task(s).`, { tone: 'success' });
      } catch (err) {
        this.toast.show(`Import failed: ${err?.message}`, { tone: 'error' });
      }
    });

    const encPw = el('input', { type: 'password', class: 'input', placeholder: 'Passphrase (min 8 chars)' });
    const encBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost',
      onClick: async () => {
        try {
          if (this.storage.encryptionEnabled) {
            await this.storage.disableEncryption(encPw.value);
            this.toast.show('Local encryption disabled.', { tone: 'info' });
          } else {
            await this.storage.enableEncryption(encPw.value);
            this.toast.show('Local encryption enabled.', { tone: 'success' });
          }
          modal.close();
        } catch (err) {
          this.toast.show(err?.message || 'Encryption error', { tone: 'error' });
        }
      },
    }, this.storage.encryptionEnabled ? 'Disable Encryption' : 'Enable Encryption');

    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      el('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' } },
        el('div', null, el('label', { class: 'field-label' }, 'Theme'), themeSelect),
        el('div', null, el('label', { class: 'field-label' }, 'Language'), langSelect)
      ),
      el('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Nostr Relays'),
        relayListEl,
        el('div', { style: { display: 'flex', gap: '8px' } }, addRelayInput, addRelayBtn),
        el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          ...SUGGESTED_TASKS_RELAYS.filter((r) => !this.state.settings.relays.includes(r)).map((r) =>
            el('button', {
              type: 'button',
              class: 'chip',
              onClick: async () => {
                this.state.settings.relays = sanitizeRelayList([...this.state.settings.relays, r], 12);
                await this.storage.setKv('settings', this.state.settings);
                renderRelays();
              },
            }, `+ ${r.replace('wss://', '')}`)
          )
        )
      ),
      el('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Data Portability & Storage'),
        el('div', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, `Persisted: ${storageInfo.persisted ?? 'unknown'} · ${this.pwa.getInstallInstructions()}`),
        el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
          exportBtn,
          importFile,
          el('button', { type: 'button', class: 'btn btn-ghost', onClick: async () => { const ok = await requestPersistentStorage(); this.toast.show(ok ? 'Persistent storage granted.' : 'Not granted.', { tone: 'info' }); } }, 'Persist Storage')
        ),
        el('div', { style: { display: 'flex', gap: '8px' } }, encPw, encBtn)
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost',
        onClick: () => {
          const txt = this.logger.exportDiagnostics({ taskCount: this.state.tasks.length });
          const url = URL.createObjectURL(new Blob([txt], { type: 'application/json' }));
          el('a', { href: url, download: 'echoes-tasks-diagnostics.json' }).click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        },
      }, 'Export Redacted Diagnostics')
    );

    const modal = showModal({ title: 'Tasks Settings', body, wide: true });
  }

  openCommands() {
    openCommandPalette({
      commands: [
        { label: 'New task', shortcut: 'N', action: () => this.openTaskEditor() },
        { label: 'Show All tasks', shortcut: '1', action: () => this.setSmartList('all') },
        { label: 'Show Today', shortcut: '2', action: () => this.setSmartList('today') },
        { label: 'Show Upcoming', shortcut: '3', action: () => this.setSmartList('upcoming') },
        { label: 'Show Overdue', shortcut: '4', action: () => this.setSmartList('overdue') },
        { label: 'Show Completed', shortcut: '5', action: () => this.setSmartList('completed') },
        { label: 'Sync now', action: () => this.syncNow(true) },
        { label: 'Open Settings', action: () => this.openSettingsModal() },
        { label: 'Open Echoes Calendar', action: () => { window.location.href = this.config.origins.calendar; } },
        { label: 'Open Echoes Notes', action: () => { window.location.href = this.config.origins.notes; } },
      ],
    });
  }

  openShortcutsHelp() {
    showModal({
      title: 'Keyboard Shortcuts',
      body: el('div', null, ...this.shortcuts.list().map((s) =>
        el('div', { style: { display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--border-subtle)' } }, el('span', null, s.description), el('span', { class: 'chip' }, s.combo))
      )),
    });
  }
}

new TasksApp().init();
