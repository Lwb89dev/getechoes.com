/**
 * PWA installation, Service Worker registration, and non-disruptive update manager.
 * Guarantees we never force-reload an app while the user has unsaved local edits.
 */

export function detectPwaEnvironment() {
  if (typeof window === 'undefined') {
    return { standalone: false, platform: 'unknown', canPromptInstall: false };
  }
  const ua = navigator.userAgent || '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/.test(ua) && !/Chrome|Chromium|Edg|CriOS|FxiOS/.test(ua);
  const isFirefox = /Firefox/.test(ua);
  const standalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.navigator.standalone === true;

  return {
    standalone,
    isIos,
    isSafari,
    isFirefox,
    platform: isIos ? 'ios' : isSafari ? 'safari' : isFirefox ? 'firefox' : 'chromium',
  };
}

export class PwaManager {
  constructor({ swUrl = './sw.js', hasUnsavedChanges = () => false, onUpdateReady = null, onInstallAvailable = null } = {}) {
    this.swUrl = swUrl;
    this.hasUnsavedChanges = hasUnsavedChanges;
    this.onUpdateReady = onUpdateReady;
    this.onInstallAvailable = onInstallAvailable;
    this.deferredPrompt = null;
    this.registration = null;
    this.env = detectPwaEnvironment();
  }

  init() {
    if (typeof window === 'undefined') return;

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredPrompt = e;
      if (this.onInstallAvailable) this.onInstallAvailable(true);
    });

    window.addEventListener('appinstalled', () => {
      this.deferredPrompt = null;
      if (this.onInstallAvailable) this.onInstallAvailable(false);
    });

    if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
      navigator.serviceWorker
        .register(this.swUrl)
        .then((reg) => {
          this.registration = reg;
          if (reg.waiting && this.onUpdateReady) {
            this.onUpdateReady(() => this.applyUpdate());
          }
          reg.addEventListener('updatefound', () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener('statechange', () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                if (this.onUpdateReady) this.onUpdateReady(() => this.applyUpdate());
              }
            });
          });
        })
        .catch(() => {
          // Non-fatal in environments without SW support
        });
    }
  }

  canPromptInstall() {
    return Boolean(this.deferredPrompt);
  }

  async promptInstall() {
    if (!this.deferredPrompt) return { outcome: 'unsupported' };
    this.deferredPrompt.prompt();
    const choice = await this.deferredPrompt.userChoice;
    this.deferredPrompt = null;
    if (this.onInstallAvailable) this.onInstallAvailable(false);
    return choice;
  }

  getInstallInstructions() {
    if (this.env.standalone) {
      return 'Already installed and running in standalone app mode.';
    }
    if (this.env.isIos) {
      return 'In Safari on iOS/iPadOS, tap the Share button and choose "Add to Home Screen".';
    }
    if (this.env.isSafari) {
      return 'In Safari on macOS, choose File → Add to Dock to install this app.';
    }
    if (this.env.isFirefox) {
      return 'Firefox desktop has limited PWA installation; you can bookmark this app and use it offline with full local storage.';
    }
    return 'Use your browser’s Install button in the address bar or menu to install this app independently.';
  }

  applyUpdate() {
    if (this.hasUnsavedChanges()) {
      return false; // Refuse to interrupt unsaved user edits
    }
    if (this.registration?.waiting) {
      this.registration.waiting.postMessage({ type: 'SKIP_WAITING' });
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        () => window.location.reload(),
        { once: true }
      );
      return true;
    }
    window.location.reload();
    return true;
  }
}
