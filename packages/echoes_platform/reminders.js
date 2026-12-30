/**
 * Active-tab Reminder Scheduler + opt-in Web Notification API.
 * Transparently scoped to running browser sessions (does not falsely promise
 * closed-browser background alarms).
 */

export class ReminderScheduler {
  constructor({ onReminderFire = null } = {}) {
    this.onReminderFire = onReminderFire;
    this.timers = new Map(); // dedupeKey -> timeoutId
    this.firedKeys = new Set();
    this.enabled = true;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) this.clearAll();
  }

  getNotificationPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.permission; // 'default' | 'granted' | 'denied'
  }

  async requestNotificationPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    try {
      return await Notification.requestPermission();
    } catch {
      return 'denied';
    }
  }

  clearAll() {
    for (const id of this.timers.values()) clearTimeout(id);
    this.timers.clear();
  }

  /**
   * Schedules reminders falling within the next 24 hours while the app tab is open.
   * items: Array<{ key, fireAtMs, title, body, recordId }>
   */
  reschedule(items) {
    this.clearAll();
    if (!this.enabled) return;
    const now = Date.now();
    const horizonMs = 24 * 60 * 60 * 1000;

    for (const item of items) {
      if (!item || !Number.isFinite(item.fireAtMs)) continue;
      if (this.firedKeys.has(item.key)) continue;
      const delay = item.fireAtMs - now;
      if (delay < -60_000 || delay > horizonMs) continue;

      const timerId = setTimeout(() => {
        this.timers.delete(item.key);
        this.firedKeys.add(item.key);
        this._deliver(item);
      }, Math.max(0, delay));
      this.timers.set(item.key, timerId);
    }
  }

  _deliver(item) {
    if (this.onReminderFire) this.onReminderFire(item);
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        new Notification(item.title, {
          body: item.body || '',
          tag: item.key,
          silent: false,
        });
      } catch { /* ignore */ }
    }
  }
}
