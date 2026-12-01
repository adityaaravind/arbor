import { JsonStore } from './store';
import { nodeId } from '../shared/trails';
import { mergeHistory, type ImportedPage } from '../shared/import';

export { nodeId };

export interface TrailNode {
  id: string; url: string; title: string; host: string; favicon?: string;
  spaceId: string; visits: number; first: number; last: number;
}
export interface TrailEdge { from: string; to: string; kind: 'nav' | 'open'; count: number; last: number }

const MAX_NODES = 3000;

/**
 * The Trail Graph: every page is a node, every "came from" is an edge.
 * Same-tab navigations are `nav` edges; links opened in new tabs are `open` edges.
 * Revisiting a URL reuses its node, so the tree grows into a real graph.
 */
export class TrailStore {
  private store = new JsonStore<{ nodes: Record<string, TrailNode>; edges: Record<string, TrailEdge> }>(
    'trails', { nodes: {}, edges: {} });
  readonly sessionStart = Date.now();

  visit(url: string, title: string, spaceId: string, from?: string, kind: 'nav' | 'open' = 'nav'): string | null {
    const id = nodeId(url);
    if (!id) return null;
    const now = Date.now();
    const { nodes, edges } = this.store.data;
    const n = nodes[id];
    if (n) { n.visits++; n.last = now; n.spaceId = spaceId; if (title) n.title = title; }
    else nodes[id] = { id, url: id, title: title || id, host: new URL(id).host, spaceId, visits: 1, first: now, last: now };

    const fromId = from ? nodeId(from) : null;
    if (fromId && fromId !== id && nodes[fromId]) {
      const key = `${fromId}\n${id}`;
      const e = edges[key];
      if (e) { e.count++; e.last = now; } else edges[key] = { from: fromId, to: id, kind, count: 1, last: now };
    }
    this.prune();
    this.store.save();
    return id;
  }

  update(url: string, patch: Partial<Pick<TrailNode, 'title' | 'favicon'>>): void {
    const id = nodeId(url);
    const n = id && this.store.data.nodes[id];
    if (!n) return;
    Object.assign(n, patch);
    this.store.save();
  }

  snapshot() {
    return { nodes: Object.values(this.store.data.nodes), edges: Object.values(this.store.data.edges), sessionStart: this.sessionStart };
  }

  search(q: string, limit = 8): TrailNode[] {
    const s = q.toLowerCase();
    return Object.values(this.store.data.nodes)
      .filter(n => n.title.toLowerCase().includes(s) || n.url.toLowerCase().includes(s))
      .sort((a, b) => b.visits * 2 + b.last / 1e11 - (a.visits * 2 + a.last / 1e11))
      .slice(0, limit);
  }

  /**
   * Adds pages imported from another browser as trail nodes (no edges: other browsers don't record "came from"
   * reliably). Merged in batches with a yield between them so the main process stays responsive. Idempotent.
   * Returns how many new pages are in the trail after pruning, and how many were already there.
   */
  async importPages(pages: ImportedPage[], spaceId: string, onBatch?: (done: number) => void, batch = 400): Promise<{ added: number; existing: number }> {
    const added: string[] = [];
    let existing = 0;
    for (let i = 0; i < pages.length; i += batch) {
      const r = mergeHistory(this.store.data.nodes, pages.slice(i, i + batch), spaceId, nodeId);
      added.push(...r.added); existing += r.existing;
      onBatch?.(Math.min(pages.length, i + batch));
      await new Promise(res => setImmediate(res));
    }
    this.prune();
    this.store.save();
    return { added: added.filter(id => this.store.data.nodes[id]).length, existing };
  }

  clear(): void { this.store.data = { nodes: {}, edges: {} }; this.store.save(); }
  flush(): void { this.store.flush(); }

  private prune(): void {
    const { nodes, edges } = this.store.data;
    const all = Object.values(nodes);
    if (all.length <= MAX_NODES) return;
    all.sort((a, b) => a.last - b.last).slice(0, all.length - MAX_NODES).forEach(n => delete nodes[n.id]);
    for (const [k, e] of Object.entries(edges)) if (!nodes[e.from] || !nodes[e.to]) delete edges[k];
  }
}
