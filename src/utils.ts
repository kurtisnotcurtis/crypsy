/**
 * Shared DOM, text escaping, and formatting utilities for Crypsy.
 */

export const APP_VERSION =
  typeof __CRYPSY_VERSION__ === 'string' && __CRYPSY_VERSION__.length > 0
    ? __CRYPSY_VERSION__
    : 'dev';

export function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  const rand =
    Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  return `${prefix}-${Date.now()}-${rand}`;
}

export function normalizeTag(raw: string): string {
  return String(raw).trim().toLowerCase().replace(/^#/, '');
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element: #${id}`);
  }
  return el as T;
}

export function escapeHtml(str: unknown): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function highlightText(text: string, query: string): string {
  const raw = String(text);
  if (!query || !query.trim()) return escapeHtml(raw);
  const cleanQ = query.trim().replace(/^#/, '');
  if (!cleanQ) return escapeHtml(raw);
  const escapedRegex = cleanQ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escapedRegex, 'gi');
  let out = '';
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      out += escapeHtml(raw.slice(lastIdx, match.index));
    }
    out += `<mark class="search-highlight">${escapeHtml(match[0])}</mark>`;
    lastIdx = regex.lastIndex;
    if (match[0].length === 0) break;
  }
  if (lastIdx < raw.length) {
    out += escapeHtml(raw.slice(lastIdx));
  }
  return out;
}

export function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRelativeTime(ms: number): string {
  if (!ms) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return formatTimestamp(ms);
}

export function autoResizeTextarea(textarea: HTMLTextAreaElement, minHeight = 32): void {
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.max(textarea.scrollHeight, minHeight)}px`;
}

export function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return true;
  }
  return el instanceof HTMLElement && el.isContentEditable;
}

export const MAX_SAFE_URL_LENGTH = 8_192;

/**
 * Validates and canonicalizes an HTTP(S) URL.
 * Rejects control characters and non-HTTP(S) schemes, and returns `parsed.href`
 * so malformed tricks like `https:\\host\x.png` or scheme tabs cannot bypass
 * downstream Strict Media Privacy gates.
 */
export function normalizeSafeHttpUrl(
  raw: unknown,
  maxLen = MAX_SAFE_URL_LENGTH
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function createAsyncQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };
}

export function downloadBlobFile(content: BlobPart, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function isSafeDataImageUrl(url: string): boolean {
  return /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);base64,[A-Za-z0-9+/=]+$/i.test(
    String(url).trim()
  );
}

/**
 * Conservatively identifies strings that look like external HTTP(S) URLs for
 * Strict Media Privacy blocking. Both the `/^https?:/i` prefix check and the
 * `new URL(trimmed)` fallback are intentional so malformed schemes (e.g.
 * `https:\\evil.example`) and WHATWG tab/newline-obfuscated URLs (e.g.
 * `ht\ttps://evil.example`) are blocked.
 */
export function isExternalHttpUrl(url: string): boolean {
  const trimmed = String(url).trim();
  if (!trimmed) return false;
  if (/^https?:/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
