// Importing bookmarks and history from other browsers: the pure parts. No Electron or Node imports, so the
// parsers, the time conversions and the merge rules can be unit-tested with node:test and shared with the UI.
//
// Only bookmarks and browsing history are ever read. Passwords, cookies, autofill, payment data, sessions and
// extension storage are never opened: the importer only knows the three files named in IMPORT_FILES.

export type BrowserId = 'chrome' | 'chromium' | 'brave' | 'edge' | 'vivaldi' | 'firefox';
export type BrowserFamily = 'chromium' | 'firefox';

export const IMPORT_BROWSERS: readonly { id: BrowserId; name: string; family: BrowserFamily }[] = [
  { id: 'chrome', name: 'Google Chrome', family: 'chromium' },
  { id: 'chromium', name: 'Chromium', family: 'chromium' },
  { id: 'brave', name: 'Brave', family: 'chromium' },
  { id: 'edge', name: 'Microsoft Edge', family: 'chromium' },
  { id: 'vivaldi', name: 'Vivaldi', family: 'chromium' },
  { id: 'firefox', name: 'Firefox', family: 'firefox' },
];

/** The only files the importer reads, per browser family. Everything else in a profile is left alone. */
export const IMPORT_FILES = {
  chromium: { bookmarks: 'Bookmarks', history: 'History' },
  firefox: { bookmarks: 'places.sqlite', history: 'places.sqlite' },
} as const;

/** Most recent history entries taken per browser. The Trail Graph keeps up to 3,000 pages in all. */
export const HISTORY_IMPORT_LIMIT = 2500;

export interface ImportedBookmark { url: string; title: string; folder: string; added?: number }
export interface ImportedPage { url: string; title: string; visits: number; lastVisit: number }

/** What the UI shows for a browser found on this machine (no file paths). */
export interface DetectedBrowser {
  id: BrowserId; name: string;
  bookmarks: boolean; history: boolean;
  /** Why something is missing, in plain words. */
  note?: string;
}
export interface ImportSelection { id: BrowserId; bookmarks: boolean; history: boolean }
export interface ImportResult {
  id: BrowserId; name: string;
  bookmarks?: { added: number; existing: number };
  history?: { added: number; existing: number };
  errors: string[];
}
export type ImportPhase = 'copying' | 'bookmarks' | 'history' | 'saving' | 'done' | 'error';
export interface ImportProgress { id: BrowserId; phase: ImportPhase; done: number; total: number }

// ───────────────────────────── time ─────────────────────────────
/** Milliseconds between 1601-01-01 (the WebKit/Windows FILETIME epoch) and 1970-01-01. */
export const WEBKIT_EPOCH_OFFSET_MS = 11_644_473_600_000;

/** Chromium stores times as microseconds since 1601-01-01 UTC. Returns Unix milliseconds, or undefined for 0 / junk. */
export function webkitToUnixMs(v: number | string | bigint | null | undefined): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  // Today's values (~1.3e16) are past 2^53, so whole milliseconds are taken first, in BigInt when possible.
  let ms: number;
  if (typeof v === 'bigint') ms = Number(v / 1000n);
  else if (typeof v === 'string' && /^\d+$/.test(v)) ms = Number(BigInt(v) / 1000n);
  else { const micros = Number(v); if (!Number.isFinite(micros)) return undefined; ms = Math.floor(micros / 1000); }
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  ms -= WEBKIT_EPOCH_OFFSET_MS;
  return ms > 0 ? ms : undefined;
}

/** Firefox stores times as microseconds since the Unix epoch. */
export function prtimeToUnixMs(v: number | string | bigint | null | undefined): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const micros = Number(v);
  if (!Number.isFinite(micros) || micros <= 0) return undefined;
  return Math.floor(micros / 1000);
}

// ───────────────────────────── urls ─────────────────────────────
/** Only ordinary web pages are imported: no javascript: bookmarklets, chrome://, file:, place: or data: URLs. */
export function isImportableUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 4096) return false;
  try { const u = new URL(raw); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}

const cleanTitle = (t: unknown, url: string): string => {
  const s = typeof t === 'string' ? t.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return s || url;
};

// ───────────────────────────── Chromium ─────────────────────────────
interface ChromiumNode { type?: string; name?: string; url?: string; date_added?: string; children?: ChromiumNode[] }
const CHROMIUM_ROOT_NAMES: Record<string, string> = { bookmark_bar: 'Bookmarks bar', other: 'Other bookmarks', synced: 'Mobile bookmarks' };

/** Parses Chromium's "Bookmarks" JSON (Chrome, Chromium, Brave, Edge, Vivaldi). Folders become a "A / B" path. */
export function parseChromiumBookmarks(json: unknown): ImportedBookmark[] {
  const roots = (json as { roots?: Record<string, ChromiumNode> } | null)?.roots;
  if (!roots || typeof roots !== 'object') throw new Error('Not a Chromium bookmarks file');
  const out: ImportedBookmark[] = [];
  const walk = (n: ChromiumNode, folder: string, depth: number) => {
    if (!n || typeof n !== 'object' || depth > 64) return;
    if (n.type === 'url') {
      if (!isImportableUrl(n.url)) return;
      out.push({ url: n.url, title: cleanTitle(n.name, n.url), folder, ...(webkitToUnixMs(n.date_added) ? { added: webkitToUnixMs(n.date_added) } : {}) });
      return;
    }
    if (!Array.isArray(n.children)) return;
    const name = typeof n.name === 'string' ? n.name.trim() : '';
    const next = depth === 0 ? folder : name ? (folder ? `${folder} / ${name}` : name) : folder;
    for (const c of n.children) walk(c, next, depth + 1);
  };
  for (const [key, root] of Object.entries(roots)) {
    if (!root || typeof root !== 'object' || !Array.isArray(root.children)) continue;   // skips sync_transaction_version etc.
    walk(root, CHROMIUM_ROOT_NAMES[key] ?? (root.name || key), 0);
  }
  return out;
}

/** Rows from Chromium's History `urls` table (url, title, visit_count, last_visit_time). */
export function chromiumHistoryRows(rows: { url?: unknown; title?: unknown; visit_count?: unknown; last_visit_time?: unknown }[]): ImportedPage[] {
  const out: ImportedPage[] = [];
  for (const r of rows) {
    if (!isImportableUrl(r.url)) continue;
    const last = webkitToUnixMs(r.last_visit_time as number);
    if (!last) continue;
    out.push({ url: r.url, title: cleanTitle(r.title, r.url), visits: Math.max(1, Number(r.visit_count) || 1), lastVisit: last });
  }
  return out;
}

// ───────────────────────────── Firefox ─────────────────────────────
/** Rows from moz_places (url, title, visit_count, last_visit_date). */
export function firefoxHistoryRows(rows: { url?: unknown; title?: unknown; visit_count?: unknown; last_visit_date?: unknown }[]): ImportedPage[] {
  const out: ImportedPage[] = [];
  for (const r of rows) {
    if (!isImportableUrl(r.url)) continue;
    const last = prtimeToUnixMs(r.last_visit_date as number);
    if (!last) continue;
    out.push({ url: r.url, title: cleanTitle(r.title, r.url), visits: Math.max(1, Number(r.visit_count) || 1), lastVisit: last });
  }
  return out;
}

export interface FirefoxBookmarkRow { id: number; type: number; parent: number; title: string | null; guid?: string | null; dateAdded?: number | null; url?: string | null }
const FIREFOX_ROOTS: Record<string, string> = {
  'toolbar_____': 'Bookmarks toolbar', 'menu________': 'Bookmarks menu', 'unfiled_____': 'Other bookmarks', 'mobile______': 'Mobile bookmarks',
};

/**
 * Builds bookmarks from moz_bookmarks joined with moz_places (type 1 = bookmark, 2 = folder).
 * Tags live under their own root in places.sqlite and are not bookmarks, so that subtree is skipped.
 */
export function parseFirefoxBookmarks(rows: FirefoxBookmarkRow[]): ImportedBookmark[] {
  const byId = new Map(rows.map(r => [Number(r.id), r] as const));
  const pathCache = new Map<number, string | null>();
  /** Folder path of a folder id; null when the folder sits under the tags root (or is unreachable). */
  const folderPath = (id: number, depth = 0): string | null => {
    if (pathCache.has(id)) return pathCache.get(id)!;
    const f = byId.get(id);
    let res: string | null;
    if (!f || depth > 64) res = null;
    else if (f.guid === 'tags________') res = null;
    else if (f.guid === 'root________' || Number(f.parent) === 0 || Number(f.parent) === id) res = '';
    else if (f.guid && FIREFOX_ROOTS[f.guid]) res = FIREFOX_ROOTS[f.guid]!;
    else {
      const up = folderPath(Number(f.parent), depth + 1);
      res = up === null ? null : [up, (f.title ?? '').trim()].filter(Boolean).join(' / ');
    }
    pathCache.set(id, res);
    return res;
  };
  const out: ImportedBookmark[] = [];
  for (const r of rows) {
    if (Number(r.type) !== 1 || !isImportableUrl(r.url)) continue;
    const folder = folderPath(Number(r.parent));
    if (folder === null) continue;
    const added = prtimeToUnixMs(r.dateAdded ?? undefined);
    out.push({ url: r.url, title: cleanTitle(r.title, r.url), folder, ...(added ? { added } : {}) });
  }
  return out;
}

/** profiles.ini as sections of key=value pairs. */
export function parseIni(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let cur: Record<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { cur = out[sec[1]!.trim()] ??= {}; continue; }
    const eq = line.indexOf('=');
    if (cur && eq > 0) cur[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * The default Firefox profile named by profiles.ini: the profile an install section ([Install…]) points at,
 * else the [Profile…] marked Default=1, else the only profile. Path is as written (forward slashes when relative).
 */
export function firefoxDefaultProfile(iniText: string): { path: string; relative: boolean } | null {
  const ini = parseIni(iniText);
  const profiles = Object.entries(ini).filter(([k, v]) => /^Profile\d+$/i.test(k) && v.Path);
  const relOf = (p: string) => profiles.find(([, v]) => v.Path === p)?.[1].IsRelative;
  const install = Object.entries(ini).find(([k, v]) => /^Install/i.test(k) && v.Default);
  if (install) {
    const p = install[1].Default!;
    // Install paths are relative unless they look absolute; a matching [Profile] says for sure.
    const rel = relOf(p);
    return { path: p, relative: rel !== undefined ? rel === '1' : !/^([a-z]:[\\/]|\/)/i.test(p) };
  }
  const def = profiles.find(([, v]) => v.Default === '1') ?? (profiles.length === 1 ? profiles[0] : undefined);
  if (!def) return null;
  return { path: def[1].Path!, relative: def[1].IsRelative !== '0' };
}

// ───────────────────────────── merge (idempotent) ─────────────────────────────
/** The fields of a trail node the history merge touches. */
export interface MergeNode {
  id: string; url: string; title: string; host: string; favicon?: string;
  spaceId: string; visits: number; first: number; last: number;
}

/**
 * Adds imported pages to trail nodes in place. Re-importing changes nothing: existing nodes only take the max of
 * visits and last, the min of first, and a title when they had none. `normalize` is the trail's node id function.
 */
export function mergeHistory(nodes: Record<string, MergeNode>, pages: ImportedPage[], spaceId: string, normalize: (url: string) => string | null): { added: string[]; existing: number } {
  const added: string[] = [];
  const fresh = new Set<string>();
  let existing = 0;
  for (const p of pages) {
    const id = normalize(p.url);
    if (!id) continue;
    const n = nodes[id];
    if (n) {
      if (!fresh.has(id)) existing++;
      n.visits = Math.max(n.visits, p.visits);
      n.last = Math.max(n.last, p.lastVisit);
      n.first = Math.min(n.first, p.lastVisit);
      if (!n.title || n.title === n.url) n.title = p.title;
      continue;
    }
    let host = '';
    try { host = new URL(id).host; } catch { continue; }
    nodes[id] = { id, url: id, title: p.title || id, host, spaceId, visits: p.visits, first: p.lastVisit, last: p.lastVisit };
    added.push(id); fresh.add(id);
  }
  return { added, existing };
}

export interface Bookmark { id: string; url: string; title: string; folder: string; added: number; source?: string }

/** Adds bookmarks whose URL is not bookmarked yet (by normalized URL), so importing twice adds nothing the second time. */
export function mergeBookmarks(list: Bookmark[], incoming: ImportedBookmark[], source: string, normalize: (url: string) => string | null, now = Date.now()): { added: number; existing: number } {
  const have = new Set(list.map(b => normalize(b.url) ?? b.url));
  let added = 0, existing = 0;
  for (const b of incoming) {
    const key = normalize(b.url);
    if (!key) continue;
    if (have.has(key)) { existing++; continue; }
    have.add(key);
    list.push({ id: `bm-${now.toString(36)}-${list.length.toString(36)}`, url: b.url, title: b.title, folder: b.folder, added: b.added ?? now, source });
    added++;
  }
  return { added, existing };
}

// ───────────────────────────── words ─────────────────────────────
const n = (x: number) => x.toLocaleString('en-US');
const plural = (x: number, one: string, many: string) => `${n(x)} ${x === 1 ? one : many}`;

/** "Imported 412 bookmarks and 1,850 history entries from Chrome", plus what was already there. */
export function importSummary(r: ImportResult): string {
  const short = r.name.replace(/^(Google|Microsoft) /, '');
  const parts: string[] = [];
  if (r.bookmarks) parts.push(plural(r.bookmarks.added, 'bookmark', 'bookmarks'));
  if (r.history) parts.push(plural(r.history.added, 'history entry', 'history entries'));
  if (!parts.length) return r.errors.length ? `Nothing was imported from ${short}.` : `Nothing selected from ${short}.`;
  let s = `Imported ${parts.join(' and ')} from ${short}`;
  const already = (r.bookmarks?.existing ?? 0) + (r.history?.existing ?? 0);
  if (already) s += ` (${n(already)} already in Arbor)`;
  return `${s}.`;
}
