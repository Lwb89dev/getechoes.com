/**
 * Client-side AES-256-GCM encrypted attachment upload/download for Echoes Notes.
 * Supports Blossom (BUD-01/02/11, kind: 24242) and NIP-96 (kind: 27235 NIP-98),
 * SHA-256 pre-decrypt integrity checks, strict raster/audio MIME allowlists,
 * local IndexedDB blob caching, GC HEAD repair, and automatic fallback across built-ins.
 */

import { uuidV4 } from '../../packages/echoes_core/ids.js';
import { requireHttpsUrl } from '../../packages/echoes_core/relay_url.js';
import { isSafeRasterImageMime, isSafeAudioMime } from '../../packages/echoes_core/sanitize.js';
import {
  base64Encode,
  encryptAttachmentBytes,
  decryptAttachmentBytes,
} from '../../packages/echoes_crypto/index.js';
import {
  BLOSSOM_AUTH_KIND,
  NIP98_AUTH_KIND,
  BUILT_IN_UPLOAD_PROVIDERS,
} from './model.js';

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const LOCAL_BLOB_PREFIX = 'local_att_';
const BUILT_IN_HOSTS = new Set(BUILT_IN_UPLOAD_PROVIDERS.map((p) => new URL(p.baseUrl).host));

/** Reads a response body, giving up as soon as it exceeds `maxBytes`. */
async function readBounded(res, maxBytes) {
  const tooLarge = () => new Error('Remote attachment exceeds 50 MiB limit');
  if (Number(res.headers.get('content-length') || 0) > maxBytes) throw tooLarge();
  if (!res.body?.getReader) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) throw tooLarge();
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function base64UrlNoPad(str) {
  return base64Encode(new TextEncoder().encode(str))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function extForMime(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'audio/mp4': 'm4a',
    'audio/webm': 'webm',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
  };
  return map[m] || 'bin';
}

export class AttachmentService {
  constructor({ storage, signerManager, fetchImpl = (...args) => globalThis.fetch(...args) }) {
    this.storage = storage;
    this.signerManager = signerManager;
    this.fetchImpl = fetchImpl;
  }

  validateAttachmentFile(bytes, mimeType, type) {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
      throw new Error('Attachment file is empty');
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error('Attachment exceeds 50 MiB limit');
    }
    if (type === 'image' && !isSafeRasterImageMime(mimeType)) {
      throw new Error(`Unsupported or unsafe image MIME type: ${mimeType}. Active formats like SVG/HTML are blocked.`);
    }
    if (type === 'audio' && !isSafeAudioMime(mimeType)) {
      throw new Error(`Unsupported audio MIME type: ${mimeType}`);
    }
  }

  /**
   * Saves a newly attached image/audio locally in IndexedDB before upload (offline-first).
   */
  async createLocalAttachment(bytes, { type, mimeType, durationSeconds = null }) {
    this.validateAttachmentFile(bytes, mimeType, type);
    const id = uuidV4();
    const localBlobKey = `${LOCAL_BLOB_PREFIX}${id}`;
    await this.storage.putBlob(localBlobKey, { bytes, mimeType });
    return {
      id,
      type,
      localPath: localBlobKey,
      url: null,
      decryptionKeyBase64: null,
      decryptionNonceBase64: null,
      encryptionAlgorithm: 'aes-gcm',
      mimeType: mimeType.split(';')[0].trim().toLowerCase(),
      sizeBytes: bytes.length,
      sha256OfEncrypted: null,
      durationSeconds,
      width: null,
      height: null,
      recordedAt: type === 'audio' ? new Date().toISOString() : null,
    };
  }

  /**
   * Encrypts attachment bytes with AES-256-GCM and uploads to configured Blossom or NIP-96 host.
   * Never uploads plaintext private attachments.
   */
  async encryptAndUpload(attachment, provider = BUILT_IN_UPLOAD_PROVIDERS[0]) {
    if (attachment.localPath && !attachment.localPath.startsWith(LOCAL_BLOB_PREFIX)) {
      throw new Error('Invalid local attachment reference');
    }
    const localBlob = attachment.localPath
      ? await this.storage.getBlob(attachment.localPath)
      : attachment.sha256OfEncrypted
      ? await this.storage.getBlob(`cache_${attachment.sha256OfEncrypted}`)
      : null;

    if (!localBlob?.bytes) {
      throw new Error('Local attachment bytes unavailable for upload');
    }
    const plainBytes = localBlob.bytes instanceof Uint8Array ? localBlob.bytes : new Uint8Array(localBlob.bytes);
    this.validateAttachmentFile(plainBytes, attachment.mimeType, attachment.type);

    const enc = await encryptAttachmentBytes(plainBytes);

    // Try selected provider; if built-in, fall back across built-ins (never fallback from custom)
    const candidates =
      provider.id === 'custom'
        ? [provider]
        : [provider, ...BUILT_IN_UPLOAD_PROVIDERS.filter((p) => p.id !== provider.id)];

    let uploadedUrl = null;
    let lastErr = null;
    for (const host of candidates) {
      try {
        uploadedUrl =
          host.protocol === 'nip96'
            ? await this._uploadNip96(host.baseUrl, enc, attachment.mimeType)
            : await this._uploadBlossom(host.baseUrl, enc, attachment.mimeType);
        if (uploadedUrl) break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!uploadedUrl) {
      throw lastErr || new Error('All configured attachment hosts failed');
    }

    // Cache decrypted bytes under sha256OfEncrypted for offline viewing & future GC repair
    await this.storage.putBlob(`cache_${enc.sha256OfEncrypted}`, {
      bytes: plainBytes,
      mimeType: attachment.mimeType,
    });
    if (attachment.localPath) {
      await this.storage.deleteBlob(attachment.localPath);
    }

    return {
      ...attachment,
      localPath: null,
      url: uploadedUrl,
      decryptionKeyBase64: enc.decryptionKeyBase64,
      decryptionNonceBase64: enc.decryptionNonceBase64,
      encryptionAlgorithm: enc.encryptionAlgorithm,
      sizeBytes: enc.sizeBytes,
      sha256OfEncrypted: enc.sha256OfEncrypted,
    };
  }

  async _uploadBlossom(baseUrl, enc, mimeType) {
    const safeBase = requireHttpsUrl(baseUrl);
    if (!safeBase) throw new Error('Blossom server URL must be HTTPS');
    const uploadUrl = `${safeBase.replace(/\/+$/, '')}/upload`;
    const nowSec = Math.floor(Date.now() / 1000);
    const authEv = await this.signerManager.signEvent({
      kind: BLOSSOM_AUTH_KIND,
      created_at: nowSec,
      tags: [
        ['t', 'upload'],
        ['expiration', String(nowSec + 300)],
        ['x', enc.sha256OfEncrypted],
      ],
      content: 'Echoes Notes: upload attachment',
    });

    const res = await this.fetchImpl(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        Authorization: `Nostr ${base64UrlNoPad(JSON.stringify(authEv))}`,
      },
      body: enc.encryptedBytes,
    });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Blossom upload failed (${res.status})`);
    }
    const text = await res.text();
    if (text.length > 256 * 1024) throw new Error('Oversized Blossom response');
    const json = JSON.parse(text);
    const url = requireHttpsUrl(json?.url);
    if (!url) throw new Error('Blossom server returned invalid URL');
    return url;
  }

  async _uploadNip96(baseUrl, enc, mimeType) {
    const safeBase = requireHttpsUrl(baseUrl);
    if (!safeBase) throw new Error('NIP-96 server URL must be HTTPS');
    const wellKnown = `${safeBase.replace(/\/+$/, '')}/.well-known/nostr/nip96.json`;
    const discRes = await this.fetchImpl(wellKnown);
    if (!discRes.ok) throw new Error(`NIP-96 discovery failed (${discRes.status})`);
    const discJson = await discRes.json();
    const apiUrl = requireHttpsUrl(discJson?.api_url);
    if (!apiUrl) throw new Error('NIP-96 api_url missing or non-HTTPS');

    const authEv = await this.signerManager.signEvent({
      kind: NIP98_AUTH_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ['u', apiUrl],
        ['method', 'POST'],
        ['payload', enc.sha256OfEncrypted],
      ],
      content: '',
    });

    const form = new FormData();
    const blob = new Blob([enc.encryptedBytes], { type: mimeType });
    form.append('file', blob, `attachment.${extForMime(mimeType)}`);

    const res = await this.fetchImpl(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Nostr ${base64Encode(new TextEncoder().encode(JSON.stringify(authEv)))}`,
      },
      body: form,
    });
    if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
      throw new Error(`NIP-96 upload failed (${res.status})`);
    }
    const json = await res.json();
    const urlTag = json?.nip94_event?.tags?.find((t) => Array.isArray(t) && t[0] === 'url')?.[1];
    const safeUrl = requireHttpsUrl(urlTag);
    if (!safeUrl) throw new Error('NIP-96 returned invalid attachment URL');
    return safeUrl;
  }

  /**
   * Returns the host to ask the user about before downloading, or null if none is needed.
   * Whoever shares a note or proposes an edit chooses the URL, so loading it automatically would
   * tell a server of their choice the reader's IP address and when the note was opened. Only the
   * built-in hosts and the user's own `uploadProvider` are trusted; whether the note is shared
   * does not matter, because an attachment stays in it after the sharing has ended.
   */
  async hostNeedingConsent(attachment, uploadProvider = null) {
    const url = requireHttpsUrl(attachment.url);
    if (!url || BUILT_IN_HOSTS.has(new URL(url).host)) return null;
    const ownServer = requireHttpsUrl(uploadProvider?.baseUrl);
    if (ownServer && new URL(ownServer).host === new URL(url).host) return null;
    if (attachment.sha256OfEncrypted && (await this.storage.getBlob(`cache_${attachment.sha256OfEncrypted}`))) return null;
    return new URL(url).host;
  }

  /**
   * Resolves decrypted bytes for an attachment (from local IndexedDB cache or HTTPS download
   * with strict SHA-256 pre-decrypt integrity verification).
   */
  async loadDecryptedBytes(attachment) {
    if (attachment.type === 'image' && !isSafeRasterImageMime(attachment.mimeType)) {
      throw new Error('Unsupported or unsafe image type');
    }
    if (attachment.localPath?.startsWith(LOCAL_BLOB_PREFIX)) {
      const local = await this.storage.getBlob(attachment.localPath);
      if (local?.bytes) return local.bytes instanceof Uint8Array ? local.bytes : new Uint8Array(local.bytes);
    }
    if (attachment.sha256OfEncrypted) {
      const cached = await this.storage.getBlob(`cache_${attachment.sha256OfEncrypted}`);
      if (cached?.bytes) return cached.bytes instanceof Uint8Array ? cached.bytes : new Uint8Array(cached.bytes);
    }
    const safeUrl = requireHttpsUrl(attachment.url);
    if (!safeUrl) throw new Error('Attachment URL missing or non-HTTPS');

    const res = await this.fetchImpl(safeUrl, { method: 'GET' });
    if (!res.ok) throw new Error(`Attachment download failed (${res.status})`);
    const plainBytes = await decryptAttachmentBytes(await readBounded(res, MAX_ATTACHMENT_BYTES), attachment);
    if (attachment.sha256OfEncrypted) {
      await this.storage.putBlob(`cache_${attachment.sha256OfEncrypted}`, {
        bytes: plainBytes,
        mimeType: attachment.mimeType,
      });
    }
    return plainBytes;
  }

  /**
   * GC repair check (matching upstream `repairAttachments`): sends HEAD and re-uploads
   * with fresh key/nonce if the remote host returned 404/410 and we still hold the local cache.
   * Only for attachments the user added: in a shared note, URL and hash come from someone else.
   */
  async repairIfGarbageCollected(attachment, provider) {
    if (!attachment.url || !attachment.sha256OfEncrypted) return attachment;
    const safeUrl = requireHttpsUrl(attachment.url);
    if (!safeUrl) return attachment;
    try {
      const res = await this.fetchImpl(safeUrl, { method: 'HEAD' });
      if (res.status === 404 || res.status === 410) {
        const cached = await this.storage.getBlob(`cache_${attachment.sha256OfEncrypted}`);
        if (cached?.bytes) {
          return await this.encryptAndUpload(attachment, provider);
        }
      }
    } catch { /* ignore transient network failure */ }
    return attachment;
  }
}
