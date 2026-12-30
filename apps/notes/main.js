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
  NOTE_COLORS,
  computeCardSurfaceStyle,
  mountAppShell,
  openSignerModal,
  openAccountMenuModal,
  openCommandPalette,
  showModal,
  ToastHost,
  createSessionRestorer,
} from './packages/echoes_design/index.js';
import { PwaManager, ShortcutRegistry } from './packages/echoes_platform/index.js';
import {
  DEFAULT_NOTES_RELAYS,
  BUILT_IN_UPLOAD_PROVIDERS,
  createNote,
  plainNoteExcerpt,
  resolveNoteLinks,
  exportNotesData,
  importNotesData,
  renderSafeMarkdown,
  AttachmentService,
  NotesSyncService,
} from './integrations/echoes/index.js';

const APP_ID = 'notes';
const APP_NAME = 'Echoes Notes';

/** Settings that belong to one account and must not carry over to the next one. */
function defaultAccountSettings() {
  return { relays: [...DEFAULT_NOTES_RELAYS], autoSyncOnSave: true, uploadProvider: BUILT_IN_UPLOAD_PROVIDERS[0] };
}

class NotesApp {
  constructor() {
    this.logger = new DiagnosticsLogger(APP_ID);
    this.i18n = new I18n('./locales');
    this.relayPool = new RelayPool();
    this.signerManager = new SignerManager();
    this.shortcuts = new ShortcutRegistry();
    this.toast = new ToastHost();

    this.config = null;
    this.sessionStore = null;
    this.storage = null;
    this.attachmentService = null;
    this.syncService = null;
    this.syncEngine = null;
    this.sessionRestorer = null;
    this.shell = null;
    this.pwa = null;

    this.autosaveTimer = null;
    this.activeObjectUrls = new Set();
    this.mediaRecorder = null;
    this.recordingChunks = [];
    this.recordingStartMs = 0;

    this.state = {
      tab: 'notes', // notes | diary | archive
      layout: 'grid', // grid | list
      immersive: false,
      searchQuery: '',
      activeNoteId: null,
      editorMode: 'preview', // preview | edit
      dirtyDraft: false,
      pendingConflict: null, // { local, remote }
      notes: [],
      pinnedIds: new Set(),
      archivedIds: new Set(),
      noteOrder: [],
      profile: null,
      settings: {
        ...defaultAccountSettings(),
        theme: 'dark',
        locale: 'system',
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
      hasUnsavedChanges: () => this.state.dirtyDraft,
      onUpdateReady: (apply) => {
        this.toast.show('A new version of Echoes Notes is ready.', {
          tone: 'info',
          actionLabel: 'Update now',
          onAction: () => {
            if (!apply()) this.toast.show('Save your active note before updating.', { tone: 'warn' });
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
    window.addEventListener('beforeunload', (e) => {
      if (this.state.dirtyDraft) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  applyTheme() {
    document.documentElement.dataset.theme = this.state.settings.theme === 'light' ? 'light' : 'dark';
  }

  revokeActiveObjectUrls() {
    for (const url of this.activeObjectUrls) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    this.activeObjectUrls.clear();
  }

  mountShell() {
    this.shell = mountAppShell({
      root: document.getElementById('app'),
      appId: APP_ID,
      appName: APP_NAME,
      iconSrc: './icons/icon-192.png',
      config: this.config,
      navItems: [
        { id: 'notes', icon: '✎', label: 'Notes', active: true, onClick: () => this.setTab('notes') },
        { id: 'diary', icon: '◷', label: 'Diary', onClick: () => this.setTab('diary') },
        { id: 'archive', icon: '▣', label: 'Archive', onClick: () => this.setTab('archive') },
      ],
      onSyncClick: () => this.syncNow(true),
      onSettingsClick: () => this.openSettingsModal(),
      onAccountClick: () => this.openAccountMenu(),
      onCommandPaletteClick: () => this.openCommands(),
      onFabClick: () => this.newNote({ isDiaryEntry: this.state.tab === 'diary' }),
      fabLabel: 'New note',
    });

    this.signerManager.onChange(() => this.updateChromeState());
  }

  registerShortcuts() {
    this.shortcuts.register({ id: 'cmd', key: 'k', ctrlOrMeta: true, allowInInput: true, description: 'Command palette', action: () => this.openCommands() });
    this.shortcuts.register({ id: 'new-note', key: 'n', description: 'New Markdown note', group: 'Notes', action: () => this.newNote() });
    this.shortcuts.register({ id: 'new-check', key: 'c', description: 'New checklist', group: 'Notes', action: () => this.newNote({ isChecklist: true }) });
    this.shortcuts.register({ id: 'new-diary', key: 'd', description: 'New diary entry', group: 'Notes', action: () => this.newNote({ isDiaryEntry: true }) });
    this.shortcuts.register({ id: 'immersive', key: 'f', description: 'Toggle immersive editor', group: 'Editor', action: () => { this.state.immersive = !this.state.immersive; this.renderWorkspace(); } });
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
      this.state.notes = [];
      this.state.activeNoteId = null;
      this.state.dirtyDraft = false;
      this.state.pendingConflict = null;
      this.state.searchQuery = '';
    }
    this.storage.onTabEvent((msg) => {
      if (msg.type === 'record_updated' || msg.type === 'record_deleted') {
        if (!this.state.dirtyDraft) this.reloadNotes().catch(() => {});
      } else if (msg.type === 'locked' || msg.type === 'encryption_changed') {
        this.reloadNotes().catch(() => {});
      } else if (msg.type === 'data_wiped') {
        this.state.dirtyDraft = false;
        window.location.reload();
      }
    });

    const savedSettings = await this.storage.getKv('settings');
    if (savedSettings) this.state.settings = { ...this.state.settings, ...savedSettings };
    this.applyTheme();

    this.state.pinnedIds = new Set((await this.storage.getKv('pinned_notes', [])) || []);
    this.state.archivedIds = new Set((await this.storage.getKv('archived_notes', [])) || []);
    this.state.noteOrder = (await this.storage.getKv('note_order', [])) || [];
    this.state.layout = (await this.storage.getKv('note_layout', 'grid')) || 'grid';

    this.attachmentService = new AttachmentService({
      storage: this.storage,
      signerManager: this.signerManager,
    });
    this.syncService = new NotesSyncService({
      storage: this.storage,
      relayPool: this.relayPool,
      signerManager: this.signerManager,
      attachmentService: this.attachmentService,
      logger: this.logger,
      isNoteBeingEdited: (id) => this.state.activeNoteId === id && this.state.dirtyDraft,
      onConflict: (local, remote) => {
        this.state.pendingConflict = { local, remote };
        this.renderWorkspace();
      },
    });
    this.syncEngine = new SyncEngine({
      storage: this.storage,
      signerManager: this.signerManager,
      logger: this.logger,
      onStatusChange: () => this.updateChromeState(),
      onPullProgress: () => this.showPulledNotes(),
      pullRemote: async (relays, opts) => {
        const res = await this.syncService.pullRemote(relays, opts);
        if (res.mergedCount > 0 && !this.state.dirtyDraft) await this.reloadNotes();
        return res;
      },
      processQueueItem: async (item, relays) => {
        if (item.type === 'delete') {
          return this.syncService.deleteRemoteNote(item.payload, relays);
        }
        if (item.type === 'revoke') {
          const current = await this.storage.getRecord(item.recordId);
          if (current?.sharedWith?.includes(item.payload.recipientHex)) return { done: true }; // Shared again since
          return this.syncService.revokeShare(item.recordId, item.payload.recipientHex, relays);
        }
        const rec = await this.storage.getRecord(item.recordId);
        if (!rec) return { done: true };
        const res = await this.syncService.publishNote(rec, relays, {
          uploadProvider: this.state.settings.uploadProvider,
          explicitSync: item.payload?.explicitSync === true,
        });
        if (res.done && !this.state.dirtyDraft) await this.reloadNotes();
        return res;
      },
    });

    const cachedProfile = await this.storage.getKv('profile');
    this.state.profile = cachedProfile?.publicKeyHex === pubkeyHex ? cachedProfile : null;
    await this.reloadNotes();
    this.updateChromeState();
  }

  async discoverUserRelaysAndSync(pubkeyHex, userInitiated = false) {
    const { storage } = this;
    try {
      const nip65 = await fetchNip65Relays(this.relayPool, pubkeyHex, this.state.settings.relays);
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
      const profile = await fetchProfile(this.relayPool, pubkeyHex, this.state.settings.relays);
      if (profile && this.storage === storage) {
        this.state.profile = profile;
        await this.storage.setKv('profile', profile);
        this.updateChromeState();
      }
    } catch { /* ignore */ }
  }

  async reloadNotes() {
    if (this.storage.isLocked()) {
      this.state.notes = [];
      this.render();
      return;
    }
    await this.loadNotesFromStorage();
    this.render();
  }

  /** Shows notes merged so far, but never re-renders an open note under the user. */
  async showPulledNotes() {
    if (this.storage.isLocked() || this.state.dirtyDraft || this.state.activeNoteId) return;
    await this.loadNotesFromStorage();
    if (!this.state.activeNoteId) this.renderWorkspace();
  }

  async loadNotesFromStorage() {
    const all = await this.storage.getAllRecords();
    const orderIdx = new Map(this.state.noteOrder.map((id, i) => [id, i]));
    this.state.notes = all.sort((a, b) => {
      const pinA = this.state.pinnedIds.has(a.id) ? 0 : 1;
      const pinB = this.state.pinnedIds.has(b.id) ? 0 : 1;
      if (pinA !== pinB) return pinA - pinB;
      const oa = orderIdx.has(a.id) ? orderIdx.get(a.id) : Number.MAX_SAFE_INTEGER;
      const ob = orderIdx.has(b.id) ? orderIdx.get(b.id) : Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }

  updateChromeState() {
    if (!this.shell) return;
    const s = this.signerManager.getState();
    const sync = this.syncEngine?.getState() || { running: false, pendingCount: 0, lastError: null };
    this.shell.updateAccount({ pubkeyHex: s.pubkeyHex, profile: this.state.profile, signerType: s.signerType });
    this.shell.updateSyncStatus({ ...sync, isConnected: s.isConnected, relayCount: this.state.settings.relays.length });
  }

  async syncNow(userInitiated = false) {
    if (this.storage.isLocked()) return;
    const relays = sanitizeRelayList(this.state.settings.relays, 12);
    if (!this.signerManager.getState().isConnected) {
      if (userInitiated) this.openSignIn();
      return;
    }
    if (relays.length === 0) {
      if (userInitiated) this.toast.show('Configure at least one relay in Settings.', { tone: 'warn' });
      return;
    }
    const res = await this.syncEngine.runSync({ force: userInitiated, relays });
    if (userInitiated) {
      this.toast.show(
        res.ok ? `Synced (${res.pulled} updated, ${res.pushed} published).` : (res.error || 'Sync incomplete.'),
        { tone: res.ok ? 'success' : 'warn' }
      );
    }
  }

  setTab(tab) {
    this.state.tab = tab;
    this.shell.setActiveNav(tab);
    this.render();
  }

  async newNote({ isChecklist = false, isDiaryEntry = false } = {}) {
    const note = createNote({
      title: isDiaryEntry ? this.i18n.formatDate(new Date(), { weekday: 'long', month: 'long', day: 'numeric' }) : '',
      body: '',
      items: isChecklist ? [{ text: '', done: false }] : [],
      isChecklist,
      isDiaryEntry,
    });
    await this.storage.putRecord(note.id, note);
    this.state.activeNoteId = note.id;
    this.state.editorMode = 'edit';
    this.state.dirtyDraft = false;
    if (isDiaryEntry) this.state.tab = 'diary';
    else if (this.state.tab === 'archive') this.state.tab = 'notes';
    await this.reloadNotes();
  }

  async persistNote(updated, { explicitSync = false, reRender = true } = {}) {
    await this.storage.putRecord(updated.id, updated);
    // Update in-memory list immediately without clobbering active textarea focus/cursor
    const idx = this.state.notes.findIndex((n) => n.id === updated.id);
    if (idx >= 0) this.state.notes[idx] = updated;
    else this.state.notes.unshift(updated);

    const shouldSync =
      explicitSync ||
      (this.state.settings.autoSyncOnSave &&
        (Boolean(updated.nostrEventId) || (updated.sharedWith || []).length > 0 || Boolean(updated.ownerPubkey)));

    if (shouldSync) {
      await this.syncEngine.enqueue({
        id: updated.id,
        type: 'upsert',
        recordId: updated.id,
        updatedAtMs: Date.parse(updated.updatedAt),
        payload: { explicitSync },
      });
      this.syncNow(false).catch(() => {});
    }

    if (reRender) this.renderWorkspace();
  }

  async togglePin(noteId) {
    if (this.state.pinnedIds.has(noteId)) this.state.pinnedIds.delete(noteId);
    else this.state.pinnedIds.add(noteId);
    await this.storage.setKv('pinned_notes', [...this.state.pinnedIds]);
    await this.reloadNotes();
  }

  async toggleArchive(noteId) {
    if (this.state.archivedIds.has(noteId)) this.state.archivedIds.delete(noteId);
    else this.state.archivedIds.add(noteId);
    await this.storage.setKv('archived_notes', [...this.state.archivedIds]);
    await this.reloadNotes();
  }

  async deleteNote(note) {
    await this.storage.deleteRecord(note.id);
    this.state.pinnedIds.delete(note.id);
    this.state.archivedIds.delete(note.id);
    if (this.state.activeNoteId === note.id) {
      this.state.activeNoteId = null;
      this.state.dirtyDraft = false;
    }
    if (note.nostrEventId || note.ownerPubkey || (note.sharedWith || []).length > 0) {
      await this.syncEngine.enqueue({
        id: `del_${note.id}`,
        type: 'delete',
        recordId: note.id,
        updatedAtMs: Date.now(),
        // The queue is not covered by local encryption, so it must not hold note content
        payload: {
          id: note.id,
          nostrEventId: note.nostrEventId,
          ownerPubkey: note.ownerPubkey,
          sharedWith: note.sharedWith,
        },
      });
      this.syncNow(false).catch(() => {});
    }
    await this.reloadNotes();
    this.toast.show('Note deleted.', { tone: 'info' });
  }

  async reorderNotes(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const ids = this.state.notes.map((n) => n.id);
    const from = ids.indexOf(sourceId);
    const to = ids.indexOf(targetId);
    if (from === -1 || to === -1) return;
    ids.splice(from, 1);
    ids.splice(to, 0, sourceId);
    this.state.noteOrder = ids;
    await this.storage.setKv('note_order', ids);
    await this.reloadNotes();
  }

  getVisibleNotes() {
    const q = this.state.searchQuery.trim().toLowerCase();
    return this.state.notes.filter((n) => {
      const archived = this.state.archivedIds.has(n.id);
      if (q) {
        // Upstream Echoes search includes archived notes too
        const hit =
          (n.title || '').toLowerCase().includes(q) ||
          (n.body || '').toLowerCase().includes(q) ||
          (n.items || []).some((it) => it.text.toLowerCase().includes(q));
        return hit;
      }
      if (this.state.tab === 'archive') return archived;
      if (archived) return false;
      if (this.state.tab === 'diary') return Boolean(n.isDiaryEntry);
      return !n.isDiaryEntry;
    });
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
    const pw = el('input', { type: 'password', class: 'input', placeholder: 'Notes passphrase' });
    const err = el('div', { style: { color: 'var(--semantic-error)', fontSize: '0.86rem' } });
    const unlock = async () => {
      if (!(await this.storage.unlock(pw.value))) {
        err.textContent = 'Incorrect passphrase.';
        return;
      }
      await this.reloadNotes();
    };
    pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
    this.shell.main.appendChild(
      el(
        'div',
        { class: 'surface-card glass-pane', style: { maxWidth: '420px', margin: '48px auto', padding: '24px', display: 'flex', flexDirection: 'column', gap: '12px' } },
        el('h1', { class: 'echoes-heading', style: { fontSize: '1.3rem' } }, 'Echoes Notes Locked'),
        el('p', { style: { margin: 0, color: 'var(--text-secondary)', fontSize: '0.9rem' } }, 'Enter your local passphrase to decrypt your notes stored on this device.'),
        pw,
        err,
        el('button', { type: 'button', class: 'btn btn-primary', onClick: unlock }, 'Unlock Notes')
      )
    );
  }

  renderSidebar() {
    const captureBtns = el(
      'div',
      { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' } },
      el('button', { type: 'button', class: 'btn btn-primary', style: { gridColumn: '1 / -1' }, onClick: () => { this.shell.closeSidebar(); this.newNote(); } }, '+ New Note'),
      el('button', { type: 'button', class: 'btn btn-tonal', style: { minHeight: '34px', fontSize: '0.82rem' }, onClick: () => { this.shell.closeSidebar(); this.newNote({ isChecklist: true }); } }, '☑ Checklist'),
      el('button', { type: 'button', class: 'btn btn-tonal', style: { minHeight: '34px', fontSize: '0.82rem' }, onClick: () => { this.shell.closeSidebar(); this.newNote({ isDiaryEntry: true }); } }, '◷ Diary')
    );

    const search = el('input', {
      type: 'search',
      class: 'input',
      placeholder: 'Search notes, checklists…',
      value: this.state.searchQuery,
      'aria-label': 'Search notes',
    });
    search.addEventListener('input', () => {
      this.state.searchQuery = search.value;
      this.renderWorkspace();
    });

    const notesCount = this.state.notes.filter((n) => !n.isDiaryEntry && !this.state.archivedIds.has(n.id)).length;
    const diaryCount = this.state.notes.filter((n) => n.isDiaryEntry && !this.state.archivedIds.has(n.id)).length;
    const archCount = this.state.notes.filter((n) => this.state.archivedIds.has(n.id)).length;

    const nav = el(
      'nav',
      { style: { display: 'flex', flexDirection: 'column', gap: '4px' }, 'aria-label': 'Note collections' },
      ...[
        { id: 'notes', label: 'Notes', count: notesCount },
        { id: 'diary', label: 'Diary Timeline', count: diaryCount },
        { id: 'archive', label: 'Archive', count: archCount },
      ].map((t) =>
        el(
          'button',
          {
            type: 'button',
            class: `chip ${this.state.tab === t.id ? 'active' : ''}`,
            style: { justifyContent: 'space-between', minHeight: '40px', padding: '6px 12px', borderRadius: 'var(--radius-sm)' },
            onClick: () => { this.shell.closeSidebar(); this.setTab(t.id); },
          },
          el('span', null, t.label),
          el('span', null, String(t.count))
        )
      )
    );

    const layoutToggle = el(
      'button',
      {
        type: 'button',
        class: 'btn btn-ghost',
        onClick: async () => {
          this.state.layout = this.state.layout === 'grid' ? 'list' : 'grid';
          await this.storage.setKv('note_layout', this.state.layout);
          this.renderWorkspace();
        },
      },
      `Layout: ${this.state.layout === 'grid' ? 'Masonry Grid' : 'List'}`
    );

    this.shell.sidebar.append(captureBtns, search, nav, layoutToggle);
  }

  renderWorkspace() {
    this.revokeActiveObjectUrls();
    clearNode(this.shell.main);

    const activeNote = this.state.notes.find((n) => n.id === this.state.activeNoteId) || null;
    const cls = ['notes-workspace'];
    if (activeNote) cls.push('has-active-note');
    if (this.state.immersive && activeNote) cls.push('immersive');
    if (!activeNote) cls.push('grid-focus');

    const visible = this.getVisibleNotes();
    const listPane = el(
      'section',
      { class: 'notes-pane', 'aria-label': 'Notes list' },
      el(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
        el('h1', { class: 'echoes-heading', style: { fontSize: '1.3rem' } }, this.state.tab === 'diary' ? 'Diary' : this.state.tab === 'archive' ? 'Archive' : 'Notes'),
        el('span', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, `${visible.length} item(s)`)
      ),
      visible.length === 0
        ? el('div', { class: 'surface-card', style: { padding: '24px', color: 'var(--text-muted)', textAlign: 'center' } }, 'No notes yet. Click "+ New Note" or press N.')
        : this.state.tab === 'diary'
        ? this.buildDiaryTimeline(visible)
        : el(
            'div',
            { class: this.state.layout === 'grid' ? 'notes-masonry' : 'notes-list' },
            ...visible.map((n) => this.buildNoteCard(n))
          )
    );

    const editorPane = activeNote ? this.buildEditorPane(activeNote) : null;
    const ws = el('div', { class: cls.join(' ') }, this.state.immersive && activeNote ? null : listPane, editorPane);
    this.shell.main.appendChild(ws);
  }

  buildNoteCard(note) {
    const isDark = this.state.settings.theme !== 'light';
    const rawHex = note.color && NOTE_COLORS[note.color] ? NOTE_COLORS[note.color].hex : null;
    const style = rawHex ? computeCardSurfaceStyle(rawHex, isDark) : null;
    const isPinned = this.state.pinnedIds.has(note.id);
    const isActive = this.state.activeNoteId === note.id;

    const card = el(
      'article',
      {
        class: `note-card surface-card ${isActive ? 'active' : ''}`,
        draggable: this.state.searchQuery ? 'false' : 'true',
        style: style ? { background: style.background, color: style.color, borderColor: style.borderColor } : null,
        onClick: () => {
          this.state.activeNoteId = note.id;
          this.state.editorMode = note.isChecklist ? 'edit' : 'preview';
          this.state.pendingConflict = null;
          this.renderWorkspace();
        },
      },
      note.title ? el('div', { class: 'note-card-title' }, note.title) : null,
      el('div', { class: 'note-card-excerpt', style: { color: style?.mutedColor || 'var(--text-secondary)' } }, plainNoteExcerpt(note) || '(Empty note)'),
      el(
        'div',
        { class: 'note-card-footer', style: { color: style?.mutedColor || 'var(--text-muted)' } },
        el(
          'span',
          null,
          `${isPinned ? '📌 ' : ''}${note.ownerPubkey ? '⇄ Shared · ' : (note.sharedWith?.length ? `⇄ ${note.sharedWith.length} · ` : '')}${note.synced ? '◉ Echoed' : '◌ Local'}`
        ),
        el('span', null, this.i18n.formatDate(note.updatedAt, { month: 'short', day: 'numeric' }))
      )
    );

    card.addEventListener('dragstart', (e) => e.dataTransfer?.setData('text/plain', note.id));
    card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('drop-target'); });
    card.addEventListener('dragleave', () => card.classList.remove('drop-target'));
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      card.classList.remove('drop-target');
      const srcId = e.dataTransfer?.getData('text/plain');
      if (srcId) this.reorderNotes(srcId, note.id);
    });
    return card;
  }

  buildDiaryTimeline(notes) {
    const sorted = [...notes].sort(
      (a, b) => Date.parse(b.entryDate || b.updatedAt) - Date.parse(a.entryDate || a.updatedAt)
    );
    const months = new Map();
    for (const n of sorted) {
      const d = new Date(n.entryDate || n.updatedAt);
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      if (!months.has(key)) months.set(key, { label: this.i18n.formatDate(d, { month: 'long', year: 'numeric' }), items: [] });
      months.get(key).items.push(n);
    }

    return el(
      'div',
      null,
      ...[...months.values()].map((m) =>
        el(
          'section',
          null,
          el('div', { class: 'diary-month-header glass-pane' }, m.label),
          ...m.items.map((n) => {
            const d = new Date(n.entryDate || n.updatedAt);
            return el(
              'div',
              { class: 'diary-entry-row' },
              el(
                'div',
                { class: 'diary-day-col' },
                el('div', { class: 'diary-day-num' }, String(d.getDate())),
                el('div', { class: 'diary-day-dow' }, this.i18n.formatDate(d, { weekday: 'short' }))
              ),
              this.buildNoteCard(n)
            );
          })
        )
      )
    );
  }

  buildEditorPane(note) {
    const isDark = this.state.settings.theme !== 'light';
    const rawHex = note.color && NOTE_COLORS[note.color] ? NOTE_COLORS[note.color].hex : null;
    const style = rawHex ? computeCardSurfaceStyle(rawHex, isDark) : null;

    let draft = structuredClone(note);

    const scheduleAutosave = () => {
      this.state.dirtyDraft = true;
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = setTimeout(async () => {
        draft.updatedAt = new Date().toISOString();
        draft.synced = false;
        this.state.dirtyDraft = false;
        await this.persistNote(draft, { reRender: false });
        syncStatusLabel.textContent = draft.synced ? '◉ Echoed' : '◌ Saved locally';
      }, 450);
    };

    const syncStatusLabel = el(
      'span',
      { class: 'chip', style: { fontSize: '0.78rem' } },
      note.synced ? '◉ Echoed to Nostr' : '◌ Local only (opt-in sync)'
    );

    const conflictBanner =
      this.state.pendingConflict && this.state.pendingConflict.local.id === note.id
        ? el(
            'div',
            { class: 'conflict-banner' },
            el('span', null, 'A newer remote revision arrived while you were editing.'),
            el(
              'div',
              { style: { display: 'flex', gap: '6px' } },
              el('button', {
                type: 'button',
                class: 'btn btn-tonal',
                style: { minHeight: '32px' },
                onClick: async () => {
                  const rem = this.state.pendingConflict.remote;
                  this.state.pendingConflict = null;
                  this.state.dirtyDraft = false;
                  await this.storage.putRecord(rem.id, rem);
                  await this.reloadNotes();
                },
              }, 'Load Remote'),
              el('button', {
                type: 'button',
                class: 'btn btn-ghost',
                style: { minHeight: '32px' },
                onClick: () => {
                  this.state.pendingConflict = null;
                  this.renderWorkspace();
                },
              }, 'Keep Local Draft')
            )
          )
        : null;

    const titleInput = el('input', {
      type: 'text',
      class: 'editor-title-input',
      value: draft.title,
      placeholder: 'Note title',
      'aria-label': 'Note title',
    });
    titleInput.addEventListener('input', () => {
      draft.title = titleInput.value;
      scheduleAutosave();
    });

    // Body editor OR Preview OR Checklist
    let bodyArea;
    let textareaRef = null;

    if (draft.isChecklist) {
      const checklistWrap = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
      const renderItems = () => {
        clearNode(checklistWrap);
        draft.items.forEach((it, idx) => {
          const check = el('input', {
            type: 'checkbox',
            checked: it.done,
            onChange: () => { it.done = check.checked; scheduleAutosave(); },
          });
          const inp = el('input', {
            type: 'text',
            class: 'input',
            value: it.text,
            placeholder: 'Checklist item…',
          });
          inp.addEventListener('input', () => { it.text = inp.value; scheduleAutosave(); });
          checklistWrap.appendChild(
            el(
              'div',
              { class: 'checklist-row' },
              check,
              inp,
              el('button', {
                type: 'button',
                class: 'icon-btn',
                'aria-label': 'Remove checklist item',
                onClick: () => { draft.items.splice(idx, 1); scheduleAutosave(); renderItems(); },
              }, '✕')
            )
          );
        });
        checklistWrap.appendChild(
          el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            style: { alignSelf: 'flex-start' },
            onClick: () => { draft.items.push({ text: '', done: false }); scheduleAutosave(); renderItems(); },
          }, '+ Add item')
        );
      };
      renderItems();
      bodyArea = checklistWrap;
    } else if (this.state.editorMode === 'preview') {
      const previewEl = el('div', {
        class: 'md-preview',
        onClick: () => {
          this.state.editorMode = 'edit';
          this.renderWorkspace();
        },
      });
      previewEl.appendChild(
        renderSafeMarkdown(draft.body || '*Tap anywhere to start writing…*', {
          onWikilinkClick: ({ label, id }) => {
            const target =
              (id && this.state.notes.find((n) => n.id === id)) ||
              this.state.notes.find((n) => (n.title || '').trim().toLowerCase() === label.toLowerCase());
            if (target) {
              this.state.activeNoteId = target.id;
              this.renderWorkspace();
            } else {
              this.toast.show(`Linked note "${label}" not found locally.`, { tone: 'info' });
            }
          },
          onRenderAttachment: ({ alt, attachmentId, size }) => {
            const att = (draft.attachments || []).find((a) => a.id === attachmentId);
            if (!att) return el('span', { class: 'chip' }, `[Attachment ${attachmentId.slice(0, 8)}]`);
            const holder = el('div', { style: { margin: '8px 0' } });
            const load = () => {
              clearNode(holder);
              holder.appendChild(el('span', { class: 'chip' }, `Decrypting ${att.type}…`));
              return this.attachmentService.loadDecryptedBytes(att).then((bytes) => {
                clearNode(holder);
                const blob = new Blob([bytes], { type: att.mimeType });
                const objUrl = URL.createObjectURL(blob);
                this.activeObjectUrls.add(objUrl);
                if (att.type === 'image') {
                  const pct = size === 'small' ? '35%' : size === 'full' ? '100%' : '65%';
                  holder.appendChild(el('img', { src: objUrl, alt: alt || 'Encrypted attachment', class: 'inline-attachment-img', style: { width: pct } }));
                } else {
                  holder.appendChild(el('audio', { src: objUrl, controls: true, style: { width: '100%' } }));
                }
              });
            };
            const showError = (err) => {
              clearNode(holder);
              holder.appendChild(el('span', { class: 'chip', style: { color: 'var(--semantic-error)' } }, `Attachment error: ${err?.message}`));
            };
            this.attachmentService
              .hostNeedingConsent(att, this.state.settings.uploadProvider)
              .then((host) => {
                if (!host) return load();
                holder.appendChild(
                  el('button', {
                    type: 'button',
                    class: 'btn btn-tonal',
                    onClick: (e) => {
                      e.stopPropagation();
                      load().catch(showError);
                    },
                  }, `Load ${att.type} from ${host}`)
                );
                return null;
              })
              .catch(showError);
            return holder;
          },
        })
      );
      bodyArea = previewEl;
    } else {
      textareaRef = el('textarea', {
        class: 'editor-body-textarea',
        placeholder: 'Write in Markdown… supports **bold**, ++underline++, [[Wikilinks]]',
        'aria-label': 'Note body Markdown',
      }, draft.body);
      textareaRef.addEventListener('input', () => {
        draft.body = textareaRef.value;
        scheduleAutosave();
      });

      const wrapSelection = (before, after = before) => {
        if (!textareaRef) return;
        const start = textareaRef.selectionStart;
        const end = textareaRef.selectionEnd;
        const sel = textareaRef.value.slice(start, end) || 'text';
        textareaRef.setRangeText(`${before}${sel}${after}`, start, end, 'select');
        draft.body = textareaRef.value;
        scheduleAutosave();
        textareaRef.focus();
      };

      const photoInput = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', style: { display: 'none' } });
      photoInput.addEventListener('change', async () => {
        const file = photoInput.files?.[0];
        if (!file) return;
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const att = await this.attachmentService.createLocalAttachment(bytes, { type: 'image', mimeType: file.type || 'image/png' });
          draft.attachments = [...(draft.attachments || []), att];
          draft.body = `${draft.body}\n\n![](attachment://${att.id} "medium")\n`;
          textareaRef.value = draft.body;
          await this.persistNote(draft, { reRender: false });
          this.toast.show('Encrypted photo attached locally.', { tone: 'success' });
        } catch (err) {
          this.toast.show(err?.message || 'Could not attach image', { tone: 'error' });
        }
      });

      const voiceBtn = el('button', {
        type: 'button',
        title: 'Record voice note',
        onClick: () => this.toggleVoiceRecording(draft, (att) => {
          draft.attachments = [...(draft.attachments || []), att];
          draft.body = `${draft.body}\n\n![voice](attachment://${att.id})\n`;
          if (textareaRef) textareaRef.value = draft.body;
          this.persistNote(draft, { reRender: false });
        }, voiceBtn),
      }, '🎤');

      const fmtBar = el(
        'div',
        { class: 'format-bar' },
        el('button', { type: 'button', title: 'Bold', onClick: () => wrapSelection('**') }, 'B'),
        el('button', { type: 'button', title: 'Italic', onClick: () => wrapSelection('*') }, 'I'),
        el('button', { type: 'button', title: 'Strikethrough', onClick: () => wrapSelection('~~') }, 'S'),
        el('button', { type: 'button', title: 'Underline (++text++)', onClick: () => wrapSelection('++') }, 'U'),
        el('button', { type: 'button', title: 'Heading', onClick: () => wrapSelection('# ', '') }, 'H'),
        el('button', { type: 'button', title: 'Wikilink', onClick: () => wrapSelection('[[', ']]') }, '[[]]'),
        el('button', { type: 'button', title: 'Attach encrypted photo', onClick: () => photoInput.click() }, '🖼'),
        voiceBtn,
        photoInput
      );

      bodyArea = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, fmtBar, textareaRef);
    }

    // Stationery color swatches (7 active Echoes colors)
    const swatchRow = el('div', { class: 'swatch-row' });
    swatchRow.appendChild(
      el('button', {
        type: 'button',
        class: `swatch-btn ${draft.color == null ? 'selected' : ''}`,
        style: { background: 'var(--surface-elevated)' },
        'aria-label': 'Default paper',
        onClick: async () => { draft.color = null; draft.updatedAt = new Date().toISOString(); await this.persistNote(draft); },
      }, '∅')
    );
    for (const c of Object.values(NOTE_COLORS).filter((x) => x.active)) {
      swatchRow.appendChild(
        el('button', {
          type: 'button',
          class: `swatch-btn ${draft.color === c.name ? 'selected' : ''}`,
          style: { background: c.hex },
          'aria-label': c.label,
          onClick: async () => { draft.color = c.name; draft.updatedAt = new Date().toISOString(); await this.persistNote(draft); },
        })
      );
    }

    // Backlinks & Outgoing Wikilinks (Echoes constellation inspector)
    const { outgoing, backlinks } = resolveNoteLinks(note, this.state.notes);
    const linksBox =
      outgoing.length || backlinks.length
        ? el(
            'section',
            { class: 'surface-card', style: { padding: '12px', display: 'flex', flexDirection: 'column', gap: '6px', background: 'rgba(0,0,0,0.14)' } },
            el('strong', { style: { fontSize: '0.82rem' } }, 'Echoes Connections'),
            outgoing.length
              ? el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } }, el('span', { style: { fontSize: '0.78rem' } }, 'Links to:'), ...outgoing.map((t) => el('button', { type: 'button', class: 'chip', onClick: () => { this.state.activeNoteId = t.id; this.renderWorkspace(); } }, t.title || '(Untitled)')))
              : null,
            backlinks.length
              ? el('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } }, el('span', { style: { fontSize: '0.78rem' } }, 'Referenced by:'), ...backlinks.map((t) => el('button', { type: 'button', class: 'chip', onClick: () => { this.state.activeNoteId = t.id; this.renderWorkspace(); } }, t.title || '(Untitled)')))
              : null
          )
        : null;

    const toolbar = el(
      'div',
      { class: 'editor-toolbar' },
      el(
        'div',
        { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
        el('button', { type: 'button', class: 'btn btn-ghost', style: { minHeight: '34px' }, onClick: () => { this.state.activeNoteId = null; this.state.immersive = false; this.renderWorkspace(); } }, '← Back'),
        !draft.isChecklist
          ? el('button', {
              type: 'button',
              class: 'btn btn-tonal',
              style: { minHeight: '34px' },
              onClick: () => {
                this.state.editorMode = this.state.editorMode === 'edit' ? 'preview' : 'edit';
                this.renderWorkspace();
              },
            }, this.state.editorMode === 'edit' ? 'Preview' : 'Edit')
          : null,
        el('button', { type: 'button', class: 'btn btn-ghost', style: { minHeight: '34px' }, onClick: () => { this.state.immersive = !this.state.immersive; this.renderWorkspace(); } }, this.state.immersive ? 'Exit Focus' : 'Focus'),
        syncStatusLabel
      ),
      el(
        'div',
        { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
        el('button', {
          type: 'button',
          class: 'btn btn-primary',
          style: { minHeight: '34px' },
          onClick: async () => {
            if (!this.signerManager.getState().isConnected) { this.openSignIn(); return; }
            draft.updatedAt = new Date().toISOString();
            await this.persistNote(draft, { explicitSync: true });
            await this.syncNow(true);
          },
        }, '☁ Sync Note'),
        el('button', { type: 'button', class: 'btn btn-ghost', style: { minHeight: '34px' }, onClick: () => this.openShareModal(draft) }, '⇄ Share'),
        el('button', { type: 'button', class: 'btn btn-ghost', style: { minHeight: '34px' }, onClick: () => this.togglePin(note.id) }, this.state.pinnedIds.has(note.id) ? 'Unpin' : 'Pin'),
        el('button', { type: 'button', class: 'btn btn-ghost', style: { minHeight: '34px' }, onClick: () => this.toggleArchive(note.id) }, this.state.archivedIds.has(note.id) ? 'Unarchive' : 'Archive'),
        el('button', { type: 'button', class: 'btn btn-danger', style: { minHeight: '34px' }, onClick: () => this.deleteNote(note) }, 'Delete')
      )
    );

    return el(
      'article',
      {
        class: 'editor-pane surface-card',
        style: style ? { background: style.background, color: style.color, borderColor: style.borderColor } : null,
      },
      toolbar,
      conflictBanner,
      titleInput,
      bodyArea,
      swatchRow,
      linksBox
    );
  }

  async toggleVoiceRecording(draft, onRecorded, btnEl) {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.stop();
      btnEl.textContent = '🎤';
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      this.toast.show('Voice recording is not supported in this browser.', { tone: 'warn' });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferred = MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : 'audio/webm';
      this.mediaRecorder = new MediaRecorder(stream, { mimeType: preferred });
      this.recordingChunks = [];
      this.recordingStartMs = Date.now();
      this.mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) this.recordingChunks.push(e.data); };
      this.mediaRecorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(this.recordingChunks, { type: preferred });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const dur = Math.max(1, Math.round((Date.now() - this.recordingStartMs) / 1000));
        const att = await this.attachmentService.createLocalAttachment(bytes, { type: 'audio', mimeType: preferred, durationSeconds: dur });
        onRecorded(att);
        this.toast.show(`Voice note recorded (${dur}s).`, { tone: 'success' });
      };
      this.mediaRecorder.start();
      btnEl.textContent = '⏹';
      this.toast.show('Recording voice note… click ⏹ to stop.', { tone: 'info' });
    } catch {
      this.toast.show('Microphone permission denied or unavailable.', { tone: 'warn' });
    }
  }

  openShareModal(note) {
    const recipientInput = el('input', { type: 'text', class: 'input', placeholder: 'Recipient npub1…, 64-hex, or user@domain.com' });
    const listEl = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });

    const renderList = () => {
      clearNode(listEl);
      if (note.ownerPubkey) {
        listEl.appendChild(
          el('div', { class: 'surface-card', style: { padding: '10px' } }, `Shared with you by ${truncatePubkey(npubEncode(note.ownerPubkey))}. Edits you save are proposed back to the owner.`)
        );
        return;
      }
      if (!note.sharedWith?.length) {
        listEl.appendChild(el('div', { style: { color: 'var(--text-muted)', fontSize: '0.88rem' } }, 'Not shared with anyone yet.'));
        return;
      }
      for (const pk of note.sharedWith) {
        listEl.appendChild(
          el(
            'div',
            { class: 'surface-card', style: { padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            el('code', { style: { fontSize: '0.8rem' } }, truncatePubkey(npubEncode(pk), 12, 6)),
            el('button', {
              type: 'button',
              class: 'btn btn-danger',
              style: { minHeight: '30px', padding: '2px 10px' },
              onClick: async () => {
                note.sharedWith = note.sharedWith.filter((x) => x !== pk);
                note.updatedAt = new Date().toISOString();
                await this.storage.putRecord(note.id, note);
                // Queued, so that a revocation no relay accepted yet is retried
                const queued = await this.syncEngine.enqueue({
                  id: `revoke_${note.id}_${pk}`,
                  type: 'revoke',
                  recordId: note.id,
                  updatedAtMs: Date.parse(note.updatedAt),
                  payload: { recipientHex: pk },
                });
                await this.persistNote(note, { explicitSync: true });
                renderList();
                await this.syncNow(false);
                const pending = await this.storage.getQueueItem(queued.id);
                this.toast.show(
                  pending ? 'Revocation saved. It will be sent as soon as a relay accepts it.' : 'Share revoked.',
                  { tone: pending ? 'warn' : 'info' }
                );
              },
            }, 'Revoke')
          )
        );
      }
    };
    renderList();

    const addBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary',
      onClick: async () => {
        if (!this.signerManager.getState().isConnected) { this.openSignIn(); return; }
        const raw = recipientInput.value.trim();
        let pub = null;
        if (raw.startsWith('npub1')) { try { pub = npubDecode(raw); } catch { /* ignore */ } }
        else if (isHex64(raw.toLowerCase())) pub = raw.toLowerCase();
        else if (raw.includes('@')) { const r = await resolveNip05(raw); if (r) pub = r.pubkeyHex; }
        if (!pub) { this.toast.show('Could not resolve recipient.', { tone: 'warn' }); return; }
        if (!note.sharedWith.includes(pub)) {
          note.sharedWith = [...note.sharedWith, pub];
          note.updatedAt = new Date().toISOString();
          await this.persistNote(note, { explicitSync: true });
          await this.syncNow(true);
          renderList();
        }
        recipientInput.value = '';
      },
    }, 'Share E2EE');

    showModal({
      title: 'Share Note (NIP-44 E2EE)',
      body: el(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        !note.ownerPubkey ? el('div', { style: { display: 'flex', gap: '8px' } }, recipientInput, addBtn) : null,
        listEl
      ),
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
        this.toast.show('Signer disconnected. Local notes preserved.', { tone: 'info' });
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
        this.toast.show('Local notes deleted from this browser. You are signed out.', { tone: 'warn' });
      },
    });
  }

  async openSettingsModal() {
    const storageInfo = await inspectBrowserStorage();

    const themeSelect = el('select', { class: 'select' },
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

    const langSelect = el('select', { class: 'select' },
      el('option', { value: 'system', selected: this.state.settings.locale === 'system' }, 'System default'),
      ...SUPPORTED_LOCALES.map((l) => el('option', { value: l.code, selected: this.state.settings.locale === l.code }, `${l.label} (${l.code})`))
    );
    langSelect.addEventListener('change', async () => {
      this.state.settings.locale = langSelect.value;
      await this.sessionStore.setPreference('locale', langSelect.value);
      await this.i18n.setLocale(langSelect.value);
      this.render();
    });

    const uploadSelect = el('select', { class: 'select' },
      ...BUILT_IN_UPLOAD_PROVIDERS.map((p) => el('option', { value: p.id, selected: this.state.settings.uploadProvider?.id === p.id }, p.label))
    );
    uploadSelect.addEventListener('change', async () => {
      const chosen = BUILT_IN_UPLOAD_PROVIDERS.find((p) => p.id === uploadSelect.value);
      if (chosen) {
        this.state.settings.uploadProvider = chosen;
        await this.storage.setKv('settings', this.state.settings);
      }
    });

    const autoSyncCheck = el('input', { type: 'checkbox', checked: this.state.settings.autoSyncOnSave !== false });
    autoSyncCheck.addEventListener('change', async () => {
      this.state.settings.autoSyncOnSave = autoSyncCheck.checked;
      await this.storage.setKv('settings', this.state.settings);
    });

    const relayInput = el('input', { type: 'url', class: 'input', placeholder: 'wss://relay.example.com' });
    const relayList = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
    const renderRelays = () => {
      clearNode(relayList);
      for (const r of this.state.settings.relays) {
        relayList.appendChild(
          el('div', { class: 'surface-card', style: { padding: '6px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            el('code', { style: { fontSize: '0.8rem' } }, r),
            el('button', {
              type: 'button',
              class: 'btn btn-ghost',
              style: { minHeight: '28px', padding: '2px 10px' },
              onClick: async () => {
                this.state.settings.relays = this.state.settings.relays.filter((x) => x !== r);
                this.relayPool.dropDeselectedRelays(this.state.settings.relays);
                await this.storage.setKv('settings', this.state.settings);
                renderRelays();
              },
            }, 'Remove')
          )
        );
      }
    };
    renderRelays();

    const exportPw = el('input', { type: 'password', class: 'input', placeholder: 'Passphrase (recommended for encrypted export)' });
    const exportBtn = el('button', {
      type: 'button',
      class: 'btn btn-tonal',
      onClick: async () => {
        const { filename, content } = await exportNotesData(this.state.notes, exportPw.value);
        const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
        el('a', { href: url, download: filename }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.toast.show(`Exported ${filename}`, { tone: 'success' });
      },
    }, 'Export Notes JSON');

    const importFile = el('input', { type: 'file', accept: '.json' });
    importFile.addEventListener('change', async () => {
      const f = importFile.files?.[0];
      if (!f) return;
      try {
        const imported = await importNotesData(await f.text(), exportPw.value);
        let count = 0;
        for (const n of imported) {
          const existing = await this.storage.getRecord(n.id);
          if (!existing || Date.parse(n.updatedAt) > Date.parse(existing.updatedAt)) {
            await this.storage.putRecord(n.id, n);
            count++;
          }
        }
        await this.reloadNotes();
        this.toast.show(`Imported ${count} note(s).`, { tone: 'success' });
      } catch (err) {
        this.toast.show(err?.message === 'PASSWORD_REQUIRED' ? 'Enter export passphrase above first.' : `Import failed: ${err?.message}`, { tone: 'error' });
      }
    });

    const encPw = el('input', { type: 'password', class: 'input', placeholder: 'Local vault passphrase (min 8 chars)' });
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
            this.toast.show('Local notes encrypted at rest.', { tone: 'success' });
          }
          modal.close();
        } catch (err) {
          this.toast.show(err?.message || 'Encryption error', { tone: 'error' });
        }
      },
    }, this.storage.encryptionEnabled ? 'Disable Local Encryption' : 'Enable Local Encryption');

    const body = el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      el('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' } },
        el('div', null, el('label', { class: 'field-label' }, 'Theme'), themeSelect),
        el('div', null, el('label', { class: 'field-label' }, 'Language'), langSelect)
      ),
      el('div', null, el('label', { class: 'field-label' }, 'Encrypted Attachment Server (Blossom / NIP-96)'), uploadSelect),
      el('label', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, autoSyncCheck, 'Auto-sync already-synced notes on save'),
      el('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Nostr Relays'),
        relayList,
        el('div', { style: { display: 'flex', gap: '8px' } },
          relayInput,
          el('button', {
            type: 'button',
            class: 'btn btn-tonal',
            onClick: async () => {
              const norm = normalizeSecureRelayUrl(relayInput.value);
              if (!norm) { this.toast.show('Invalid relay URL.', { tone: 'error' }); return; }
              this.state.settings.relays = sanitizeRelayList([...this.state.settings.relays, norm], 12);
              await this.storage.setKv('settings', this.state.settings);
              relayInput.value = '';
              renderRelays();
            },
          }, 'Add')
        )
      ),
      el('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Encrypted Export / Import (Android Echoes Compatible)'),
        exportPw,
        el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, exportBtn, importFile)
      ),
      el('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        el('strong', null, 'Local Vault Encryption & Storage'),
        el('div', { style: { fontSize: '0.82rem', color: 'var(--text-muted)' } }, `Persisted: ${storageInfo.persisted ?? 'unknown'} · ${this.pwa.getInstallInstructions()}`),
        el('div', { style: { display: 'flex', gap: '8px' } }, encPw, encBtn),
        el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          el('button', { type: 'button', class: 'btn btn-ghost', onClick: () => requestPersistentStorage() }, 'Request Persistent Storage'),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            onClick: () => {
              const txt = this.logger.exportDiagnostics({ noteCount: this.state.notes.length });
              const url = URL.createObjectURL(new Blob([txt], { type: 'application/json' }));
              el('a', { href: url, download: 'echoes-notes-diagnostics.json' }).click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
            },
          }, 'Export Redacted Diagnostics')
        )
      )
    );

    const modal = showModal({ title: 'Notes Settings', body, wide: true });
  }

  openCommands() {
    openCommandPalette({
      commands: [
        { label: 'New Markdown note', shortcut: 'N', action: () => this.newNote() },
        { label: 'New checklist', shortcut: 'C', action: () => this.newNote({ isChecklist: true }) },
        { label: 'New diary entry', shortcut: 'D', action: () => this.newNote({ isDiaryEntry: true }) },
        { label: 'Sync now', action: () => this.syncNow(true) },
        { label: 'Open Settings', action: () => this.openSettingsModal() },
        { label: 'Open Echoes Calendar', action: () => { window.location.href = this.config.origins.calendar; } },
        { label: 'Open Echoes Tasks', action: () => { window.location.href = this.config.origins.tasks; } },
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

new NotesApp().init();
