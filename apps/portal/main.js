import { el, clearNode, loadRuntimeConfig, sanitizeDisplayLabel, truncatePubkey } from './packages/echoes_core/index.js';
import { npubEncode } from './packages/echoes_crypto/index.js';
import { RelayPool, isAuthenticNostrEvent, selectNewestPerCoordinate, getDTag, fetchProfile } from './packages/echoes_nostr/index.js';
import { SignerManager } from './packages/echoes_signer/index.js';
import { openSignerModal, ToastHost } from './packages/echoes_design/index.js';
import { CALENDAR_EVENT_KIND, CALENDAR_DTAG_PREFIX, eventFromJson, eventDTag } from './integrations/astraea/model.js';
import { TASK_EVENT_KIND, TASK_DTAG_PREFIX, taskFromJson, taskDTag } from './integrations/kairos/model.js';
import { NOTE_EVENT_KIND, noteFromJson } from './integrations/echoes/model.js';

const OVERVIEW_RELAYS = ['wss://nos.lol', 'wss://relay.damus.io'];

async function bootPortal() {
  const config = await loadRuntimeConfig('./echoes-config.json');
  const toast = new ToastHost();

  // Wire configurable origins (never hardcoded production domains)
  const linkMap = {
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

  if (config.copy?.headline) {
    const h1 = document.getElementById('portal-headline');
    if (h1) h1.textContent = config.copy.headline;
  }
  if (config.copy?.subheadline) {
    const sub = document.getElementById('portal-subheadline');
    if (sub) sub.textContent = config.copy.subheadline;
  }

  // Lightweight theme toggle (non-sensitive UI preference only)
  const themeBtn = document.getElementById('theme-toggle');
  themeBtn?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
  });

  // Optional Authenticated Workspace Overview (lazy-connected only when explicitly clicked)
  const overviewBtn = document.getElementById('overview-auth-btn');
  const overviewSection = document.getElementById('workspace-overview');
  const signerManager = new SignerManager();
  let pool = null;

  const lockOverview = async () => {
    await signerManager.disconnect();
    pool?.closeAll();
    pool = null;
    if (overviewSection) {
      clearNode(overviewSection);
      overviewSection.hidden = true;
    }
    if (overviewBtn) overviewBtn.textContent = 'Personal Overview';
  };

  const renderOverview = async (pubkeyHex) => {
    if (!overviewSection) return;
    overviewSection.hidden = false;
    clearNode(overviewSection);

    const npub = npubEncode(pubkeyHex);
    const header = el(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
      el('div', null,
        el('h2', { class: 'echoes-heading', style: { fontSize: '1.4rem' } }, 'Your Personal Workspace'),
        el('div', { id: 'portal-identity-label', style: { fontSize: '0.86rem', color: 'var(--text-muted)' } }, truncatePubkey(npub, 14, 8))
      ),
      el('button', { type: 'button', class: 'btn btn-ghost', onClick: lockOverview }, 'Lock & Sign Out')
    );

    const statusLine = el('div', { style: { fontSize: '0.86rem', color: 'var(--text-secondary)', marginTop: '8px' } }, 'Fetching & decrypting your workspace locally from Nostr relays…');
    const grid = el('div', { class: 'overview-grid' });
    overviewSection.append(el('div', { class: 'surface-card glass-pane', style: { padding: '20px' } }, header, statusLine, grid));

    pool = new RelayPool();
    fetchProfile(pool, pubkeyHex, OVERVIEW_RELAYS)
      .then((prof) => {
        const lbl = document.getElementById('portal-identity-label');
        if (lbl && prof?.label) lbl.textContent = `${sanitizeDisplayLabel(prof.label)} · ${truncatePubkey(npub, 10, 6)}`;
      })
      .catch(() => {});

    try {
      const { events } = await pool.fetchEvents(
        OVERVIEW_RELAYS,
        [{ kinds: [CALENDAR_EVENT_KIND, TASK_EVENT_KIND], authors: [pubkeyHex] }],
        { timeoutMs: 8000, maxEvents: 500 }
      );

      const calEvents = [];
      const tasks = [];
      const notes = [];

      const byCoord = selectNewestPerCoordinate(events, { maxCoordinates: 400 });
      for (const ev of byCoord.values()) {
        if (!(await isAuthenticNostrEvent(ev, { expectedPubkey: pubkeyHex }))) continue;
        const d = getDTag(ev) || '';
        try {
          const pt = await signerManager.nip44Decrypt(pubkeyHex, ev.content);
          const obj = JSON.parse(pt);
          if (ev.kind === CALENDAR_EVENT_KIND && d.startsWith(CALENDAR_DTAG_PREFIX)) {
            const parsed = eventFromJson(obj);
            if (!parsed.deleted && eventDTag(parsed.id) === d) calEvents.push(parsed);
          } else if (ev.kind === TASK_EVENT_KIND && d.startsWith(TASK_DTAG_PREFIX)) {
            const parsed = taskFromJson(obj);
            if (!parsed.deleted && parsed.status !== 'done' && taskDTag(parsed.id) === d) tasks.push(parsed);
          } else if (ev.kind === NOTE_EVENT_KIND && !d.startsWith('epochs:') && !d.startsWith('astraea-invite:') && !ev.tags.some((t) => t[0] === 'p')) {
            const parsed = noteFromJson(obj);
            if (parsed.id === d) notes.push(parsed);
          }
        } catch { /* skip undecryptable */ }
      }

      const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
      const todayEnd = todayStart.getTime() + 86_400_000;
      const todayCal = calEvents
        .filter((e) => Date.parse(e.startTimeUtc) < todayEnd && Date.parse(e.endTimeUtc) >= todayStart.getTime())
        .slice(0, 5);
      const upcomingTasks = tasks.slice(0, 5);
      const recentNotes = notes.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 5);

      statusLine.textContent = `Decrypted locally via ${signerManager.getState().signerType?.toUpperCase()} — zero data sent to any Echoes server.`;
      clearNode(grid);
      grid.append(
        el('section', { class: 'surface-card overview-card' },
          el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            el('strong', null, `Today's Events (${todayCal.length})`),
            el('a', { href: config.origins.calendar, class: 'chip', style: { textDecoration: 'none' } }, 'Open ↗')
          ),
          el('div', { class: 'overview-list' },
            ...(todayCal.length ? todayCal.map((e) => el('div', { class: 'overview-item' }, e.title || '(Untitled)')) : [el('div', { class: 'overview-item', style: { color: 'var(--text-muted)' } }, 'No events scheduled today.')])
          )
        ),
        el('section', { class: 'surface-card overview-card' },
          el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            el('strong', null, `Upcoming Tasks (${upcomingTasks.length})`),
            el('a', { href: config.origins.tasks, class: 'chip', style: { textDecoration: 'none' } }, 'Open ↗')
          ),
          el('div', { class: 'overview-list' },
            ...(upcomingTasks.length ? upcomingTasks.map((t) => el('div', { class: 'overview-item' }, t.title)) : [el('div', { class: 'overview-item', style: { color: 'var(--text-muted)' } }, 'No pending tasks found on default relays.')])
          )
        ),
        el('section', { class: 'surface-card overview-card' },
          el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            el('strong', null, `Recent Notes (${recentNotes.length})`),
            el('a', { href: config.origins.notes, class: 'chip', style: { textDecoration: 'none' } }, 'Open ↗')
          ),
          el('div', { class: 'overview-list' },
            ...(recentNotes.length ? recentNotes.map((n) => el('div', { class: 'overview-item' }, n.title || '(Untitled note)')) : [el('div', { class: 'overview-item', style: { color: 'var(--text-muted)' } }, 'No synced notes found on default relays.')])
          )
        )
      );
    } catch (err) {
      statusLine.textContent = `Could not reach relays: ${err?.message || 'offline'}`;
    }
  };

  overviewBtn?.addEventListener('click', () => {
    if (signerManager.getState().isConnected) {
      lockOverview();
      return;
    }
    openSignerModal({
      appId: 'portal',
      appName: 'Echoes Portal',
      signerManager,
      onToast: (m, o) => toast.show(m, o),
      onConnected: async ({ pubkeyHex }) => {
        if (overviewBtn) overviewBtn.textContent = 'Lock Overview';
        await renderOverview(pubkeyHex);
      },
    });
  });
}

bootPortal();
