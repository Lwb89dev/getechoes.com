/**
 * Context-aware desktop keyboard shortcut manager.
 * - Never triggers single-key shortcuts while typing inside inputs/textareas/contenteditable.
 * - Preserves essential browser & OS shortcuts (never intercepts Ctrl+T/W/L/R/N/C/V/A).
 * - Exposes a full registry for the discoverable Shortcuts Help dialog.
 */

function isTypingTarget(target) {
  if (!target || typeof target.tagName !== 'string') return false;
  const tag = target.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

export class ShortcutRegistry {
  constructor() {
    this.shortcuts = [];
    this._boundHandler = (e) => this._handleKeyDown(e);
    this.attached = false;
  }

  register({ id, key, ctrlOrMeta = false, shift = false, alt = false, allowInInput = false, description, group = 'General', action }) {
    this.shortcuts.push({
      id,
      key: key.toLowerCase(),
      ctrlOrMeta,
      shift,
      alt,
      allowInInput,
      description,
      group,
      action,
    });
  }

  attach(win = typeof window !== 'undefined' ? window : null) {
    if (!win || this.attached) return;
    win.addEventListener('keydown', this._boundHandler);
    this.attached = true;
  }

  detach(win = typeof window !== 'undefined' ? window : null) {
    if (!win || !this.attached) return;
    win.removeEventListener('keydown', this._boundHandler);
    this.attached = false;
  }

  list() {
    return this.shortcuts.map((s) => ({
      id: s.id,
      group: s.group,
      description: s.description,
      combo: [
        s.ctrlOrMeta ? 'Ctrl/⌘' : null,
        s.shift ? 'Shift' : null,
        s.alt ? 'Alt' : null,
        s.key.length === 1 ? s.key.toUpperCase() : s.key,
      ]
        .filter(Boolean)
        .join(' + '),
    }));
  }

  _handleKeyDown(e) {
    const typing = isTypingTarget(e.target);
    const mod = e.ctrlKey || e.metaKey;
    const key = (e.key || '').toLowerCase();

    for (const s of this.shortcuts) {
      if (s.key !== key) continue;
      if (s.ctrlOrMeta !== mod) continue;
      if (s.shift !== e.shiftKey) continue;
      if (s.alt !== e.altKey) continue;
      if (typing && !s.allowInInput) continue;

      const handled = s.action(e);
      if (handled !== false) {
        e.preventDefault();
        return;
      }
    }
  }
}
