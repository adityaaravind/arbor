// Pure helpers for the Trail Graph's tools: path finder, focus neighbourhood and the saved layout.
// No DOM or Electron imports, so they can be unit-tested with node:test.

export interface Link { from: string; to: string }

/** Undirected adjacency lists. Self-links are ignored. */
function adjacency(links: Iterable<Link>): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  const add = (a: string, b: string) => { const l = adj.get(a); if (l) l.push(b); else adj.set(a, [b]); };
  for (const l of links) { if (l.from === l.to) continue; add(l.from, l.to); add(l.to, l.from); }
  return adj;
}

/**
 * Shortest path between two nodes, treating links as undirected (BFS).
 * Returns the node ids from `from` to `to` inclusive, or null when there is no path of at most `maxHops` links.
 * Ties go to the neighbour seen first, so the result is stable for the same input.
 */
export function shortestPath(from: string, to: string, links: Iterable<Link>, maxHops = 6): string[] | null {
  if (from === to) return [from];
  if (maxHops < 1) return null;
  const adj = adjacency(links);
  if (!adj.has(from) || !adj.has(to)) return null;
  const prev = new Map<string, string>([[from, from]]);
  let frontier = [from];
  for (let depth = 1; depth <= maxHops && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const m of adj.get(id) ?? []) {
        if (prev.has(m)) continue;
        prev.set(m, id);
        if (m === to) {
          const path = [to];
          for (let c = to; c !== from;) { c = prev.get(c)!; path.push(c); }
          return path.reverse();
        }
        next.push(m);
      }
    }
    frontier = next;
  }
  return null;
}

/** Every node within `hops` links of `center` (undirected), the centre included. */
export function neighbourhood(center: string, links: Iterable<Link>, hops: number): Set<string> {
  const adj = adjacency(links);
  const seen = new Set<string>([center]);
  let frontier = [center];
  for (let d = 0; d < hops && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) for (const m of adj.get(id) ?? []) if (!seen.has(m)) { seen.add(m); next.push(m); }
    frontier = next;
  }
  return seen;
}

// ───────────────────────────── saved layout ─────────────────────────────

export interface LayoutEntry { x: number; y: number; pinned?: boolean }
/** Node positions keyed by graph node id (the trail's node id, or `hub:<host>` for site hubs). */
export type LayoutMap = Record<string, LayoutEntry>;

/** Enough for the trail's 3000 pages plus their site hubs. */
export const MAX_LAYOUT = 5000;
const MAX_COORD = 1e6;
const round = (v: number) => Math.round(v * 10) / 10;

/** Builds a layout from live node positions. Coordinates are rounded to 0.1; non-finite positions are skipped. */
export function toLayout(nodes: Iterable<{ id: string; x: number; y: number; pinned?: boolean }>): LayoutMap {
  const out: [string, LayoutEntry][] = [];
  for (const n of nodes) {
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) continue;
    const e: LayoutEntry = { x: round(n.x), y: round(n.y) };
    if (n.pinned) e.pinned = true;
    out.push([n.id, e]);
  }
  return Object.fromEntries(out);
}

/**
 * Validates a layout read from disk or received over IPC: drops malformed entries, clamps coordinates,
 * and keeps at most `max` entries. Never throws.
 */
export function sanitizeLayout(raw: unknown, max = MAX_LAYOUT): LayoutMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: [string, LayoutEntry][] = [];
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (out.length >= max) break;
    if (!id || id.length > 4096 || !v || typeof v !== 'object') continue;
    const { x, y, pinned } = v as Record<string, unknown>;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const e: LayoutEntry = { x: round(Math.max(-MAX_COORD, Math.min(MAX_COORD, x))), y: round(Math.max(-MAX_COORD, Math.min(MAX_COORD, y))) };
    if (pinned === true) e.pinned = true;
    out.push([id, e]);
  }
  return Object.fromEntries(out);
}

/** Applies a patch on top of a saved layout. Patch entries win; old entries are dropped first when over `max`. */
export function mergeLayout(base: LayoutMap, patch: LayoutMap, max = MAX_LAYOUT): LayoutMap {
  const keep = Object.entries(base).filter(([id]) => !Object.hasOwn(patch, id));
  const fresh = Object.entries(patch);
  const room = Math.max(0, max - fresh.length);
  return Object.fromEntries([...keep.slice(Math.max(0, keep.length - room)), ...fresh.slice(0, max)]);
}
