/**
 * Restores a saved NIP-07 / NIP-46 signer session after a page load.
 */

import { Nip07Signer, detectNip07Extension } from './nip07.js';
import { Nip46Signer } from './nip46.js';

/** Extensions may inject `window.nostr` after the page scripts have already started. */
export async function waitForNip07Extension({
  win = typeof window !== 'undefined' ? window : null,
  timeoutMs = 3000,
  intervalMs = 100,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!detectNip07Extension(win).available) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return true;
}

/**
 * Reconnects the saved session, if any. Returns null when there is nothing to restore and
 * throws a `SignerError` when the signer cannot be reached; the saved session is kept.
 */
export async function restoreSavedSigner({
  sessionStore,
  signerManager,
  perms,
  win = typeof window !== 'undefined' ? window : null,
  extensionTimeoutMs = 3000,
}) {
  const saved = await sessionStore.getSession();
  let signer = null;
  if (saved?.signerType === 'nip46' && saved.nip46Session) {
    signer = new Nip46Signer({
      session: saved.nip46Session,
      perms,
      onSessionUpdate: (s) =>
        sessionStore.setSession({ signerType: 'nip46', pubkeyHex: s.userPubHex, nip46Session: s }),
    });
  } else if (saved?.signerType === 'nip07') {
    await waitForNip07Extension({ win, timeoutMs: extensionTimeoutMs });
    signer = new Nip07Signer({ win });
  }
  if (!signer) return null;

  let pubkeyHex;
  try {
    pubkeyHex = await signerManager.connect(signer);
  } catch (err) {
    await signer.disconnect();
    throw err;
  }
  const accountChanged = pubkeyHex !== saved.pubkeyHex;
  if (accountChanged && saved.signerType === 'nip07') {
    await sessionStore.setSession({ signerType: 'nip07', pubkeyHex });
  }
  return { pubkeyHex, accountChanged };
}
