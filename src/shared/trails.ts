// Pure helpers for Saved Trails. No Electron imports, so they can be unit-tested with node:test.

export interface TNode {
  id: string; url: string; title: string; host: string; favicon?: string;
  spaceId: string; visits: number; first: number; last: number;
}
export interface TEdge { from: string; to: string; kind: 'nav' | 'open'; count: number; last: number }
export interface SavedTrail { id: string; name: string; createdAt: number; rootId: string; nodes: TNode[]; edges: TEdge[] }

/**
 * Everything reachable from rootId by following edges from→to (outgoing only).
 * BFS, each node once, stopped after `limit` nodes. Root comes first.
 */
export function subtree(rootId: string, nodes: TNode[], edges: TEdge[], limit = 200): { nodes: TNode[]; edges: TEdge[] } {
  const byId = new Map(nodes.map(n => [n.id, n] as const));
  if (!byId.has(rootId)) return { nodes: [], edges: [] };

  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e.to);
  }

  const order: string[] = [];
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  for (let i = 0; i < queue.length && order.length < limit; i++) {
    const id = queue[i];
    order.push(id);
    for (const next of out.get(id) ?? []) {
      if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }

  const picked = new Set(order);
  return {
    nodes: order.map(id => byId.get(id)!),
    edges: edges.filter(e => picked.has(e.from) && picked.has(e.to)),
  };
}

/** Escapes a page title for use inside a Markdown link label. */
function linkText(title: string): string {
  return title.replace(/\s+/g, ' ').replace(/([[\]])/g, '\\$1');
}

/** Markdown outline of a saved trail: a nested list rooted at the trail's root page. */
export function trailToMarkdown(t: SavedTrail): string {
  const byId = new Map(t.nodes.map(n => [n.id, n] as const));
  const kids = new Map<string, string[]>();
  for (const e of t.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    (kids.get(e.from) ?? kids.set(e.from, []).get(e.from)!).push(e.to);
  }

  const lines: string[] = [];
  const seen = new Set<string>();
  const item = (id: string, depth: number) => {
    const n = byId.get(id)!;
    lines.push(`${'  '.repeat(depth)}- [${linkText(n.title || n.url)}](${n.url})`);
  };
  const walk = (id: string, depth: number) => {
    seen.add(id);
    item(id, depth);
    const children = (kids.get(id) ?? [])
      .filter(c => !seen.has(c))
      .sort((a, b) => byId.get(a)!.first - byId.get(b)!.first);
    for (const c of children) if (!seen.has(c)) walk(c, depth + 1);
  };
  if (byId.has(t.rootId)) walk(t.rootId, 0);
  for (const n of t.nodes) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    item(n.id, 0);
  }

  const day = new Date(t.createdAt).toISOString().slice(0, 10);
  const name = t.name.replace(/[\r\n]+/g, ' ');
  return `# ${name}\n\n> Saved from Arbor on ${day} · ${t.nodes.length} pages\n\n${lines.join('\n')}\n`;
}

/** JSON export of a saved trail: the full trail (name, timestamps, nodes, edges) as pretty-printed JSON. */
export function trailToJSON(t: SavedTrail): string {
  return JSON.stringify({
    name: t.name,
    createdAt: new Date(t.createdAt).toISOString(),
    rootId: t.rootId,
    nodes: t.nodes,
    edges: t.edges,
  }, null, 2) + '\n';
}

/** File-name friendly version of a trail name. */
export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'trail';
}
