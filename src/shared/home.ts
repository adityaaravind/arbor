// What the new tab homepage shows below the search box: top sites, recent pages and bookmarks, all built from
// the trail and the bookmark list on this device. Pure, so it can be unit-tested with node:test.

export interface HomeNode { url: string; title: string; host: string; favicon?: string; visits: number; last: number }
export interface HomeBookmark { url: string; title: string; added: number }

/** One link on the homepage. `icon` is a URL the page may load (see `iconUrl`), absent when there is none. */
export interface HomeLink { url: string; title: string; host: string; icon?: string }
export interface NewTabHome { top: HomeLink[]; recent: HomeLink[]; bookmarks: HomeLink[] }

/** "www.github.com" and "github.com" are the same site on the homepage. */
export const siteHost = (host: string) => host.replace(/^www\./i, '').toLowerCase();

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return ''; } };
const isWeb = (url: string) => /^https?:\/\//i.test(url);

/**
 * Picks the homepage lists.
 * - top: one tile per site, ranked by total visits across the site's pages; the tile opens the site's most-visited page.
 * - recent: the most recently visited pages that are not already a top-site tile.
 * - bookmarks: the newest bookmarks.
 * `icon` maps a page's stored favicon to a URL the page is allowed to load, or undefined to drop it.
 */
export function homeData(
  nodes: HomeNode[], bookmarks: HomeBookmark[], icon: (favicon?: string) => string | undefined,
  limits = { top: 8, recent: 5, bookmarks: 6 },
): NewTabHome {
  const sites = new Map<string, { visits: number; best: HomeNode; favicon?: string }>();
  for (const n of nodes) {
    if (!isWeb(n.url) || !n.host) continue;
    const key = siteHost(n.host);
    const s = sites.get(key);
    if (!s) { sites.set(key, { visits: n.visits, best: n, favicon: n.favicon }); continue; }
    s.visits += n.visits;
    if (n.visits > s.best.visits || (n.visits === s.best.visits && n.last > s.best.last)) s.best = n;
    s.favicon ??= n.favicon;
  }
  const favBySite = new Map([...sites].map(([k, s]) => [k, s.favicon] as const));

  const top = [...sites.entries()]
    .sort((a, b) => b[1].visits - a[1].visits || b[1].best.last - a[1].best.last)
    .slice(0, limits.top)
    .map(([key, s]) => ({ url: s.best.url, title: s.best.title || key, host: key, icon: icon(s.best.favicon ?? s.favicon) }));

  const shown = new Set(top.map(t => t.url));
  const recent = nodes
    .filter(n => isWeb(n.url) && !shown.has(n.url))
    .sort((a, b) => b.last - a.last)
    .slice(0, limits.recent)
    .map(n => ({ url: n.url, title: n.title || n.url, host: siteHost(n.host), icon: icon(n.favicon ?? favBySite.get(siteHost(n.host))) }));

  const marks = bookmarks
    .filter(b => isWeb(b.url))
    .sort((a, b) => b.added - a.added)
    .slice(0, limits.bookmarks)
    .map(b => { const host = siteHost(hostOf(b.url)); return { url: b.url, title: b.title || b.url, host, icon: icon(favBySite.get(host)) }; });

  return { top, recent, bookmarks: marks };
}

/** The favicon address the new tab page loads: http(s) icons go through the arbor://pages/favicon proxy, image data URLs pass as-is. */
export function iconUrl(favicon?: string): string | undefined {
  if (!favicon) return undefined;
  if (/^data:image\//i.test(favicon)) return favicon.length <= 64_000 ? favicon : undefined;
  if (/^https?:\/\//i.test(favicon)) return `arbor://pages/favicon?u=${encodeURIComponent(favicon)}`;
  return undefined;
}
