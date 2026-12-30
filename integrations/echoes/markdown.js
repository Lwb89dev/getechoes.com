/**
 * Safe, zero-dependency DOM Markdown renderer for Echoes Notes.
 *
 * Security guarantee:
 * - Constructs real DOM nodes with `textContent` — ZERO `innerHTML`.
 * - Immune to `<script>`, `<img onerror>`, `<svg onload>`, `javascript:` URIs.
 * - Supports headings, bold (`**`), italic (`*`), strikethrough (`~~`),
 *   Echoes underline (`++text++`), inline code, fenced code blocks, blockquotes,
 *   lists, links, `[[wikilinks]]`, inline encrypted images (`attachment://`),
 *   and inline encrypted voice notes (`![voice](attachment://)`).
 */

import { el, sanitizeHref } from '../../packages/echoes_core/sanitize.js';
import { buildRoadstrIntentUrl, isAndroidBrowser } from '../../packages/echoes_core/places.js';

function tryRewriteOsmToRoadstr(url, label) {
  if (!isAndroidBrowser()) return url;
  try {
    const u = new URL(url);
    if (!/(^|\.)openstreetmap\.org$/i.test(u.hostname)) return url;
    let lat = Number(u.searchParams.get('mlat'));
    let lon = Number(u.searchParams.get('mlon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      const m = u.hash.match(/map=\d+\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/);
      if (m) {
        lat = Number(m[1]);
        lon = Number(m[2]);
      }
    }
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      return buildRoadstrIntentUrl(lat, lon, label) || url;
    }
  } catch { /* ignore */ }
  return url;
}

// Notes can come from other people. Bounded repeats and no nested quantifiers keep matching
// time linear, so that a crafted body cannot freeze the tab.
const INLINE_TOKEN_RE =
  /(!\[[^\]]{0,300}\]\(attachment:\/\/[^)]{1,300}\)|\[\[[^\]]{1,300}\]\]|\[[^\]]{1,1000}\]\((?:[^()\s]|\([^()]{0,300}\)){1,2048}\)|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\+\+[^+]+\+\+|\*[^*]+\*)/g;

function renderInlineNodes(text, { onWikilinkClick, onRenderAttachment }) {
  const nodes = [];
  let lastIndex = 0;
  let match;
  INLINE_TOKEN_RE.lastIndex = 0;

  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const tok = match[0];

    // Inline attachment: ![](attachment://<uuid> "small"|"medium"|"full") or ![voice](attachment://<uuid>)
    if (tok.startsWith('![')) {
      const m = tok.match(/^!\[([^\]]*)\]\(attachment:\/\/([^\s")]+)(?:\s+"([^"]+)")?\)$/);
      if (m && onRenderAttachment) {
        nodes.push(onRenderAttachment({ alt: m[1], attachmentId: m[2], size: m[3] || 'medium' }));
      } else {
        nodes.push(document.createTextNode(tok));
      }
    } else if (tok.startsWith('[[')) {
      const inner = tok.slice(2, -2);
      const [label, explicitId] = inner.split('|');
      nodes.push(
        el(
          'button',
          {
            type: 'button',
            class: 'wikilink-pill',
            onClick: (e) => {
              e.stopPropagation();
              onWikilinkClick?.({ label: label.trim(), id: explicitId?.trim() || null });
            },
          },
          label.trim()
        )
      );
    } else if (tok.startsWith('[')) {
      const m = tok.match(/^\[([^\]]+)\]\((.+)\)$/s);
      if (m) {
        const label = m[1];
        const rawHref = m[2].trim();
        const safe = sanitizeHref(rawHref, { allowEchoesScheme: true });
        if (safe && safe.startsWith('echoes:')) {
          const targetId = safe.slice('echoes:'.length);
          nodes.push(
            el(
              'button',
              {
                type: 'button',
                class: 'wikilink-pill',
                onClick: (e) => {
                  e.stopPropagation();
                  onWikilinkClick?.({ label, id: targetId });
                },
              },
              label
            )
          );
        } else if (safe) {
          const finalHref = tryRewriteOsmToRoadstr(safe, label);
          const isIntent = finalHref.startsWith('intent:');
          nodes.push(
            el(
              'a',
              {
                href: finalHref,
                ...(isIntent ? {} : { target: '_blank', rel: 'noopener noreferrer' }),
                onClick: (e) => e.stopPropagation(),
              },
              label
            )
          );
        } else {
          nodes.push(document.createTextNode(label));
        }
      }
    } else if (tok.startsWith('`')) {
      nodes.push(el('code', { class: 'md-inline-code' }, tok.slice(1, -1)));
    } else if (tok.startsWith('**')) {
      nodes.push(el('strong', null, tok.slice(2, -2)));
    } else if (tok.startsWith('~~')) {
      nodes.push(el('del', null, tok.slice(2, -2)));
    } else if (tok.startsWith('++')) {
      nodes.push(el('u', null, tok.slice(2, -2)));
    } else if (tok.startsWith('*')) {
      nodes.push(el('em', null, tok.slice(1, -1)));
    } else {
      nodes.push(document.createTextNode(tok));
    }

    lastIndex = INLINE_TOKEN_RE.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(document.createTextNode(text.slice(lastIndex)));
  }
  return nodes;
}

export function renderSafeMarkdown(markdownText, opts = {}) {
  const frag = document.createDocumentFragment();
  const lines = String(markdownText || '').split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      frag.appendChild(el('pre', { class: 'md-code-block' }, el('code', null, codeLines.join('\n'))));
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const tag = `h${Math.min(level + 1, 5)}`;
      frag.appendChild(el(tag, { class: 'md-heading' }, ...renderInlineNodes(headingMatch[2], opts)));
      i++;
      continue;
    }

    // Blockquote
    if (line.startsWith('> ')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].startsWith('> ')) {
        quoteLines.push(lines[i].slice(2));
        i++;
      }
      frag.appendChild(el('blockquote', { class: 'md-quote' }, ...renderInlineNodes(quoteLines.join(' '), opts)));
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*[-*]\s+/, '');
        items.push(el('li', null, ...renderInlineNodes(content, opts)));
        i++;
      }
      frag.appendChild(el('ul', { class: 'md-list' }, ...items));
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const content = lines[i].replace(/^\s*\d+\.\s+/, '');
        items.push(el('li', null, ...renderInlineNodes(content, opts)));
        i++;
      }
      frag.appendChild(el('ol', { class: 'md-list' }, ...items));
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !lines[i].startsWith('> ') &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    frag.appendChild(el('p', { class: 'md-para' }, ...renderInlineNodes(paraLines.join('\n'), opts)));
  }

  return frag;
}
