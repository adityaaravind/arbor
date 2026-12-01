// Search engines, keyword routing and address-bar suggestions. Pure logic: no Electron imports,
// so it can be unit-tested with node:test.

export interface SearchEngine { id: string; name: string; url: string; keyword?: string; builtin?: boolean }

export const BUILTIN_ENGINES: SearchEngine[] = [
  { id: 'duckduckgo', name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s', keyword: 'd', builtin: true },
  { id: 'brave', name: 'Brave Search', url: 'https://search.brave.com/search?q=%s', keyword: 'b', builtin: true },
  { id: 'startpage', name: 'Startpage', url: 'https://www.startpage.com/do/search?q=%s', keyword: 'sp', builtin: true },
  { id: 'google', name: 'Google', url: 'https://www.google.com/search?q=%s', keyword: 'g', builtin: true },
  { id: 'bing', name: 'Bing', url: 'https://www.bing.com/search?q=%s', keyword: 'bi', builtin: true },
  { id: 'ecosia', name: 'Ecosia', url: 'https://www.ecosia.org/search?q=%s', keyword: 'e', builtin: true },
  { id: 'kagi', name: 'Kagi', url: 'https://kagi.com/search?q=%s', keyword: 'k', builtin: true },
  { id: 'wikipedia', name: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Special:Search?search=%s', keyword: 'w', builtin: true },
  { id: 'github', name: 'GitHub', url: 'https://github.com/search?q=%s', keyword: 'gh', builtin: true },
  { id: 'youtube', name: 'YouTube', url: 'https://www.youtube.com/results?search_query=%s', keyword: 'yt', builtin: true },
];

/** Web search engines offered by the new tab picker and its first-run prompt, in display order. Site searches (Wikipedia, GitHub, YouTube) stay keyword-only. */
export const PICKER_ENGINE_IDS = ['google', 'duckduckgo', 'bing', 'brave', 'startpage', 'ecosia', 'kagi'] as const;

/** Monogram colours: an icon-ish mark per engine without shipping anyone's logo. */
const ENGINE_MARK: Record<string, [string, string]> = {
  google: ['G', '#4285f4'], duckduckgo: ['D', '#de5833'], bing: ['B', '#00809d'], brave: ['B', '#fb542b'],
  startpage: ['S', '#6573ff'], ecosia: ['E', '#2f9e6a'], kagi: ['K', '#d4911c'], wikipedia: ['W', '#6b6f78'],
  github: ['G', '#6e5494'], youtube: ['Y', '#e62117'],
};
export function engineMark(e: { id: string; name: string }): [string, string] {
  if (ENGINE_MARK[e.id]) return ENGINE_MARK[e.id]!;
  let h = 0; for (const c of e.id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return [(e.name.trim()[0] ?? '?').toUpperCase(), `hsl(${h} 45% 45%)`];
}

/** What the main process hands the new tab page so it can draw the engine picker. */
export interface NewTabEngines {
  engines: Pick<SearchEngine, 'id' | 'name' | 'url' | 'keyword'>[];
  defaultId: string;
  /** False until the user picks an engine or dismisses the first-run prompt. */
  chosen: boolean;
  /** The organization manages the default engine: show it, but offer no choice. */
  locked: boolean;
}

/** The engines the picker shows: the web engines that exist, plus the current default when it is not one of them. */
export function pickerEngines<T extends { id: string }>(engines: T[], defaultId: string): T[] {
  const out = PICKER_ENGINE_IDS.map(id => engines.find(e => e.id === id)).filter((e): e is T => !!e);
  const cur = engines.find(e => e.id === defaultId);
  if (cur && !out.includes(cur)) out.push(cur);
  return out;
}

/** JSON that is safe inside an HTML <script> element: no "<" can close the element or open a comment. */
export function scriptJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

const KEYWORD_RE = /^[a-z0-9!._-]{1,12}$/i;
const SCHEME_RE = /^(https?|file|arbor|about|chrome|chrome-extension|view-source):/i;
const LOCAL_RE = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/|$)/i;
const HOST_RE = /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i;

/** Keyword match is case-insensitive and ignores a leading "!", so "!gh" and "gh" both mean GitHub. */
const normKeyword = (s: string) => s.replace(/^!/, '').toLowerCase();

/**
 * Validates an engine before it is saved. Returns the message to show, or null when it is fine.
 * Messages name the field they are about ("name", "keyword", else the address) so the UI can place them.
 */
export function validateEngine(e: { name: string; url: string; keyword?: string }, existing: SearchEngine[], editingId?: string): string | null {
  const name = (e.name ?? '').trim();
  if (!name || name.length > 40) return 'Give the engine a name (up to 40 characters).';

  const url = (e.url ?? '').trim();
  const slots = url.split('%s').length - 1;
  if (slots === 0) return 'The address needs a %s where the search terms go.';
  if (slots > 1) return 'The address can have only one %s.';
  let parsed: URL;
  try { parsed = new URL(url.replace('%s', 'test')); } catch { return 'That is not a valid address.'; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'The address must start with http:// or https://.';

  const kw = (e.keyword ?? '').trim();
  if (kw) {
    if (!KEYWORD_RE.test(kw)) return 'Keywords use letters, numbers, and ! . _ - (up to 12 characters).';
    const clash = existing.find(x => x.id !== editingId && x.keyword && normKeyword(x.keyword) === normKeyword(kw));
    if (clash) return `The keyword “${kw}” is already used by ${clash.name}.`;
  }
  return null;
}

/** "<keyword> <query>" or "!<keyword> <query>" for a known engine keyword; null otherwise. */
export function matchKeyword(input: string, engines: SearchEngine[]): { engine: SearchEngine; query: string } | null {
  const m = /^!?(\S+)\s+([\s\S]*\S)$/.exec(input.trim());
  if (!m) return null;
  const want = normKeyword(m[1]!);
  const engine = engines.find(e => e.keyword && normKeyword(e.keyword) === want);
  return engine ? { engine, query: m[2]! } : null;
}

/** Turns a search box entry into a search URL. Keyword routing wins; otherwise the default engine, else DuckDuckGo. */
export function resolveSearch(input: string, engines: SearchEngine[], defaultId: string): { url: string; engine: SearchEngine; query: string } {
  const routed = matchKeyword(input, engines);
  const query = routed ? routed.query : input.trim();
  const engine = routed?.engine ?? engines.find(e => e.id === defaultId) ?? BUILTIN_ENGINES.find(e => e.id === 'duckduckgo')!;
  return { url: engine.url.replace('%s', () => encodeURIComponent(query)), engine, query };
}

/** True when the entry should be treated as an address rather than a search. */
export function looksLikeUrl(s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  return SCHEME_RE.test(t) || LOCAL_RE.test(t) || (!/\s/.test(t) && HOST_RE.test(t));
}

/** The address to load for an entry that looksLikeUrl: known schemes as-is, local hosts over http, the rest over https. */
export function urlFromInput(s: string): string {
  const t = s.trim();
  if (SCHEME_RE.test(t)) return t;
  if (LOCAL_RE.test(t)) return `http://${t}`;
  return `https://${t}`;
}

export interface Suggestion {
  kind: 'tab' | 'history' | 'trail' | 'search' | 'url';
  title: string;
  url: string;
  tabId?: number;
  engine?: string;
  favicon?: string;
}

export interface SuggestItem {
  kind: 'tab' | 'history' | 'trail';
  title: string;
  url: string;
  tabId?: number;
  visits?: number;
  lastVisit?: number;
  favicon?: string;
}

const KIND_RANK = { tab: 0, trail: 1, history: 2 } as const;
const KIND_BOOST = { tab: 30, trail: 15, history: 0 } as const;

/** Host without "www." and the path+query, both lower-case, for matching. */
function bareUrl(u: string): { host: string; rest: string } {
  try {
    const x = new URL(u);
    return { host: x.hostname.replace(/^www\./, '').toLowerCase(), rest: (x.pathname + x.search).toLowerCase() };
  } catch { return { host: '', rest: u.toLowerCase() }; }
}

function dedupeKey(u: string): string {
  try {
    const x = new URL(u);
    x.hash = '';
    let s = x.toString();
    if (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch { return u; }
}

/**
 * Ranks local items (open tabs, history, saved-trail pages) against a query.
 * Matches are case-insensitive on title and on the URL without scheme or www.
 * Score: host prefix > title or word prefix > substring; then boosts for tabs over trails over history,
 * a log of the visit count and recency. One row per URL, keeping the best kind (tab over trail over history).
 */
export function rankSuggestions(query: string, items: SuggestItem[], limit = 6, now = Date.now()): Suggestion[] {
  const q = query.trim().toLowerCase();
  if (!q || limit <= 0) return [];
  const tokens = q.split(/\s+/);
  const best = new Map<string, { s: number; rank: number; item: SuggestItem }>();

  for (const it of items) {
    const title = (it.title || '').toLowerCase();
    const { host, rest } = bareUrl(it.url);
    const hay = `${title} ${host}${rest}`;
    if (!tokens.every(t => hay.includes(t))) continue;

    const words = title.split(/[^\p{L}\p{N}]+/u);
    let match: number;
    if (host.startsWith(q)) match = 100;
    else if (title.startsWith(q) || words.some(w => w.startsWith(q))) match = 60;
    else if (hay.includes(q)) match = 30;
    else match = 15;   // every word matches, but not as one phrase

    const visits = it.visits ? Math.log2(1 + it.visits) * 4 : 0;
    const ageDays = it.lastVisit ? Math.max(0, (now - it.lastVisit) / 864e5) : 365;
    const recency = 10 * Math.exp(-ageDays / 14);
    const score = match + KIND_BOOST[it.kind] + visits + recency;

    const key = dedupeKey(it.url);
    const rank = KIND_RANK[it.kind];
    const cur = best.get(key);
    if (!cur || rank < cur.rank || (rank === cur.rank && score > cur.s)) best.set(key, { s: score, rank, item: it });
  }

  return [...best.values()]
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map(({ item }) => ({ kind: item.kind, title: item.title || item.url, url: item.url, tabId: item.tabId, favicon: item.favicon }));
}
