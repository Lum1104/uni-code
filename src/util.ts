import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Normalize any timestamp an agent writes (ISO string, epoch s/ms) to ISO 8601 UTC. */
export function toIso(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = new Date(v > 1e12 ? v : v * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

const gitRootCache = new Map<string, string | null>();

/** Walk up from `dir` looking for a `.git` entry. Cached; tolerates paths that no longer exist. */
export function findGitRoot(dir: string): string | null {
  const hit = gitRootCache.get(dir);
  if (hit !== undefined) return hit;
  const chain: string[] = [];
  let cur = dir;
  let found: string | null = null;
  for (;;) {
    const cached = gitRootCache.get(cur);
    if (cached !== undefined) {
      found = cached;
      break;
    }
    chain.push(cur);
    if (existsSync(join(cur, '.git'))) {
      found = cur;
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const d of chain) gitRootCache.set(d, found);
  return found;
}

/**
 * docs/SPEC.md §4: the canonical project identity. Git root of the cwd when
 * resolvable (re-unifies flattened paths, hashes, and opaque ids across
 * agents), otherwise the cwd itself.
 */
export function projectKeyFor(cwd: string | null | undefined): string | null {
  if (!cwd || typeof cwd !== 'string') return null;
  const abs = resolve(cwd);
  return findGitRoot(abs) ?? abs;
}

/** Per-event text cap: keeps whole-file tool payloads from bloating the FTS index. */
export const TEXT_CAP = 20_000;

export function capText(s: string | null | undefined): string | null {
  if (s == null) return null;
  const t = String(s);
  if (t.length === 0) return null;
  return t.length > TEXT_CAP ? t.slice(0, TEXT_CAP) : t;
}

export function safeStringify(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Pull plain text out of an Anthropic-style content value: string | [{type:'text',text}, …]. */
export function extractTextBlocks(content: unknown): string | null {
  if (content == null) return null;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (b && typeof b === 'object') {
        const blk = b as Record<string, unknown>;
        if (typeof blk.text === 'string') parts.push(blk.text);
        else if (typeof blk.thinking === 'string') parts.push(blk.thinking);
      } else if (typeof b === 'string') {
        parts.push(b);
      }
    }
    return parts.length ? parts.join('\n') : null;
  }
  return null;
}

export function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/* ---------- CJK search support (fts transform: cjk-bigram-v1) ---------- */

/** Contiguous runs of characters from scripts written without word separators. */
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const CJK_ANY = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function hasCjk(s: string): boolean {
  return CJK_ANY.test(s);
}

/** Overlapping character bigrams, code-point safe: 隔离机制 → [隔离, 离机, 机制]. */
export function cjkBigrams(run: string): string[] {
  const chars = [...run];
  if (chars.length <= 2) return [chars.join('')];
  const out: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) out.push(chars[i]! + chars[i + 1]!);
  return out;
}

/**
 * FTS projection: unicode61 cannot segment CJK, so each CJK run is indexed as
 * its overlapping bigrams (non-CJK text is untouched). Queries go through the
 * symmetric transform in buildMatchQuery, giving exact-substring semantics for
 * CJK terms of ≥2 characters.
 */
export function indexableText(text: string): string {
  return text.replace(CJK_RUN, (run) => ` ${cjkBigrams(run).join(' ')} `);
}

const PLAIN_TOKEN = /^[A-Za-z0-9_]+$/;

function asciiTerm(seg: string): string {
  if (!seg) return '';
  return PLAIN_TOKEN.test(seg) ? seg : `"${seg.replaceAll('"', '""')}"`;
}

/** Build an FTS5 MATCH expression mirroring the CJK-bigram projection. */
export function buildMatchQuery(q: string): string {
  if (q.includes('"')) return q; // explicit FTS5 syntax passes through untouched
  const parts: string[] = [];
  for (const term of q.split(/\s+/).filter(Boolean)) {
    let last = 0;
    for (const m of term.matchAll(CJK_RUN)) {
      if (m.index > last) parts.push(asciiTerm(term.slice(last, m.index)));
      const run = m[0];
      // 1-char CJK terms only exist inside bigrams — approximate with a prefix query.
      parts.push([...run].length === 1 ? `"${run}"*` : `"${cjkBigrams(run).join(' ')}"`);
      last = m.index + run.length;
    }
    if (last < term.length) parts.push(asciiTerm(term.slice(last)));
  }
  return parts.filter(Boolean).join(' ');
}

/** Human-visible query terms (CJK runs kept whole + ASCII words) for highlighting. */
export function queryTerms(q: string): string[] {
  const terms: string[] = [];
  for (const term of q.replaceAll('"', ' ').split(/\s+/).filter(Boolean)) {
    let last = 0;
    for (const m of term.matchAll(CJK_RUN)) {
      if (m.index > last) terms.push(term.slice(last, m.index));
      terms.push(m[0]);
      last = m.index + m[0].length;
    }
    if (last < term.length) terms.push(term.slice(last));
  }
  return terms.filter((t) => t.length >= 2 || CJK_ANY.test(t));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Highlighted excerpt around the first occurrence of any term (used for CJK hits, where FTS snippets would show bigram soup). */
export function excerpt(text: string, terms: string[], width = 170): string {
  const clean = oneLine(text);
  const lower = clean.toLowerCase();
  let first = -1;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (first < 0 || i < first)) first = i;
  }
  const start = first < 0 ? 0 : Math.max(0, first - Math.floor(width / 4));
  let win = clean.slice(start, start + width);
  for (const t of terms) {
    win = win.replace(new RegExp(escapeRegExp(t), 'gi'), '«$&»');
  }
  return `${start > 0 ? '…' : ''}${win}${start + width < clean.length ? '…' : ''}`;
}

export function truncate(s: string, n: number): string {
  const t = oneLine(s);
  return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t;
}
