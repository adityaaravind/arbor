/**
 * Trail Graph renderer: a small force-directed simulation on one <canvas>.
 * Pages are nodes (sized by how connected they are, coloured by space), edges are "came from" links.
 * Optional site hubs group pages of the same host.
 *
 * Everything that moves is eased: nodes bloom in when they first appear, hovering fades the rest of the graph
 * and lifts the hovered node's neighbourhood, labels fade in with zoom, the camera glides (wheel zoom, fit)
 * and panning keeps a little inertia. The loop only runs while something is still moving, and
 * requestAnimationFrame stops on its own while the window is hidden.
 *
 * "Orrery" layer (ideas after Obsidian's Vault Orrery plugin, written from scratch):
 * - star systems: site hubs are stars with a halo and a faint orbit ring; their pages are the planets;
 * - ripples: a wave of light runs outward along the links, hop by hop, from a node (Space, or Alt+click);
 * - comets: pages visited in the last few minutes trail a short tail (static, it costs no frames);
 * - genesis: the graph replays itself page by page in first-visit order, with a scrubber.
 * Under prefers-reduced-motion ripples are off and the replay reveals pages without the pop.
 *
 * Workspace tools (ideas after Obsidian's Path Finder, Persistent Graph and Juggl plugins, written from scratch):
 * - path finder: Shift+click a page, then Shift+click (or click) another; the shortest route over the trail's links
 *   lights up and everything else dims. Escape clears it;
 * - saved layout: positions and pins are handed to `onLayout` a second after the physics settles or a drag ends,
 *   and restored by `setLayout`; pages the layout has not seen yet still bloom in next to a neighbour;
 * - pins: dragging a node or double-clicking it (or P) pins it in place; pinned nodes carry a small pin mark;
 * - focus: only the selected node's N-hop neighbourhood stays in view, on top of whatever range filter is active.
 */
import { shortestPath, neighbourhood, toLayout, type LayoutMap } from '../shared/graph-tools';

export interface GNodeIn { id: string; url: string; title: string; host: string; favicon?: string; spaceId: string; visits: number; last: number; first?: number }
export interface GEdgeIn { from: string; to: string; kind: 'nav' | 'open'; count: number }

interface N {
  id: string; label: string; url?: string; host: string; color: string; r: number;
  x: number; y: number; vx: number; vy: number; fixed?: boolean; hub?: boolean; open?: boolean; current?: boolean;
  favicon?: HTMLImageElement; visits: number; last: number; first: number;
  deg: number;
  /** eased visibility: 0 while focus mode hides the node */
  v: number;
  /** order of first visit (pages), or of the earliest member (hubs); used by the genesis replay */
  seq: number;
  /** hub: its star colour (the most common space colour among its pages). page: the node its comet tail points away from */
  star?: string; tailFrom?: N;
  /** eased presentation state: focus alpha, label alpha, highlight, and the time the node starts blooming in */
  f: number; la: number; lit: number; born: number;
}
/** l: eased hover highlight; p: eased path highlight */
interface E { a: N; b: N; hub?: boolean; kind?: string; bend: number; l: number; p: number }

/** Canvas colours, read from the UI's CSS tokens so the graph follows the theme. */
interface Palette { bg: string; edge: string; edgeHub: string; edgeLit: string; halo: string; ring: string; hub: string; label: string; hubLabel: string; fg: string; blend: string; glow: string; base: string; accent: string }
const TOKEN_OF: Record<keyof Palette, string> = {
  bg: '--graph-bg', edge: '--graph-edge', edgeHub: '--graph-edge-hub', edgeLit: '--graph-edge-lit', halo: '--graph-halo',
  ring: '--graph-ring', hub: '--graph-hub', label: '--fg2', hubLabel: '--fg3', fg: '--fg', blend: '--graph-blend', glow: '--graph-glow', base: '--bg', accent: '--accent',
};

export interface GraphOptions {
  colorFor: (spaceId: string) => string;
  onOpen: (url: string) => void;
  onContext?: (node: { id: string; url?: string; label: string; hub: boolean }, clientX: number, clientY: number) => void;
  /** Genesis replay progress, for the scrubber UI. Called on every replay frame and when the replay starts or ends. */
  onReplay?: (r: ReplayState) => void;
  /** Selection, path finder and focus state, for the tool cards. Called whenever any of them changes. */
  onTools?: (t: ToolsState) => void;
  /** Positions to persist (the nodes currently in the graph), debounced: 1 s after the physics settles or a drag ends. */
  onLayout?: (patch: LayoutMap) => void;
}
export interface ReplayState { active: boolean; playing: boolean; pos: number; count: number; at?: number; title?: string }
export interface NodeRef { id: string; label: string; url?: string; hub: boolean; pinned: boolean }
export interface ToolsState {
  selected?: NodeRef;
  /** A path start waiting for its target. */
  picking?: NodeRef;
  /** steps: the route from `from` to `to` inclusive, or null when there is none within `cap` links. */
  path?: { from: NodeRef; to: NodeRef; cap: number; steps: NodeRef[] | null };
  focus?: { center: NodeRef; hops: number; count: number };
}

const BLOOM_MS = 520;
/** One ripple hop: how long the light takes to cross a link. */
const HOP_MS = 240;
const RIPPLE_HOPS = 9;
/** Second click within this many ms on the same node is a double-click (pin); a single click opens the page after it. */
const DBL_MS = 280;
const SAVE_MS = 1000;
export const PATH_CAP_MAX = 12;
/** Pages visited this recently trail a comet tail. */
const COMET_MS = 5 * 60_000;
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** easeOutBack: a small overshoot, so nodes pop into place rather than snapping. */
/** Growth curve for a node appearing: a plain ease-out, no overshoot. */
const backOut = (t: number) => 1 - (1 - t) ** 3;
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

export class TrailGraph {
  private ctx: CanvasRenderingContext2D;
  private nodes: N[] = [];
  private edges: E[] = [];
  private byId = new Map<string, N>();
  // camera: current (s, ox, oy) eases toward target (ts, tox, toy)
  private scale = 1; private ox = 0; private oy = 0;
  private ts = 1; private tox = 0; private toy = 0;
  private anchor?: { sx: number; sy: number; wx: number; wy: number };
  private pv = { x: 0, y: 0 }; private lastMoveT = 0;
  private hover?: N; private drag?: N; private panning = false;
  private near: Set<N> | null = null;
  private last = { x: 0, y: 0 }; private moved = 0;
  private alpha = 1; private raf = 0; private query = '';
  private lastFrame = 0;
  private dpr = window.devicePixelRatio || 1;
  private tip: HTMLDivElement;
  private pal!: Palette;
  private glows = new Map<string, HTMLCanvasElement>();
  private reduced = matchMedia('(prefers-reduced-motion: reduce)');
  private adj = new Map<N, N[]>();
  private members = new Map<N, N[]>();
  private ripples: { start: number; hops: Map<N, number>; max: number; color: string }[] = [];
  /** Genesis replay: pos = how many pages are revealed (fractional while one is popping in). */
  private replay?: { pos: number; playing: boolean; speed: number; order: N[] };
  // workspace tools
  private saved: LayoutMap = {};
  private saveTimer = 0; private simulating = false;
  private selected?: N; private picking?: N; private mark?: N;
  private path?: { from: N; to: N; nodes: N[] | null; set: Set<N>; edges: Set<E> };
  private pathCap = 6;
  /** Focus mode's neighbourhood size: 2 hops until the user picks another. */
  private focusHops = 2;
  private focusOn?: { center: N; hops: number; set: Set<N> };
  private clickN?: N; private clickT = 0; private openTimer = 0;

  constructor(private canvas: HTMLCanvasElement, private opts: GraphOptions) {
    this.ctx = canvas.getContext('2d')!;
    this.refreshPalette();
    this.tip = document.createElement('div');
    this.tip.className = 'graph-tip';
    canvas.parentElement!.appendChild(this.tip);
    canvas.addEventListener('wheel', e => this.onWheel(e), { passive: false });
    canvas.addEventListener('pointerdown', e => this.onDown(e));
    canvas.addEventListener('pointerleave', () => { if (!this.drag && !this.panning) this.setHover(undefined); });
    canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      const n = this.pick(e);
      if (n) { this.selected = n; this.emitTools(); this.kick(); }
      if (n && this.opts.onContext) this.opts.onContext({ id: n.id, url: n.url, label: n.label, hub: !!n.hub }, e.clientX, e.clientY);
    });
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Trail Graph. Space sends a ripple from the hovered or current page. Shift+click two pages to find a path. P pins, F focuses the selected page.');
    canvas.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === ' ' || e.code === 'Space') { e.preventDefault(); this.ripple(); }
      else if (e.key === 'p' || e.key === 'P') { const n = this.selected ?? this.hover; if (n) { e.preventDefault(); this.togglePin(n.id); } }
      else if (e.key === 'f' || e.key === 'F') {
        const n = this.selected ?? this.hover;
        if (n) { e.preventDefault(); this.setFocus(this.focusOn?.center === n ? undefined : n.id); }
      }
    });
    window.addEventListener('pointermove', e => this.onMove(e));
    window.addEventListener('pointerup', e => this.onUp(e));
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  setData(nodes: GNodeIn[], edges: GEdgeIn[], opts: { hubs: boolean; openUrls: Set<string>; currentUrl?: string }): void {
    const prev = this.byId;
    this.byId = new Map();
    this.adj = new Map(); this.members = new Map();
    this.nodes = []; this.edges = [];
    const now = performance.now();
    const maxV = Math.max(1, ...nodes.map(n => n.visits));
    let fresh = 0, unplaced = 0;
    // Position: the live node if it was already on screen, else the saved layout, else placed next to a neighbour.
    const carry = (id: string) => {
      const p = prev.get(id);
      if (p) return { x: p.x, y: p.y, vx: p.vx, vy: p.vy, f: p.f, la: p.la, lit: p.lit, born: p.born, fixed: p.fixed, v: p.v };
      const sv = this.saved[id];
      if (!sv) unplaced++;
      return { x: sv ? sv.x : NaN, y: sv ? sv.y : NaN, vx: 0, vy: 0, f: 1, la: 0, lit: 0, born: now + Math.min(420, fresh++ * 7), fixed: !!sv?.pinned, v: -1 };
    };
    this.ripples = [];
    this.endReplay();
    for (const n of nodes) {
      const node: N = {
        id: n.id, label: n.title || n.url, url: n.url, host: n.host, color: this.opts.colorFor(n.spaceId),
        r: 0, ...carry(n.id), visits: n.visits, last: n.last, first: n.first ?? n.last, deg: 0, seq: 0,
        open: opts.openUrls.has(n.url), current: n.url === opts.currentUrl,
      };
      node.r = 2.5 * Math.sqrt(n.visits / maxV);   // visits add a little; degree is added below
      if (n.favicon) { const img = new Image(); img.src = n.favicon; node.favicon = img; }
      this.byId.set(n.id, node); this.nodes.push(node);
    }
    for (const e of edges) {
      const a = this.byId.get(e.from), b = this.byId.get(e.to);
      if (a && b && a !== b) { this.edges.push(this.edge(a, b, false, e.kind)); a.deg++; b.deg++; }
    }
    if (opts.hubs) {
      const hosts = new Map<string, N[]>();
      for (const n of this.nodes) (hosts.get(n.host) ?? hosts.set(n.host, []).get(n.host)!).push(n);
      for (const [host, members] of hosts) {
        if (members.length < 2) continue;
        const id = `hub:${host}`;
        const hub: N = { id, label: host.replace(/^www\./, ''), host, color: '', r: 4.5 + 1.7 * Math.sqrt(members.length), ...carry(id),
          hub: true, visits: 0, last: 0, first: 0, deg: members.length, seq: 0, star: dominant(members.map(m => m.color)) };
        this.byId.set(id, hub); this.nodes.push(hub);
        this.members.set(hub, members);
        for (const m of members) { this.edges.push(this.edge(hub, m, true)); m.deg++; m.tailFrom = hub; }
      }
    }
    // Adjacency for ripples; comet tails of pages without a hub point back toward the page they came from.
    for (const e of this.edges) {
      (this.adj.get(e.a) ?? this.adj.set(e.a, []).get(e.a)!).push(e.b);
      (this.adj.get(e.b) ?? this.adj.set(e.b, []).get(e.b)!).push(e.a);
      if (!e.hub && !e.b.tailFrom) e.b.tailFrom = e.a;
    }
    // Genesis order: pages by first visit; a hub appears with its first page.
    const pages = this.nodes.filter(n => !n.hub).sort((a, b) => a.first - b.first || a.last - b.last);
    pages.forEach((n, i) => { n.seq = i; });
    for (const [hub, ms] of this.members) hub.seq = Math.min(...ms.map(m => m.seq));
    for (const n of this.nodes) if (!n.hub) n.r = Math.min(15, 3.4 + 1.5 * Math.sqrt(n.deg) + n.r);
    this.placeNew();
    // A layout that is mostly known only needs a nudge; new pages wake the physics up in proportion.
    this.alpha = Math.min(1, 0.25 + 1.5 * (unplaced / Math.max(1, this.nodes.length)));
    this.hover = undefined; this.drag = undefined;
    this.tip.classList.remove('on');
    // Selection, focus and path survive a reload (range filter, new visits) when their nodes are still there.
    const re = (n?: N) => (n ? this.byId.get(n.id) : undefined);
    this.selected = re(this.selected); this.picking = re(this.picking); this.mark = undefined;
    const fo = this.focusOn, fc = fo && re(fo.center);
    this.focusOn = undefined;
    if (fo && fc) this.computeFocus(fc, fo.hops);
    const pa = this.path && re(this.path.from), pb = this.path && re(this.path.to);
    this.path = undefined;
    if (pa && pb) this.computePath(pa, pb);
    for (const n of this.nodes) if (n.v < 0) n.v = this.hidden(n) ? 0 : 1;
    this.refreshFocus();
    this.emitTools();
    this.kick();
  }

  // ───────────────────────────── workspace tools ─────────────────────────────

  /** The saved layout to restore from. Call before setData; nodes already on screen keep their live position. */
  setLayout(l: LayoutMap): void { this.saved = { ...l }; }

  /** Forgets every saved position and pin, and lets the physics lay the graph out again. */
  resetLayout(): void {
    this.saved = {};
    clearTimeout(this.saveTimer); this.saveTimer = 0;
    for (const n of this.nodes) { n.fixed = false; n.x = n.y = NaN; n.vx = n.vy = 0; }
    this.placeNew();
    this.alpha = 1;
    this.emitTools();
    this.kick();
  }

  /** Selects a node (the tool cards act on it), or clears the selection. */
  select(id?: string): void {
    this.selected = id ? this.byId.get(id) : undefined;
    this.emitTools(); this.kick();
  }

  /** Pins or unpins a node (the selected one by default). */
  togglePin(id?: string): void {
    const n = id ? this.byId.get(id) : this.selected;
    if (!n) return;
    n.fixed = !n.fixed;
    if (!n.fixed) this.alpha = Math.max(this.alpha, 0.12);
    this.scheduleSave(); this.emitTools(); this.kick();
  }

  /** Starts the path finder at a page: the next click (or Shift+click) on another page is the target. */
  startPath(id: string): void {
    const n = this.byId.get(id);
    if (!n || n.hub) return;
    this.path = undefined; this.picking = n; this.selected = n;
    this.emitTools(); this.kick();
  }
  /** Finds the shortest path from the picking start (or `fromId`) to a page. */
  pathTo(toId: string, fromId?: string): void {
    const a = fromId ? this.byId.get(fromId) : this.picking ?? this.selected, b = this.byId.get(toId);
    if (!a || !b || a.hub || b.hub) return;
    this.computePath(a, b);
    this.emitTools(); this.kick();
  }
  clearPath(): void {
    if (!this.path && !this.picking) return;
    this.path = undefined; this.picking = undefined; this.mark = undefined;
    this.emitTools(); this.kick();
  }
  /** The longest path (in links) the finder looks for. */
  setPathCap(n: number): void {
    this.pathCap = Math.max(1, Math.min(PATH_CAP_MAX, Math.round(n)));
    if (this.path) this.computePath(this.path.from, this.path.to);
    this.emitTools(); this.kick();
  }
  /** Lights one node up (the step under the pointer in the path card), or none. */
  highlight(id?: string): void {
    const n = id ? this.byId.get(id) : undefined;
    if (n === this.mark) return;
    this.mark = n; this.kick();
  }

  /** Focus mode: only `id`'s neighbourhood within `hops` links stays in view. No id shows everything again. */
  setFocus(id: string | undefined, hops = this.focusHops): void {
    const c = id ? this.byId.get(id) : undefined;
    this.focusOn = undefined;
    if (c) { this.computeFocus(c, hops); this.selected = c; this.focusHops = this.focusOn!.hops; }
    // a hovered page that just left the view must not keep the rest dimmed
    if (this.hover && this.hidden(this.hover)) { this.hover = undefined; this.tip.classList.remove('on'); this.refreshFocus(); }
    // a path through pages that just left the view is routed again inside it
    if (this.path) this.computePath(this.path.from, this.path.to);
    this.alpha = Math.max(this.alpha, 0.05);
    this.emitTools(); this.kick();
    this.fit();
  }

  /** Escape, step by step: path finder, then focus, then selection. Returns false when there was nothing to clear. */
  escape(): boolean {
    if (this.path || this.picking) { this.clearPath(); return true; }
    if (this.focusOn) { this.setFocus(undefined); return true; }
    if (this.selected) { this.select(undefined); return true; }
    return false;
  }

  private hidden(n: N): boolean { return !!this.focusOn && !this.focusOn.set.has(n); }

  private computeFocus(center: N, hops: number): void {
    hops = Math.max(1, Math.min(3, Math.round(hops)));
    const trail = this.edges.filter(e => !e.hub).map(e => ({ from: e.a.id, to: e.b.id }));
    const ids = new Set<string>();
    if (center.hub) {
      // a site: its pages, plus their own neighbourhoods for 2 and 3 hops
      ids.add(center.id);
      for (const m of this.members.get(center) ?? []) for (const id of neighbourhood(m.id, trail, hops - 1)) ids.add(id);
    } else for (const id of neighbourhood(center.id, trail, hops)) ids.add(id);
    const set = new Set<N>();
    for (const id of ids) { const n = this.byId.get(id); if (n) set.add(n); }
    // a site hub stays while any of its pages is in view
    for (const [hub, ms] of this.members) if (ms.some(m => set.has(m))) set.add(hub);
    this.focusOn = { center, hops, set };
  }

  private computePath(a: N, b: N): void {
    const links = this.edges.filter(e => !e.hub && !this.hidden(e.a) && !this.hidden(e.b)).map(e => ({ from: e.a.id, to: e.b.id }));
    const ids = shortestPath(a.id, b.id, links, this.pathCap);
    const nodes = ids ? ids.map(id => this.byId.get(id)!) : null;
    const edges = new Set<E>();
    if (nodes) {
      for (let i = 1; i < nodes.length; i++) {
        const p = nodes[i - 1], q = nodes[i];
        const e = this.edges.find(x => !x.hub && ((x.a === p && x.b === q) || (x.a === q && x.b === p)));
        if (e) edges.add(e);
      }
    }
    this.path = { from: a, to: b, nodes, set: new Set(nodes ?? [a, b]), edges };
    this.picking = undefined; this.selected = a;
  }

  private emitTools(): void {
    if (!this.opts.onTools) return;
    const ref = (n: N): NodeRef => ({ id: n.id, label: n.label, url: n.url, hub: !!n.hub, pinned: !!n.fixed });
    const t: ToolsState = {};
    if (this.selected) t.selected = ref(this.selected);
    if (this.picking) t.picking = ref(this.picking);
    if (this.path) t.path = { from: ref(this.path.from), to: ref(this.path.to), cap: this.pathCap, steps: this.path.nodes?.map(ref) ?? null };
    if (this.focusOn) t.focus = { center: ref(this.focusOn.center), hops: this.focusOn.hops, count: [...this.focusOn.set].filter(n => !n.hub).length };
    this.opts.onTools(t);
  }

  private scheduleSave(): void {
    if (!this.opts.onLayout) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.saveNow(), SAVE_MS);
  }
  private saveNow(): void {
    clearTimeout(this.saveTimer); this.saveTimer = 0;
    if (!this.opts.onLayout || !this.nodes.length) return;
    const patch = toLayout(this.nodes.map(n => ({ id: n.id, x: n.x, y: n.y, pinned: n.fixed })));
    Object.assign(this.saved, patch);
    this.opts.onLayout(patch);
  }

  /** Re-reads the theme tokens. Called when the theme changes; the next draw uses the new colours. */
  refreshPalette(): void {
    const cs = getComputedStyle(document.documentElement);
    const pal = {} as Palette;
    for (const k of Object.keys(TOKEN_OF) as (keyof Palette)[]) pal[k] = cs.getPropertyValue(TOKEN_OF[k]).trim();
    this.pal = pal;
    this.glows.clear();
    this.kick();
  }

  setQuery(q: string): void { this.query = q.toLowerCase(); this.refreshFocus(); this.kick(); }

  /** Zoom and pan so the whole graph fits the canvas (the camera glides there). */
  fit(): void {
    if (!this.nodes.length) return;
    const { width, height } = this.canvas.getBoundingClientRect();
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const n of this.nodes) {
      if (this.hidden(n)) continue;
      x0 = Math.min(x0, n.x - n.r); x1 = Math.max(x1, n.x + n.r); y0 = Math.min(y0, n.y - n.r); y1 = Math.max(y1, n.y + n.r);
    }
    if (!Number.isFinite(x0)) return;
    const s = Math.min(2.2, Math.max(0.2, Math.min((width - 140) / (x1 - x0 || 1), (height - 140) / (y1 - y0 || 1))));
    this.glideTo(s, width / 2 - ((x0 + x1) / 2) * s, height / 2 - ((y0 + y1) / 2) * s);
  }

  focusCurrent(): void {
    const c = this.nodes.find(n => n.current);
    if (!c) return;
    const { width, height } = this.canvas.getBoundingClientRect();
    this.glideTo(this.ts, width / 2 - c.x * this.ts, height / 2 - c.y * this.ts);
  }

  stop(): void {
    cancelAnimationFrame(this.raf); this.raf = 0; this.setHover(undefined); this.pv = { x: 0, y: 0 }; this.ripples = []; if (this.replay) this.replay.playing = false;
    clearTimeout(this.openTimer); this.openTimer = 0; this.mark = undefined;
    // closing mid-settle (or before the debounce fires) still saves where things are
    if (this.saveTimer || this.simulating) this.saveNow();
    this.simulating = false;
  }

  /**
   * Sends a wave of light outward from a node along its links, one hop at a time.
   * Without an argument it starts at the hovered page, else the current page, else the best-connected one.
   */
  ripple(from?: string): void {
    if (this.reduced.matches || !this.nodes.length) return;
    const origin = (from ? this.byId.get(from) : undefined) ?? this.hover ?? this.nodes.find(n => n.current)
      ?? this.nodes.reduce((a, b) => (b.deg > a.deg ? b : a));
    const hops = new Map<N, number>([[origin, 0]]);
    let frontier = [origin], max = 0;
    while (frontier.length && max < RIPPLE_HOPS) {
      const next: N[] = [];
      for (const n of frontier) for (const m of this.adj.get(n) ?? []) if (!hops.has(m)) { hops.set(m, max + 1); next.push(m); }
      if (next.length) max++;
      frontier = next;
    }
    if (this.ripples.length > 3) this.ripples.shift();
    this.ripples.push({ start: performance.now(), hops, max, color: origin.hub ? origin.star || this.pal.edgeLit : origin.color });
    this.kick();
  }

  /** Genesis: rebuilds the graph page by page in the order they were first visited. Calling it again restarts. */
  genesis(): void {
    const order = this.nodes.filter(n => !n.hub).sort((a, b) => a.seq - b.seq);
    if (!order.length) return;
    // About 70 ms a page, between 4 and 14 seconds overall.
    const secs = Math.min(14, Math.max(4, order.length * 0.07));
    this.replay = { pos: 0, playing: true, speed: order.length / secs, order };
    this.ripples = [];
    this.emitReplay();
    this.kick();
  }
  /** Play or pause the replay. Playing from the end starts over. */
  setReplayPlaying(on: boolean): void {
    const r = this.replay;
    if (!r) { if (on) this.genesis(); return; }
    if (on && r.pos >= r.order.length) r.pos = 0;
    r.playing = on;
    this.emitReplay(); this.kick();
  }
  /** Scrub to a position (number of pages revealed). */
  seek(pos: number): void {
    const r = this.replay;
    if (!r) return;
    r.pos = Math.max(0, Math.min(r.order.length, pos));
    r.playing = false;
    this.emitReplay(); this.kick();
  }
  /** Leaves the replay and shows the whole graph again. */
  endReplay(notify = true): void {
    if (!this.replay) return;
    this.replay = undefined;
    if (notify) { this.emitReplay(); this.kick(); }
  }
  private emitReplay(): void {
    const r = this.replay;
    if (!this.opts.onReplay) return;
    if (!r) { this.opts.onReplay({ active: false, playing: false, pos: 0, count: 0 }); return; }
    const n = r.order[Math.max(0, Math.min(r.order.length - 1, Math.ceil(r.pos) - 1))];
    this.opts.onReplay({ active: true, playing: r.playing, pos: r.pos, count: r.order.length, at: r.pos > 0 ? n?.first : undefined, title: r.pos > 0 ? n?.label : undefined });
  }
  /** How far a node has appeared in the replay (1 outside a replay). */
  private shown(n: N): number {
    const r = this.replay;
    if (!r) return 1;
    return this.reduced.matches ? (r.pos > n.seq ? 1 : 0) : clamp01((r.pos - n.seq) * 1.6);
  }

  // ───────────────────────────── internals ─────────────────────────────

  private edge(a: N, b: N, hub: boolean, kind?: string): E {
    // A gentle, stable curve: the bend direction comes from the ids so it never flips between frames.
    const bend = hub ? 0 : ((hash(a.id + b.id) % 2 ? 1 : -1) * (0.06 + (hash(b.id) % 7) / 100));
    return { a, b, hub, kind, bend, l: 0, p: 0 };
  }

  /** New nodes start next to an already placed neighbour (or near the centre) and then settle. */
  private placeNew(): void {
    const placed = (n: N) => !Number.isNaN(n.x);
    let ring = 0;
    for (let pass = 0; pass < 3; pass++) {
      for (const e of this.edges) {
        for (const [p, q] of [[e.a, e.b], [e.b, e.a]] as const) {
          if (placed(p) && !placed(q)) {
            const ang = Math.random() * Math.PI * 2, d = 18 + Math.random() * 22;
            q.x = p.x + Math.cos(ang) * d; q.y = p.y + Math.sin(ang) * d;
          }
        }
      }
    }
    for (const n of this.nodes) {
      if (placed(n)) continue;
      // golden-angle spiral, so a fresh graph unfolds from the middle instead of a random scatter
      const i = ring++, a = i * 2.39996, d = 14 * Math.sqrt(i + 1);
      n.x = Math.cos(a) * d; n.y = Math.sin(a) * d;
    }
  }

  private glideTo(s: number, x: number, y: number): void {
    this.anchor = undefined; this.pv = { x: 0, y: 0 };
    this.ts = s; this.tox = x; this.toy = y;
    if (this.reduced.matches) { this.scale = s; this.ox = x; this.oy = y; }
    this.kick();
  }

  private kick(): void { if (!this.raf) { this.lastFrame = performance.now(); this.raf = requestAnimationFrame(t => this.frame(t)); } }

  private resize(): void {
    const { width, height } = this.canvas.getBoundingClientRect();
    if (!width) return;
    if (!this.ox && !this.oy) { this.ox = this.tox = width / 2; this.oy = this.toy = height / 2; }
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * this.dpr); this.canvas.height = Math.round(height * this.dpr);
    this.draw();
  }

  private match(n: N): boolean {
    const q = this.query;
    return !q || n.label.toLowerCase().includes(q) || (n.url ?? '').toLowerCase().includes(q);
  }

  private setHover(h: N | undefined): void {
    if (h === this.hover) return;
    this.hover = h;
    this.refreshFocus();
    if (!h) this.tip.classList.remove('on');
    this.kick();
  }

  private refreshFocus(): void {
    const f = this.drag ?? this.hover;
    if (!f) { this.near = null; return; }
    const near = new Set<N>([f]);
    for (const e of this.edges) { if (e.a === f) near.add(e.b); else if (e.b === f) near.add(e.a); }
    this.near = near;
  }

  private frame(now: number): void {
    this.raf = 0;
    const dt = Math.min(3, Math.max(0.25, (now - this.lastFrame) / 16.667));   // in 60 Hz frames
    this.lastFrame = now;
    const instant = this.reduced.matches;
    let busy = false;

    const sim = this.alpha > 0.021 || !!this.drag;
    if (sim) { this.simulate(); busy = true; }
    else if (this.simulating) this.scheduleSave();   // the layout just settled
    this.simulating = sim;

    if (this.ripples.length) {
      this.ripples = this.ripples.filter(r => (now - r.start) / HOP_MS < r.max + 2);
      if (this.ripples.length) busy = true;
    }
    const rp = this.replay;
    if (rp?.playing) {
      rp.pos += rp.speed * dt * 16.667 / 1000;
      if (rp.pos >= rp.order.length) { rp.pos = rp.order.length; rp.playing = false; }
      this.emitReplay();
      busy = true;
    } else if (rp && !instant && rp.order.some(n => { const v = this.shown(n); return v > 0 && v < 1; })) busy = true;

    // camera
    const k = instant ? 1 : 1 - Math.pow(1 - 0.2, dt);
    if (!this.panning && (this.pv.x || this.pv.y)) {
      this.tox += this.pv.x * dt; this.toy += this.pv.y * dt;
      const decay = Math.pow(0.9, dt);
      this.pv.x *= decay; this.pv.y *= decay;
      if (Math.abs(this.pv.x) < 0.05 && Math.abs(this.pv.y) < 0.05) this.pv = { x: 0, y: 0 };
      busy = true;
    }
    if (this.anchor) {
      const a = this.anchor;
      this.scale += (this.ts - this.scale) * k;
      if (Math.abs(this.ts - this.scale) < this.ts * 1e-3) { this.scale = this.ts; this.anchor = undefined; }
      this.ox = this.tox = a.sx - a.wx * this.scale; this.oy = this.toy = a.sy - a.wy * this.scale;
      if (this.anchor) { this.tox = a.sx - a.wx * this.ts; this.toy = a.sy - a.wy * this.ts; busy = true; }
    } else {
      const ds = this.ts - this.scale, dx = this.tox - this.ox, dy = this.toy - this.oy;
      if (Math.abs(ds) > this.ts * 1e-3 || Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2) {
        this.scale += ds * k; this.ox += dx * k; this.oy += dy * k; busy = true;
      } else { this.scale = this.ts; this.ox = this.tox; this.oy = this.toy; }
    }

    // presentation easing
    const ke = instant ? 1 : 1 - Math.pow(1 - 0.16, dt);
    const near = this.near, focus = this.drag ?? this.hover, q = !!this.query;
    const onPath = this.path?.set, mark = this.mark;
    const zoomLabel = clamp01((this.scale - 0.8) / 0.7);
    for (const n of this.nodes) {
      const m = this.match(n);
      // a found path keeps its own nodes lit and dims the rest; hovering adds the hovered node's neighbours
      const inFocus = onPath ? onPath.has(n) || !!near?.has(n) : !near || near.has(n);
      const tf = !m ? 0.1 : inFocus ? 1 : 0.13;
      const tlit = n === mark ? 1 : near ? (near.has(n) ? (n === focus ? 1 : 0.6) : 0)
        : onPath?.has(n) ? (n === this.path!.from || n === this.path!.to ? 0.9 : 0.7) : 0;
      const tv = this.hidden(n) ? 0 : 1;
      n.v += (tv - n.v) * ke;
      if (Math.abs(tv - n.v) > 0.004) busy = true; else n.v = tv;
      let tla: number;
      if (n === mark || n === this.selected || n === this.picking) tla = 1;
      else if (!inFocus || !m) tla = 0;
      else if (n === focus || n.current || (q && m) || (near && near.has(n)) || onPath?.has(n)) tla = 1;
      else if (n.hub) tla = Math.max(0.75, zoomLabel);
      else tla = n.r * this.scale > 11 ? Math.max(zoomLabel, 0.85) : zoomLabel;
      n.f += (tf - n.f) * ke; n.la += (tla - n.la) * ke; n.lit += (tlit - n.lit) * ke;
      if (Math.abs(tf - n.f) > 0.004 || Math.abs(tla - n.la) > 0.004 || Math.abs(tlit - n.lit) > 0.004) busy = true;
      else { n.f = tf; n.la = tla; n.lit = tlit; }
      if (!instant && now < n.born + BLOOM_MS) busy = true;
    }
    const pathEdges = this.path?.edges;
    for (const e of this.edges) {
      const tl = focus && (e.a === focus || e.b === focus) ? 1 : 0;
      e.l += (tl - e.l) * ke;
      if (Math.abs(tl - e.l) > 0.004) busy = true; else e.l = tl;
      const tp = pathEdges?.has(e) ? 1 : 0;
      e.p += (tp - e.p) * ke;
      if (Math.abs(tp - e.p) > 0.004) busy = true; else e.p = tp;
    }

    this.draw(now);
    if (busy) this.raf = requestAnimationFrame(t => this.frame(t));
  }

  private simulate(): void {
    const ns = this.focusOn ? this.nodes.filter(n => !this.hidden(n)) : this.nodes, k = this.alpha;
    // Repulsion (O(n²), node count is capped by the caller).
    for (let i = 0; i < ns.length; i++) {
      const a = ns[i]!;
      for (let j = i + 1; j < ns.length; j++) {
        const b = ns[j]!;
        let dx = b.x - a.x, dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) { dx = Math.random(); dy = Math.random(); d2 = 1; }
        if (d2 > 250000) continue;
        const f = (900 * k) / d2;
        const d = Math.sqrt(d2);
        const fx = (dx / d) * f, fy = (dy / d) * f;
        a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy;
      }
    }
    // Springs.
    for (const e of this.edges) {
      if (this.focusOn && (this.hidden(e.a) || this.hidden(e.b))) continue;
      const dx = e.b.x - e.a.x, dy = e.b.y - e.a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const rest = e.hub ? 45 : 70;
      const f = ((d - rest) / d) * 0.04 * k;
      e.a.vx += dx * f; e.a.vy += dy * f; e.b.vx -= dx * f; e.b.vy -= dy * f;
    }
    // Gravity to centre + integrate. Velocity damping gives the eased settle.
    for (const n of ns) {
      n.vx -= n.x * 0.002 * k; n.vy -= n.y * 0.002 * k;
      if (n === this.drag || n.fixed) { n.vx = n.vy = 0; continue; }
      n.vx *= 0.6; n.vy *= 0.6;
      n.x += n.vx; n.y += n.vy;
    }
    this.alpha = Math.max(0.02, this.alpha * 0.985);
  }

  /** The colour at zero alpha (a gradient to 'transparent' black greys out on a light background). */
  private clear(color: string): string {
    const c = this.ctx; const prev = c.fillStyle;
    c.fillStyle = color; const norm = String(c.fillStyle); c.fillStyle = prev;
    const hex = /^#([0-9a-f]{6})$/i.exec(norm);
    if (hex) { const v = parseInt(hex[1]!, 16); return `rgba(${v >> 16},${(v >> 8) & 255},${v & 255},0)`; }
    const fn = /^rgba?\(([^)]+)\)$/i.exec(norm);
    return fn ? `rgba(${fn[1]!.split(',').slice(0, 3).join(',')},0)` : 'rgba(0,0,0,0)';
  }

  /** A soft radial glow sprite per colour, drawn scaled under each node (much cheaper than shadowBlur). */
  private glow(color: string): HTMLCanvasElement {
    let g = this.glows.get(color);
    if (g) return g;
    g = document.createElement('canvas');
    g.width = g.height = 128;
    const c = g.getContext('2d')!;
    c.fillStyle = color;
    const norm = String(c.fillStyle);
    let rgb = '255,255,255';
    const hex = /^#([0-9a-f]{6})$/i.exec(norm);
    const fn = /^rgba?\(([^)]+)\)$/i.exec(norm);
    if (hex) { const v = parseInt(hex[1]!, 16); rgb = `${v >> 16},${(v >> 8) & 255},${v & 255}`; }
    else if (fn) rgb = fn[1]!.split(',').slice(0, 3).join(',');
    const grad = c.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, `rgba(${rgb},.9)`);
    grad.addColorStop(0.22, `rgba(${rgb},.38)`);
    grad.addColorStop(0.55, `rgba(${rgb},.09)`);
    grad.addColorStop(1, `rgba(${rgb},0)`);
    c.fillStyle = grad; c.fillRect(0, 0, 128, 128);
    this.glows.set(color, g);
    return g;
  }

  private draw(now = performance.now()): void {
    const c = this.ctx, { width, height } = this.canvas;
    if (!width || !this.pal) return;
    const P = this.pal, s = this.scale, dpr = this.dpr;
    const instant = this.reduced.matches;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.globalAlpha = 1;
    c.clearRect(0, 0, width, height);
    c.setTransform(s * dpr, 0, 0, s * dpr, this.ox * dpr, this.oy * dpr);
    const focus = this.drag ?? this.hover;
    const bloom = (n: N) => Math.min(instant ? 1 : clamp01((now - n.born) / BLOOM_MS), this.shown(n)) * n.v;
    const TAU = Math.PI * 2;
    const glowParsed = parseFloat(P.glow);
    const glowK = Number.isFinite(glowParsed) ? glowParsed : 0.5; // 0 (the neumorphic theme) turns node glows off
    const additive = P.blend === 'lighter' ? 'lighter' : 'source-over';
    // visible world rect, for culling
    const pad = 60 / s;
    const vx0 = -this.ox / s - pad, vy0 = -this.oy / s - pad, vx1 = (width / dpr - this.ox) / s + pad, vy1 = (height / dpr - this.oy) / s + pad;
    const visible = (n: N) => n.x > vx0 && n.x < vx1 && n.y > vy0 && n.y < vy1;

    // star systems: a faint orbit ring around each site hub, at the mean distance of its pages
    for (const [hub, ms] of this.members) {
      const b = bloom(hub);
      if (b <= 0) continue;
      let sum = 0, cnt = 0;
      for (const m of ms) { const mb = bloom(m); if (mb > 0) { sum += Math.hypot(m.x - hub.x, m.y - hub.y) * mb; cnt += mb; } }
      if (cnt < 0.5) continue;
      const ro = sum / cnt;
      if (hub.x + ro < vx0 || hub.x - ro > vx1 || hub.y + ro < vy0 || hub.y - ro > vy1) continue;
      c.strokeStyle = hub.star || P.hub;
      c.lineWidth = 1 / s;
      c.globalAlpha = 0.16 * hub.f * b * (0.5 + 0.5 * Math.min(1, cnt / 3));
      c.beginPath(); c.arc(hub.x, hub.y, ro, 0, TAU); c.stroke();
      c.globalAlpha *= 0.45;
      c.beginPath(); c.arc(hub.x, hub.y, ro * 1.32, 0, TAU); c.stroke();
    }

    // links: thin, low-opacity curves; dashed when the page was opened in a new tab
    c.lineCap = 'round';
    for (const e of this.edges) {
      if (!visible(e.a) && !visible(e.b)) continue;
      const ba = bloom(e.a), bb = bloom(e.b);
      const show = Math.min(ba, bb);
      if (show <= 0) continue;
      const dim = Math.min(e.a.f, e.b.f);
      const mx = (e.a.x + e.b.x) / 2, my = (e.a.y + e.b.y) / 2;
      const dx = e.b.x - e.a.x, dy = e.b.y - e.a.y;
      const cx = mx - dy * e.bend, cy = my + dx * e.bend;
      c.setLineDash(e.kind === 'open' ? [3.5 / s, 3 / s] : []);
      c.beginPath(); c.moveTo(e.a.x, e.a.y); c.quadraticCurveTo(cx, cy, e.b.x, e.b.y);
      c.strokeStyle = e.hub ? P.edgeHub : P.edge;
      c.lineWidth = 1 / s;
      c.globalAlpha = show * (0.25 + 0.75 * dim) * (1 - e.l * 0.6);
      c.stroke();
      if (e.l > 0.01) {
        const other = e.a === focus ? e.b : e.a;
        c.strokeStyle = other.hub ? P.edgeLit : (focus && !focus.hub ? focus.color : other.color) || P.edgeLit;
        c.lineWidth = 1.6 / s;
        c.globalAlpha = show * e.l * 0.9;
        c.stroke();
      }
      if (e.p > 0.01) {
        // path finder: a solid accent line over a faint, wider band
        c.setLineDash([]);
        c.strokeStyle = P.accent;
        c.lineWidth = 5 / s; c.globalAlpha = show * e.p * 0.12; c.stroke();
        c.lineWidth = 2.2 / s; c.globalAlpha = show * e.p * 0.95; c.stroke();
      }
    }
    c.setLineDash([]);

    // comets: pages visited in the last few minutes trail a tapered tail, pointing away from their star
    // (or back toward the page they came from). Fresher visits get longer, brighter tails.
    const wall = Date.now();
    for (const n of this.nodes) {
      if (n.hub || !visible(n) || wall - n.last > COMET_MS) continue;
      const b = bloom(n);
      if (b <= 0) continue;
      const fresh = 1 - (wall - n.last) / COMET_MS;
      let dx = n.x - (n.tailFrom?.x ?? 0), dy = n.y - (n.tailFrom?.y ?? 0);
      const d = Math.hypot(dx, dy);
      if (d < 0.01) { dx = 0; dy = 1; } else { dx /= d; dy /= d; }
      const len = n.r * (1.8 + 2.4 * fresh) * b, w = n.r * 0.35;
      const tx = n.x + dx * len, ty = n.y + dy * len;
      const g = c.createLinearGradient(n.x, n.y, tx, ty);
      g.addColorStop(0, n.color); g.addColorStop(1, this.clear(n.color)); // fade to the same hue, not to black
      c.fillStyle = g;
      c.globalAlpha = (0.1 + 0.2 * fresh) * n.f;
      c.beginPath();
      c.moveTo(n.x - dy * w, n.y + dx * w);
      c.quadraticCurveTo(n.x + dx * len * 0.55 - dy * w * 0.5, n.y + dy * len * 0.55 + dx * w * 0.5, tx, ty);
      c.quadraticCurveTo(n.x + dx * len * 0.55 + dy * w * 0.5, n.y + dy * len * 0.55 - dx * w * 0.5, n.x + dy * w, n.y - dx * w);
      c.closePath(); c.fill();
    }

    // ripples: a pulse of light crosses each link from the nearer node to the farther one, then the node rings
    if (this.ripples.length) {
      c.globalCompositeOperation = additive;
      for (const rp of this.ripples) {
        const front = (now - rp.start) / HOP_MS;
        for (const e of this.edges) {
          const ha = rp.hops.get(e.a), hb = rp.hops.get(e.b);
          if (ha === undefined || hb === undefined || ha === hb) continue;
          const h = Math.min(ha, hb), u = front - h;
          if (u < 0 || u > 1.8 || (!visible(e.a) && !visible(e.b))) continue;
          const show = Math.min(bloom(e.a), bloom(e.b));
          if (show <= 0) continue;
          const mx = (e.a.x + e.b.x) / 2, my = (e.a.y + e.b.y) / 2, dx = e.b.x - e.a.x, dy = e.b.y - e.a.y;
          const cx = mx - dy * e.bend, cy = my + dx * e.bend;
          // the link itself glows, fading behind the pulse
          c.strokeStyle = rp.color; c.lineWidth = 1.8 / s;
          c.globalAlpha = show * 0.75 * (1 - u / 1.8);
          c.beginPath(); c.moveTo(e.a.x, e.a.y); c.quadraticCurveTo(cx, cy, e.b.x, e.b.y); c.stroke();
          if (u <= 1) {
            const t = ha < hb ? u : 1 - u, it = 1 - t;
            const px = it * it * e.a.x + 2 * it * t * cx + t * t * e.b.x, py = it * it * e.a.y + 2 * it * t * cy + t * t * e.b.y;
            // the pulse itself: a small solid dot (no glow sprite)
            c.globalAlpha = show * Math.min(1, 1.2 - u * 0.4);
            c.fillStyle = rp.color;
            c.beginPath(); c.arc(px, py, Math.max(2.5 / s, 2), 0, TAU); c.fill();
          }
        }
        for (const n of this.nodes) {
          const h = rp.hops.get(n);
          if (h === undefined || !visible(n)) continue;
          const d = front - h;
          if (d < 0 || d > 1.3) continue;
          c.strokeStyle = rp.color; c.lineWidth = 1.5 / s;
          c.globalAlpha = bloom(n) * (1 - d / 1.3) * 0.85;
          c.beginPath(); c.arc(n.x, n.y, n.r + (3 + d * 16) / Math.sqrt(s), 0, TAU); c.stroke();
        }
      }
      c.globalCompositeOperation = 'source-over';
    }

    // glows (additive in the dark theme); site hubs get a wide star halo. Off when --graph-glow is 0.
    c.globalCompositeOperation = additive;
    if (glowK > 0) for (const n of this.nodes) {
      if (!visible(n)) continue;
      const b = bloom(n);
      if (b <= 0) continue;
      if (n.hub) {
        const size = n.r * (8 + n.lit * 2) * (0.6 + 0.4 * b);
        c.globalAlpha = Math.min(1, glowK * (0.7 + n.lit * 0.4) * n.f * b);
        c.drawImage(this.glow(n.star || P.hub), n.x - size / 2, n.y - size / 2, size, size);
        continue;
      }
      const strength = (n.current ? 1 : 0.32) + n.lit * 0.55;
      const a = glowK * strength * n.f * b;
      if (a < 0.01) continue;
      const size = n.r * (n.current ? 9 : 5.2 + n.lit * 1.6) * (0.6 + 0.4 * b);
      c.globalAlpha = Math.min(1, a);
      c.drawImage(this.glow(n.color), n.x - size / 2, n.y - size / 2, size, size);
    }
    c.globalCompositeOperation = 'source-over';

    // node cores
    for (const n of this.nodes) {
      if (!visible(n)) continue;
      const b = bloom(n);
      if (b <= 0) continue;
      const r = n.r * (instant ? 1 : backOut(b)) * (1 + 0.16 * n.lit);
      c.globalAlpha = n.f * Math.min(1, b * 1.6);
      if (n.hub) {
        // a star: tinted disc, bright rim and a hot white core
        const star = n.star || P.hub, base = n.f * Math.min(1, b * 1.6);
        c.fillStyle = star; c.globalAlpha = base * 0.3;
        c.beginPath(); c.arc(n.x, n.y, r, 0, TAU); c.fill();
        c.globalAlpha = base * 0.9;
        c.strokeStyle = star; c.lineWidth = 1.4 / s; c.stroke();
        c.beginPath(); c.arc(n.x, n.y, Math.max(1.4, r * 0.42), 0, TAU); c.fillStyle = star; c.fill();
        continue;
      }
      c.fillStyle = n.color;
      c.beginPath(); c.arc(n.x, n.y, r, 0, TAU); c.fill();
      // a small specular highlight gives the dot some depth
      c.globalAlpha *= 0.13;
      c.fillStyle = '#ffffff';
      c.beginPath(); c.arc(n.x - r * 0.28, n.y - r * 0.3, r * 0.36, 0, TAU); c.fill();
      c.globalAlpha = n.f * Math.min(1, b * 1.6);
      if (n.favicon?.complete && n.favicon.naturalWidth && r * s > 9) {
        const fs = r * 1.05;
        try { c.drawImage(n.favicon, n.x - fs / 2, n.y - fs / 2, fs, fs); } catch { /* broken image */ }
      }
      if (n.open) { c.strokeStyle = P.ring; c.globalAlpha *= 0.85; c.lineWidth = 1.4 / s; c.beginPath(); c.arc(n.x, n.y, r + 2.6 / s, 0, TAU); c.stroke(); }
      if (n.current) {
        // the active page: a solid accent ring, clearly separate from the open-tab ring (its label is bold too)
        c.globalAlpha = n.f * b; c.strokeStyle = P.accent; c.lineWidth = 2.2 / s;
        c.beginPath(); c.arc(n.x, n.y, r + 6 / s, 0, TAU); c.stroke();
      }
      // genesis: a page that has just appeared sends out one soft ring
      if (this.replay && !instant && b < 1) {
        c.globalAlpha = (1 - b) * 0.7; c.strokeStyle = n.color; c.lineWidth = 1.2 / s;
        c.beginPath(); c.arc(n.x, n.y, n.r + b * 18 / Math.sqrt(s), 0, TAU); c.stroke();
      }
    }

    // selection rings (dashed while a path start waits for its target) and pin marks
    for (const n of this.nodes) {
      if (!visible(n)) continue;
      const b = bloom(n);
      if (b <= 0) continue;
      const r = n.r * (1 + 0.16 * n.lit);
      if (n === this.selected || n === this.picking || n === this.mark) {
        c.globalAlpha = b * (n === this.mark ? 1 : 0.8);
        c.strokeStyle = P.accent; c.lineWidth = (n === this.mark ? 2 : 1.5) / s;
        c.setLineDash(n === this.picking ? [3 / s, 2.5 / s] : []);
        c.beginPath(); c.arc(n.x, n.y, r + 4.5 / s, 0, TAU); c.stroke();
        c.setLineDash([]);
      }
      if (n.fixed) {
        // a map pin leaning on the node's upper right: needle, then a round head with a hairline outline
        const k = 1.25 / Math.pow(s, 0.7), px = n.x + r * 0.74 + 1.4 * k, py = n.y - r * 0.74 - 1.4 * k;
        c.globalAlpha = n.f * Math.min(1, b * 1.6);
        c.strokeStyle = P.fg; c.lineWidth = 1.2 * k;
        c.beginPath(); c.moveTo(px, py); c.lineTo(px - 3.4 * k, py + 3.4 * k); c.stroke();
        c.beginPath(); c.arc(px + 0.6 * k, py - 0.6 * k, 2.5 * k, 0, TAU);
        c.fillStyle = P.accent; c.fill();
        c.strokeStyle = P.base; c.lineWidth = 0.9 * k; c.stroke();
      }
    }

    // labels, drawn in screen space so text stays crisp at every zoom
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.textAlign = 'center'; c.textBaseline = 'top';
    c.lineJoin = 'round';
    for (const n of this.nodes) {
      const a = n.la * n.f * bloom(n);
      if (a < 0.02 || !visible(n)) continue;
      const isFocus = n === focus || n.current;
      const sx = n.x * s + this.ox, sy = n.y * s + this.oy + n.r * s * (1 + 0.16 * n.lit) + 6 + (1 - n.la) * 5;
      c.font = isFocus ? '600 12px Geist, system-ui, sans-serif' : n.hub ? '600 10.5px Geist, system-ui, sans-serif' : '500 11px Geist, system-ui, sans-serif';
      const t = n.label.length > 42 ? `${n.label.slice(0, 40)}…` : n.label;
      c.globalAlpha = a * 0.85;
      c.strokeStyle = P.base; c.lineWidth = 3;
      c.strokeText(t, sx, sy);
      c.globalAlpha = a;
      c.fillStyle = isFocus || n.lit > 0.5 ? P.fg : n.hub ? P.hubLabel : P.label;
      c.fillText(t, sx, sy);
    }
    c.globalAlpha = 1;
  }

  private toWorld(e: { clientX: number; clientY: number }) {
    const r = this.canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left - this.ox) / this.scale, y: (e.clientY - r.top - this.oy) / this.scale };
  }

  private pick(e: { clientX: number; clientY: number }): N | undefined {
    const p = this.toWorld(e);
    let best: N | undefined, bd = Infinity;
    for (const n of this.nodes) {
      if (this.shown(n) < 0.5 || this.hidden(n)) continue;
      const d = Math.hypot(n.x - p.x, n.y - p.y);
      if (d < n.r + 5 / this.scale && d < bd) { best = n; bd = d; }
    }
    return best;
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const r = this.canvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.006 : 0.0018));
    this.pv = { x: 0, y: 0 };
    this.anchor = { sx, sy, wx: (sx - this.ox) / this.scale, wy: (sy - this.oy) / this.scale };
    this.ts = Math.min(6, Math.max(0.15, this.ts * f));
    if (this.reduced.matches) { this.scale = this.ts; this.ox = sx - this.anchor.wx * this.ts; this.oy = sy - this.anchor.wy * this.ts; this.tox = this.ox; this.toy = this.oy; this.anchor = undefined; }
    this.kick();
  }

  private onDown(e: PointerEvent): void {
    // Only the primary button drags or opens; right-click is reserved for the context menu.
    if (e.button !== 0) return;
    this.moved = 0;
    this.last = { x: e.clientX, y: e.clientY };
    this.lastMoveT = performance.now();
    this.pv = { x: 0, y: 0 };
    this.drag = this.pick(e);
    this.panning = !this.drag;
    if (this.panning) { this.anchor = undefined; this.ts = this.scale; this.tox = this.ox; this.toy = this.oy; }
    if (this.drag) { this.alpha = Math.max(this.alpha, 0.3); this.refreshFocus(); this.tip.classList.remove('on'); }
    this.kick();
  }

  private onMove(e: PointerEvent): void {
    if (!this.canvas.isConnected || !this.canvas.offsetParent) return;
    const dx = e.clientX - this.last.x, dy = e.clientY - this.last.y;
    const t = performance.now(), dtf = Math.max(0.5, (t - this.lastMoveT) / 16.667);
    this.last = { x: e.clientX, y: e.clientY };
    this.lastMoveT = t;
    this.moved += Math.abs(dx) + Math.abs(dy);
    if (this.drag) { const p = this.toWorld(e); this.drag.x = p.x; this.drag.y = p.y; this.kick(); return; }
    if (this.panning) {
      this.ox += dx; this.oy += dy; this.tox = this.ox; this.toy = this.oy;
      // velocity in px per frame, smoothed, for the inertia after release
      this.pv = { x: this.pv.x * 0.5 + (dx / dtf) * 0.5, y: this.pv.y * 0.5 + (dy / dtf) * 0.5 };
      this.kick(); return;
    }
    const h = e.target === this.canvas ? this.pick(e) : undefined;
    this.setHover(h);
    this.canvas.style.cursor = h ? 'pointer' : 'grab';
    if (h) {
      const r = this.canvas.getBoundingClientRect();
      const tw = this.tip.offsetWidth || 240;
      const left = e.clientX - r.left + 16 + tw > r.width ? e.clientX - r.left - tw - 12 : e.clientX - r.left + 16;
      this.tip.style.left = `${left}px`;
      this.tip.style.top = `${e.clientY - r.top + 16}px`;
      if (this.tip.dataset.id !== h.id) {
        this.tip.dataset.id = h.id;
        this.tip.replaceChildren();
        const tt = document.createElement('b'); tt.textContent = h.label;
        const u = document.createElement('span'); u.textContent = h.hub ? 'Site hub' : h.url ?? '';
        const m = document.createElement('small');
        m.textContent = h.hub ? `${h.deg} pages` : `${h.visits} visit${h.visits > 1 ? 's' : ''} · ${timeAgo(h.last)}${h.open ? ' · open' : ''}`;
        this.tip.append(tt, u, m);
      }
      this.tip.classList.add('on');
    }
  }

  private onUp(e: PointerEvent): void {
    const d = this.drag;
    const wasPanning = this.panning;
    this.drag = undefined; this.panning = false;
    if (d) this.refreshFocus();
    // A pause before release cancels the throw.
    if (wasPanning && (performance.now() - this.lastMoveT > 80 || this.reduced.matches)) this.pv = { x: 0, y: 0 };
    if (wasPanning || d) this.kick();
    // Dropping a dragged node pins it where it lands.
    if (d && this.moved >= 4) { d.fixed = true; this.scheduleSave(); this.emitTools(); return; }
    if (!d || e.target !== this.canvas) return;
    // A second click on the same node toggles its pin (and cancels the first click's open).
    const t = performance.now();
    if (d === this.clickN && t - this.clickT < DBL_MS) {
      clearTimeout(this.openTimer); this.openTimer = 0; this.clickN = undefined;
      this.togglePin(d.id);
      return;
    }
    this.clickN = d; this.clickT = t;
    // Path finder: Shift+click picks the start, then the target; while a start waits, a plain click picks the target.
    if (!d.hub && (e.shiftKey || this.picking)) {
      if (this.picking && this.picking !== d) this.pathTo(d.id, this.picking.id);
      else if (e.shiftKey) this.startPath(d.id);
      return;
    }
    // Clicking a site hub (or Alt+click on any node) sends a ripple; clicking a page opens it.
    if (e.altKey || !d.url) { this.ripple(d.id); return; }
    const url = d.url;
    clearTimeout(this.openTimer);
    this.openTimer = window.setTimeout(() => { this.openTimer = 0; this.opts.onOpen(url); }, DBL_MS);
  }
}

/** The most common colour in a list (ties go to the first seen). */
function dominant(colors: string[]): string {
  const counts = new Map<string, number>();
  let best = colors[0] ?? '', bc = 0;
  for (const col of colors) { const k = (counts.get(col) ?? 0) + 1; counts.set(col, k); if (k > bc) { bc = k; best = col; } }
  return best;
}

export function timeAgo(t: number): string {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
