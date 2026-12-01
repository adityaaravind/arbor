import { JsonStore } from './store';
import { mergeLayout, sanitizeLayout, type LayoutMap } from '../shared/graph-tools';

/**
 * Saved Trail Graph layout: node positions and pins, keyed by graph node id, in graph-layout.json.
 * The UI sends patches (the nodes it currently shows); nodes hidden by a filter keep their saved place.
 */
export class GraphLayoutStore {
  private store = new JsonStore<{ v: 1; nodes: LayoutMap }>('graph-layout', { v: 1, nodes: {} });

  constructor() { this.store.data.nodes = sanitizeLayout(this.store.data.nodes); }

  get(): LayoutMap { return this.store.data.nodes; }

  save(patch: unknown): void {
    const clean = sanitizeLayout(patch);
    if (!Object.keys(clean).length) return;
    this.store.data.nodes = mergeLayout(this.store.data.nodes, clean);
    this.store.save();
  }

  clear(): void { this.store.data.nodes = {}; this.store.save(); }
  flush(): void { this.store.flush(); }
}
