import {
  app, BaseWindow, WebContentsView, Menu, clipboard, dialog, ipcMain, nativeTheme, net, screen, session,
  type Session, type WebContents, type Input, type MenuItemConstructorOptions,
} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonStore } from './store';
import { TrailStore, nodeId } from './trail';
import { SavedTrails } from './saved-trails';
import { GraphLayoutStore } from './graph-layout';
import { BookmarkStore } from './bookmarks';
import { detectBrowsers, readProfile, type FoundBrowser } from './importer';
import { baseDirs, type BaseDirs } from './browser-paths';
import { HISTORY_IMPORT_LIMIT, IMPORT_BROWSERS, type DetectedBrowser, type ImportPhase, type ImportResult, type ImportSelection } from '../shared/import';
import { needsFirstRun } from '../shared/onboarding';
import { subtree, trailToMarkdown, slugify } from '../shared/trails';
import { homeData, iconUrl, type NewTabHome } from '../shared/home';
import { Shield } from './security/shield';
import { PermissionManager, type PromptRequest } from './security/permissions';
import { analyzeHost, type RiskResult } from './security/lookalike';
import { pwnedCount } from './security/breach';
import { loadPolicy, isDomainBlocked, POLICY_SETTING_KEYS, type Policy } from './policy';
import { Keymap } from './keymap';
import { accelFrom, COMMANDS } from '../shared/accel';
import { ExtensionHost, type ExtManifest, type InstallRequest } from './extensions';
import { Updater } from './updater';
import { classifyManifest, isExtensionAllowed } from '../shared/extension-risk';
import { SPACE_ICONS } from '../renderer/icons';
import { BUILTIN_ENGINES, pickerEngines, looksLikeUrl, urlFromInput, resolveSearch, validateEngine, rankSuggestions, matchKeyword, scriptJson, type NewTabEngines, type SearchEngine, type Suggestion, type SuggestItem } from '../shared/search';

const SIDEBAR = 264;
/** Height of the top bar (address field, navigation, extension buttons). The page starts below it. */
const TOOLBAR = 44;
const PAD = 8;
const SLEEP_AFTER_MS = 30 * 60_000;
const NEWTAB = 'arbor://pages/newtab.html';
const DANGEROUS_EXT = /\.(exe|msi|scr|bat|cmd|com|pif|ps1|vbs|vbe|jse?|jar|wsf|hta|lnk|dmg|pkg|apk|appimage|sh|run|deb|rpm)$/i;

/** An engine as the UI sees it: built-in, the user's own, or one the organization manages. */
export type EngineRow = SearchEngine & { managed: boolean };

export interface Space { id: string; name: string; color: string; icon: string }
interface Tab {
  id: number;
  view?: WebContentsView;          // undefined = sleeping (unloaded, restored lazily)
  spaceId: string;
  title: string;
  url: string;
  favicon?: string;
  pinned: boolean;
  loading: boolean;
  audible: boolean;
  lastActive: number;
  prevUrl?: string;                // for same-tab trail edges
  opener?: string;                 // for new-tab trail edges
  httpsFrom?: string;              // original http:// URL when we upgraded
  warning?: { kind: 'https-failed'; httpUrl: string } | { kind: 'danger'; url: string; risk: RiskResult };
  risk?: RiskResult;
}

/** 'system' follows the OS; 'light' and 'dark' pin Arbor, its pages and web pages' prefers-color-scheme. */
export type Theme = 'system' | 'light' | 'dark';
const THEMES: readonly Theme[] = ['system', 'light', 'dark'];
/** Window and page-view backgrounds, matching the UI's --bg token in each theme. */
const BG = { dark: '#111214', light: '#f6f6f7' } as const;

interface Settings {
  httpsOnly: boolean; blockTrackers: boolean; phishingProtection: boolean; searchEngine: string;
  compact: boolean; siteAllowlist: string[]; httpsExceptions: string[]; autoUpdate: boolean; theme: Theme;
  /** The user's own engines. Built-in engines come from BUILTIN_ENGINES; searchEngine holds the default id. */
  searchEngines: SearchEngine[];
  /** True once the user picked (or dismissed) the first-run engine prompt. Only a flag; searchEngine stays the one source of the default. */
  searchEngineChosen: boolean;
  /** True once first-run onboarding was finished or skipped. Missing on profiles from before onboarding existed. */
  firstRunDone: boolean;
}
const DEFAULT_SETTINGS: Settings = {
  httpsOnly: true, blockTrackers: true, phishingProtection: true, searchEngine: 'duckduckgo',
  compact: false, siteAllowlist: [], httpsExceptions: [], autoUpdate: true, searchEngines: [], theme: 'system',
  searchEngineChosen: false, firstRunDone: false,
};
/** Space icons are Lucide names from SPACE_ICONS. Older builds stored emoji; map those, anything unknown becomes 'circle'. */
const LEGACY_SPACE_ICONS: Record<string, string> = { '🌿': 'leaf', '💼': 'briefcase', '🧭': 'compass' };
export function normalizeSpaceIcon(icon: string | undefined): string {
  const mapped = LEGACY_SPACE_ICONS[icon ?? ''] ?? icon ?? '';
  return (SPACE_ICONS as readonly string[]).includes(mapped) ? mapped : 'circle';
}
const DEFAULT_SPACES: Space[] = [
  { id: 'personal', name: 'Personal', color: '#6fbf73', icon: 'leaf' },
  { id: 'work', name: 'Work', color: '#6ea8fe', icon: 'briefcase' },
];

export class Browser {
  readonly win: BaseWindow;
  private ui: WebContentsView;
  private tabs: Tab[] = [];
  private activeBySpace = new Map<string, number>();
  private closed: { url: string; spaceId: string }[] = [];
  private seq = 0;
  private overlay = false;
  private topInset = 0;
  private peek = false;
  private fullscreen = false;
  private riskBypass = new Set<string>();
  private sessions = new Set<Session>();
  private stateTimer?: NodeJS.Timeout;
  /** Glance: a floating preview of a link over a dimmed snapshot of the current page. */
  private glance?: { view: WebContentsView; spaceId: string; opener: string; prevUrl?: string; url: string; title: string; favicon?: string; loading: boolean };
  /** Toolbar popup of an extension action, floating beside the sidebar button that opened it. */
  private popup?: { view: WebContentsView; id: string; anchor: { x: number; y: number; width: number; height: number } };
  /** Split view: two tabs of the same space side by side. ratio = left pane share. */
  private split?: { a: number; b: number; ratio: number };
  /** True while the address-bar suggestions are open: the page is hidden behind a still capture of itself. */
  private suggesting = false;
  private suggestToken = 0;

  private settings = new JsonStore<Settings>('settings', DEFAULT_SETTINGS);
  private saved = new JsonStore<{ spaces: Space[]; activeSpaceId: string; tabs: { url: string; title: string; favicon?: string; spaceId: string; pinned: boolean }[] }>(
    'session', { spaces: DEFAULT_SPACES, activeSpaceId: 'personal', tabs: [] });
  private trail = new TrailStore();
  private savedTrails = new SavedTrails();
  private graphLayout = new GraphLayoutStore();
  private bookmarks = new BookmarkStore();
  /** True while a browser import runs; a second request is refused rather than queued. */
  private importing = false;
  private keymap = new Keymap();
  /** True while the Security Center is capturing a new shortcut; the UI's keys are then not acted on here. */
  private recording = false;
  private policy: Policy;
  private policySources: string[];
  private perms: PermissionManager;
  private shield: Shield;
  private extensions: ExtensionHost;
  private updater: Updater;

  constructor(private pagesDir: string, uiDir: string, preload: string) {
    ({ policy: this.policy, sources: this.policySources } = loadPolicy());
    // Onboarding shows only on a fresh profile. A profile from an older Arbor (files present, no flag) skips it.
    const profileExisted = this.settings.existed || this.saved.existed || fs.existsSync(path.join(app.getPath('userData'), 'trails.json'));
    this.settings.data.firstRunDone = !needsFirstRun(this.settings.loaded, profileExisted);
    // The UI self-test drives the browser itself; it starts past onboarding unless onboarding is what it tests.
    if (process.env.ARBOR_SELFTEST && !process.env.ARBOR_ONBOARD_SHOTS) this.settings.data.firstRunDone = true;
    // Write the flag now, so quitting halfway through onboarding brings it back next time.
    if (typeof this.settings.loaded.firstRunDone !== 'boolean') this.settings.save();
    nativeTheme.themeSource = this.themeSetting();
    nativeTheme.on('updated', () => { this.paintPages(); this.pushState(); });

    this.perms = new PermissionManager(req => this.promptPermission(req));
    this.shield = new Shield({
      enabled: () => this.setting('blockTrackers'),
      httpsOnly: () => this.setting('httpsOnly'),
      pageHost: id => this.tabByWc(id)?.url ? hostOf(this.tabByWc(id)!.url) : undefined,
      isSiteAllowed: host => this.settings.data.siteAllowlist.includes(host),
      isDomainBlocked: host => isDomainBlocked(host, this.policy.blockedDomains),
      isHttpsException: host => this.settings.data.httpsExceptions.includes(host),
      onUpgrade: (id, httpUrl) => { const t = this.tabByWc(id); if (t) t.httpsFrom = httpUrl; },
      screen: (id, url) => this.screen(id, url),
    });
    void this.shield.init(app.getPath('userData')).then(() => this.pushState());

    this.win = new BaseWindow({
      width: 1340, height: 860, minWidth: 720, minHeight: 480, titleBarStyle: 'hidden',
      ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 15 } } : {}),
      backgroundColor: this.pageBg(), title: 'Arbor', show: false,
    });
    this.ui = new WebContentsView({
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'arbor-ui' },
    });
    this.ui.setBackgroundColor('#00000000');
    this.win.contentView.addChildView(this.ui);
    this.ui.webContents.on('before-input-event', (e, input) => this.onInput(e, input, this.ui.webContents));
    this.ui.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.ui.webContents.on('will-navigate', e => e.preventDefault());
    void this.ui.webContents.loadFile(path.join(uiDir, 'index.html'));
    this.ui.webContents.once('did-finish-load', () => { this.win.show(); this.pushState(); });

    this.win.on('resize', () => { this.closePopup(); this.layout(); });
    this.win.on('maximize', () => this.pushState());
    this.win.on('unmaximize', () => this.pushState());
    this.win.on('closed', () => void this.shutdown());

    this.extensions = new ExtensionHost({
      isAllowed: id => isExtensionAllowed(id, this.policy),
      beforeInstall: req => this.confirmInstall(req),
      onChange: () => { if (!this.ui.webContents.isDestroyed()) this.ui.webContents.send('extensions'); },
    });

    this.updater = new Updater({
      onStatus: s => { if (!this.ui.webContents.isDestroyed()) this.ui.webContents.send('update', s); },
      autoEnabled: () => this.settings.data.autoUpdate,
      policyDisabled: () => this.policy.disableAutoUpdate === true,
      beforeInstall: () => this.shutdown(),
    });

    this.registerIpc();
    this.restore();
    setInterval(() => this.sleepIdleTabs(), 60_000).unref();
    this.updater.start();
  }

  private themeSetting(): Theme {
    const t = this.settings.data.theme;
    return THEMES.includes(t) ? t : 'system';
  }

  /** The colour the window and page views paint behind content, for the effective theme. */
  private pageBg(): string { return nativeTheme.shouldUseDarkColors ? BG.dark : BG.light; }

  /** Repaints every background that shows before a page or overlay paints: the window and each page view. */
  private paintPages(): void {
    const bg = this.pageBg();
    this.win.setBackgroundColor(bg);
    for (const t of this.tabs) t.view?.setBackgroundColor(bg);
    this.glance?.view.setBackgroundColor(bg);
    this.popup?.view.setBackgroundColor(bg);
  }

  /** Applies the theme setting to Chromium (web pages, native dialogs, arbor:// pages) and repaints. */
  private applyTheme(): void {
    nativeTheme.themeSource = this.themeSetting();
    this.paintPages();
  }

  /** True while an update is being installed; main.ts then lets the quit through. */
  get installingUpdate(): boolean { return this.updater.installingUpdate; }

  private setAutoUpdate(on: boolean): void {
    if (this.policy.disableAutoUpdate === true) return;
    this.settings.data.autoUpdate = on;
    this.settings.save();
    this.updater.start();
    this.pushState();
  }

  // ───────────────────────────── settings / policy ─────────────────────────────
  private setting<K extends keyof Settings>(k: K): Settings[K] {
    const p = this.policy as Record<string, unknown>;
    return (k in p ? p[k] : this.settings.data[k]) as Settings[K];
  }
  private lockedKeys(): string[] { return POLICY_SETTING_KEYS.filter(k => k in this.policy); }

  // ───────────────────────────── search engines ─────────────────────────────
  private customEngines(): SearchEngine[] {
    const list = this.settings.data.searchEngines;
    return Array.isArray(list) ? list : [];
  }
  /** Engines the organization adds through policy. Invalid entries and keyword clashes are skipped. */
  private managedEngines(): SearchEngine[] {
    const out: SearchEngine[] = [];
    (this.policy.searchEngines ?? []).forEach((e, i) => {
      const draft = { name: String(e?.name ?? ''), url: String(e?.url ?? ''), keyword: e?.keyword };
      const existing = [...BUILTIN_ENGINES, ...out];
      if (validateEngine(draft, existing)) { console.warn('[policy] skipped search engine', draft.name); return; }
      const kw = draft.keyword?.trim();
      out.push({ id: `managed-${i}`, name: draft.name.trim(), url: draft.url.trim(), ...(kw && !existing.some(x => x.keyword?.toLowerCase() === kw.toLowerCase()) ? { keyword: kw } : {}) });
    });
    return out;
  }
  engineRows(): EngineRow[] {
    return [
      ...BUILTIN_ENGINES.map(e => ({ ...e, managed: false })),
      ...this.customEngines().map(e => ({ ...e, managed: false })),
      ...this.managedEngines().map(e => ({ ...e, managed: true })),
    ];
  }
  /** Saves a new engine (id undefined) or edits a custom one. Returns the error to show, or null. */
  private saveEngine(id: string | undefined, input: { name?: string; url?: string; keyword?: string }): string | null {
    const list = this.customEngines();
    const current = id ? list.find(x => x.id === id) : undefined;
    if (id && !current) return 'That engine cannot be edited.';
    const draft = {
      name: (input.name ?? current?.name ?? '').trim(),
      url: (input.url ?? current?.url ?? '').trim(),
      keyword: (input.keyword ?? current?.keyword ?? '').trim().toLowerCase() || undefined,
    };
    const err = validateEngine(draft, this.engineRows(), id);
    if (err) return err;
    if (current) {
      current.name = draft.name; current.url = draft.url; current.keyword = draft.keyword;
    } else {
      this.settings.data.searchEngines = [...list, { id: `custom-${Date.now().toString(36)}`, ...draft }];
    }
    this.settings.save(); this.pushState();
    return null;
  }
  private removeEngine(id: string): void {
    const list = this.customEngines();
    if (!list.some(x => x.id === id)) return;
    this.settings.data.searchEngines = list.filter(x => x.id !== id);
    if (this.settings.data.searchEngine === id) this.settings.data.searchEngine = 'duckduckgo';
    this.settings.save(); this.pushState();
  }
  private setDefaultEngine(id: string, from?: WebContents): string | null {
    if (this.lockedKeys().includes('searchEngine')) return 'Managed by your organization.';
    if (!this.engineRows().some(e => e.id === id)) return 'That engine is not available.';
    this.settings.data.searchEngine = id;
    this.settings.data.searchEngineChosen = true;
    this.settings.save(); this.pushState();
    this.refreshNewTabs(from);
    return null;
  }
  /** True once the user has picked an engine anywhere, dismissed the new tab prompt, or the organization set it. */
  private engineChosen(): boolean {
    return this.settings.data.searchEngineChosen || this.settings.data.searchEngine !== DEFAULT_SETTINGS.searchEngine || this.lockedKeys().includes('searchEngine');
  }
  /** What the new tab page needs to draw its engine picker. Injected into the page when it is served (it has no preload). */
  private newTabEngines(): NewTabEngines {
    return {
      engines: this.engineRows().map(e => ({ id: e.id, name: e.name, url: e.url, ...(e.keyword ? { keyword: e.keyword } : {}) })),
      defaultId: this.setting('searchEngine'),
      chosen: this.engineChosen(),
      locked: this.lockedKeys().includes('searchEngine'),
    };
  }
  /** Favicon URLs the new tab page was handed; arbor://pages/favicon serves only these, so it is no open proxy. */
  private homeIcons = new Set<string>();
  /** Top sites and recent pages from this space's trail, plus the newest bookmarks, for the new tab homepage. */
  private newTabHome(spaceId: string): NewTabHome {
    const nodes = this.trail.snapshot().nodes.filter(n => n.spaceId === spaceId);
    return homeData(nodes, this.bookmarks.list(), fav => {
      const u = iconUrl(fav);
      if (u && fav && !fav.startsWith('data:')) { if (this.homeIcons.size > 500) this.homeIcons.clear(); this.homeIcons.add(fav); }
      return u;
    });
  }
  /** Fetches a favicon for the new tab without cookies, so the page itself never talks to the site (its CSP stays img-src 'self'). */
  private async serveFavicon(url: string): Promise<Response> {
    if (!this.homeIcons.has(url) || !/^https?:\/\//i.test(url)) return new Response('Not found', { status: 404 });
    try {
      const r = await net.fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(5000) } as RequestInit);
      const type = r.headers.get('content-type') ?? '';
      if (!r.ok || !/^image\//i.test(type)) return new Response('Not found', { status: 404 });
      return new Response(await r.arrayBuffer(), { headers: { 'content-type': type, 'cache-control': 'max-age=86400' } });
    } catch { return new Response('Not found', { status: 404 }); }
  }
  /** Reloads open new tab pages so their picker shows the current default (skipping the page that made the change). */
  private refreshNewTabs(except?: WebContents): void {
    for (const t of this.tabs) {
      const wc = t.view?.webContents;
      if (wc && wc !== except && !wc.isDestroyed() && wc.getURL().startsWith(NEWTAB)) wc.reload();
    }
  }
  /**
   * The new tab page's engine picker navigates to arbor://settings/search-engine?id=… (or ?dismiss=1).
   * Honoured only when the navigating page is Arbor's own new tab, so no website can change the default.
   */
  private onNewTabSetting(url: string, wc: WebContents): void {
    if (!wc.getURL().startsWith(NEWTAB)) return;
    const u = new URL(url);
    if (u.host !== 'settings' || u.pathname !== '/search-engine') return;
    const id = u.searchParams.get('id');
    if (id) { this.setDefaultEngine(id, wc); return; }
    if (u.searchParams.get('dismiss')) { this.settings.data.searchEngineChosen = true; this.settings.save(); this.refreshNewTabs(wc); }
  }

  /**
   * Address-bar suggestions. Open tabs (all spaces), the trail history and saved-trail pages are ranked locally.
   * Nothing is sent over the network: the search and URL rows are only the address the user would load.
   */
  suggest(raw: string): Suggestion[] {
    const q = raw.trim();
    if (!q) return [];
    const engines = this.engineRows();
    const routed = matchKeyword(q, engines);
    const out: Suggestion[] = [];
    if (looksLikeUrl(q)) out.push({ kind: 'url', title: q, url: urlFromInput(q) });
    const r = resolveSearch(q, engines, this.setting('searchEngine'));
    out.push({ kind: 'search', title: `Search ${r.engine.name} for “${r.query}”`, url: r.url, engine: r.engine.id });
    if (routed) return out;   // a keyword query is about the engine, not the local history

    const items: SuggestItem[] = [];
    for (const t of this.tabs) {
      if (t.url === NEWTAB || t.url.startsWith('arbor:')) continue;
      items.push({ kind: 'tab', title: t.title || prettyUrl(t.url), url: t.url, tabId: t.id, favicon: t.favicon });
    }
    const byRecent = <T extends { last?: number; lastVisit?: number }>(a: T, b: T) => (b.last ?? b.lastVisit ?? 0) - (a.last ?? a.lastVisit ?? 0);
    const history = this.trail.snapshot().nodes.sort(byRecent).slice(0, 2000);
    for (const n of history) items.push({ kind: 'history', title: n.title || n.url, url: n.url, visits: n.visits, lastVisit: n.last, favicon: n.favicon });
    const saved = this.savedTrails.allNodes().sort(byRecent).slice(0, 2000);
    for (const n of saved) items.push({ kind: 'trail', title: n.title || n.url, url: n.url, visits: n.visits, lastVisit: n.last, favicon: n.favicon });
    return [...out, ...rankSuggestions(q, items, 7 - out.length)];
  }

  // ───────────────────────────── tabs ─────────────────────────────
  get activeSpaceId(): string { return this.saved.data.activeSpaceId; }
  private get active(): Tab | undefined {
    const id = this.activeBySpace.get(this.activeSpaceId);
    return this.tabs.find(t => t.id === id && t.spaceId === this.activeSpaceId);
  }
  private tabByWc(id?: number): Tab | undefined { return id === undefined ? undefined : this.tabs.find(t => t.view?.webContents.id === id); }
  private spaceTabs(spaceId = this.activeSpaceId): Tab[] { return this.tabs.filter(t => t.spaceId === spaceId); }

  newTab(url = NEWTAB, opts: { spaceId?: string; background?: boolean; opener?: string; title?: string; favicon?: string; pinned?: boolean; sleeping?: boolean } = {}): Tab {
    const tab: Tab = {
      id: ++this.seq, spaceId: opts.spaceId ?? this.activeSpaceId, title: opts.title ?? '', url, favicon: opts.favicon,
      pinned: !!opts.pinned, loading: false, audible: false, lastActive: Date.now(), opener: opts.opener,
    };
    // Insert right after the opener's tab (Chrome-like), else at the end.
    const openerIdx = opts.opener ? this.tabs.findIndex(t => t.id === this.activeBySpace.get(tab.spaceId)) : -1;
    if (openerIdx >= 0) this.tabs.splice(openerIdx + 1, 0, tab); else this.tabs.push(tab);
    if (!opts.sleeping) this.wake(tab);
    if (!opts.background) this.activate(tab.id);
    this.pushState();
    this.persist();
    return tab;
  }

  private wake(tab: Tab): WebContentsView {
    if (tab.view) return tab.view;
    const partition = `persist:space-${tab.spaceId}`;
    this.prepareSession(session.fromPartition(partition), tab.spaceId);
    const view = new WebContentsView({
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, safeDialogs: true, spellcheck: true },
    });
    view.setBorderRadius(10);
    view.setBackgroundColor(this.pageBg());
    view.setVisible(false);
    tab.view = view;
    this.win.contentView.addChildView(view);
    this.wire(tab, view.webContents);
    void view.webContents.loadURL(tab.url).catch(() => { /* surfaced via did-fail-load */ });
    return view;
  }

  private sleep(tab: Tab): void {
    if (!tab.view) return;
    const v = tab.view;
    tab.view = undefined;
    this.win.contentView.removeChildView(v);
    v.webContents.close();
    this.pushState();
  }

  private sleepIdleTabs(): void {
    const now = Date.now();
    for (const t of this.tabs) {
      if (t.view && t !== this.active && !t.audible && now - t.lastActive > SLEEP_AFTER_MS) this.sleep(t);
    }
  }

  activate(id: number): void {
    const tab = this.tabs.find(t => t.id === id);
    if (!tab) return;
    if (tab.spaceId !== this.activeSpaceId) this.saved.data.activeSpaceId = tab.spaceId;
    this.activeBySpace.set(tab.spaceId, id);
    tab.lastActive = Date.now();
    this.wake(tab);
    this.layout();
    if (!this.overlay) tab.view!.webContents.focus();
    this.pushState();
    this.persist();
  }

  closeTab(id: number): void {
    const idx = this.tabs.findIndex(t => t.id === id);
    if (idx < 0) return;
    const tab = this.tabs[idx];
    if (this.split && (this.split.a === id || this.split.b === id)) this.split = undefined;
    const wasActive = this.activeBySpace.get(tab.spaceId) === id;
    const siblingIdx = this.spaceTabs(tab.spaceId).indexOf(tab);
    if (/^https?:/.test(tab.url)) this.closed.push({ url: tab.url, spaceId: tab.spaceId });
    this.sleep(tab);
    this.tabs.splice(idx, 1);
    if (wasActive) {
      const siblings = this.spaceTabs(tab.spaceId);
      const next = siblings[Math.min(siblingIdx, siblings.length - 1)];
      if (next) this.activate(next.id); else { this.activeBySpace.delete(tab.spaceId); this.layout(); }
    }
    this.pushState();
    this.persist();
  }

  private navigate(input: string, tab = this.active): void {
    const url = this.resolveInput(input);
    if (!tab) { this.newTab(url); return; }
    tab.url = url;
    if (!tab.view) this.wake(tab); else void tab.view.webContents.loadURL(url).catch(() => {});
    tab.view!.webContents.focus();
  }

  private resolveInput(input: string): string {
    const s = input.trim();
    if (!s) return NEWTAB;
    if (looksLikeUrl(s)) return urlFromInput(s);
    return resolveSearch(s, this.engineRows(), this.setting('searchEngine')).url;
  }

  // ───────────────────────────── per-tab wiring ─────────────────────────────
  private wire(tab: Tab, wc: WebContents): void {
    const update = () => this.pushState();
    wc.on('before-input-event', (e, input) => this.onInput(e, input, wc));
    wc.on('focus', () => {
      // In split view, clicking a pane makes it the active tab.
      if (this.split && (tab.id === this.split.a || tab.id === this.split.b) && this.activeBySpace.get(tab.spaceId) !== tab.id) {
        this.activeBySpace.set(tab.spaceId, tab.id); this.pushState();
      }
    });
    wc.on('did-start-loading', () => { tab.loading = true; update(); });
    wc.on('did-stop-loading', () => { tab.loading = false; update(); });
    wc.on('page-title-updated', (_e, title) => { tab.title = title; this.trail.update(tab.url, { title }); update(); this.persist(); });
    wc.on('page-favicon-updated', (_e, icons) => { tab.favicon = icons[0]; this.trail.update(tab.url, { favicon: icons[0] }); update(); });
    wc.on('audio-state-changed', e => { tab.audible = e.audible; update(); });
    wc.on('did-navigate', (_e, url, code) => this.onNavigated(tab, url, code));
    wc.on('did-navigate-in-page', (_e, url, isMain) => { if (isMain) this.onNavigated(tab, url); });
    wc.on('did-fail-load', (_e, code, _desc, url, isMain) => {
      // -3 = aborted (e.g. user navigated away). Anything else on an upgraded URL → offer HTTP fallback.
      if (!isMain || code === -3 || !tab.httpsFrom) return;
      if (hostOf(url) === hostOf(tab.httpsFrom)) { tab.warning = { kind: 'https-failed', httpUrl: tab.httpsFrom }; update(); }
    });
    wc.on('enter-html-full-screen', () => { this.fullscreen = true; this.win.setFullScreen(true); this.layout(); });
    wc.on('leave-html-full-screen', () => { this.fullscreen = false; this.win.setFullScreen(false); this.layout(); });
    wc.on('found-in-page', (_e, r) => this.ui.webContents.send('find', { active: r.activeMatchOrdinal, matches: r.matches }));
    wc.on('context-menu', (_e, p) => this.contextMenu(tab, wc, p));
    wc.setWindowOpenHandler(({ url, disposition }) => {
      if (disposition === 'new-window' && /^https?:/.test(url)) { void this.openGlance(url, tab); return { action: 'deny' }; }
      if (/^https?:|^about:blank/.test(url)) {
        this.newTab(url, { spaceId: tab.spaceId, opener: tab.url, background: disposition === 'background-tab' });
      }
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      // The new tab search form posts to arbor://search?q=...; run it as a navigation in this tab.
      if (url.startsWith('arbor://search')) {
        e.preventDefault();
        const q = new URL(url).searchParams.get('q')?.trim();
        if (q) this.navigate(q, tab);
        return;
      }
      if (url.startsWith('arbor://settings/')) { e.preventDefault(); this.onNewTabSetting(url, wc); return; }
      if (!/^(https?|arbor|chrome-extension):/.test(url)) e.preventDefault();
    });
    if (this.policy.disableDevTools) wc.on('devtools-opened', () => wc.closeDevTools());
  }

  private onNavigated(tab: Tab, url: string, code?: number): void {
    const from = tab.prevUrl ?? tab.opener;
    const kind = tab.prevUrl ? 'nav' : 'open';
    tab.url = url;
    tab.opener = undefined;
    if (code !== undefined) {
      tab.favicon = undefined; // a new document announces its own favicon

      if (!tab.warning || tab.warning.kind !== 'danger' || !url.startsWith('arbor:')) tab.warning = undefined;
      if (url.startsWith('https:')) tab.httpsFrom = undefined;
    }
    tab.risk = /^https?:/.test(url) ? analyzeHost(hostOf(url)) : undefined;
    if (!url.startsWith('arbor:') && !url.startsWith('chrome-extension:')) {
      this.trail.visit(url, tab.view?.webContents.getTitle() ?? '', tab.spaceId, from, kind);
      tab.prevUrl = url;
    }
    this.pushState();
    this.persist();
  }

  /** Phishing screen called from the network layer for every top-level navigation. */
  private screen(wcId: number | undefined, url: URL): string | undefined {
    if (!this.setting('phishingProtection') || !/^https?:$/.test(url.protocol) || this.riskBypass.has(url.hostname)) return;
    const risk = analyzeHost(url.hostname);
    if (risk.level !== 'danger') return;
    const tab = this.tabByWc(wcId);
    if (tab) { tab.warning = { kind: 'danger', url: url.toString(), risk }; this.pushState(); }
    const q = new URLSearchParams({ host: risk.displayHost, imitates: risk.imitates ?? '', reasons: risk.reasons.join('\n') });
    return `arbor://pages/warning.html?${q}`;
  }

  private contextMenu(tab: Tab, wc: WebContents, p: Electron.ContextMenuParams): void {
    const items: MenuItemConstructorOptions[] = [];
    if (p.linkURL) {
      items.push(
        { label: 'Open Link in Glance', accelerator: 'Shift+Click', click: () => void this.openGlance(p.linkURL, tab) },
        { label: 'Open Link in New Tab', click: () => this.newTab(p.linkURL, { spaceId: tab.spaceId, opener: tab.url, background: true }) },
        ...this.saved.data.spaces.filter(s => s.id !== tab.spaceId).map(s => ({
          label: `Open Link in ${s.name}`, click: () => this.newTab(p.linkURL, { spaceId: s.id, background: true }),
        })),
        { label: 'Copy Link', click: () => clipboard.writeText(p.linkURL) },
        { type: 'separator' });
    }
    if (p.mediaType === 'image' && p.srcURL) {
      items.push(
        { label: 'Open Image in New Tab', click: () => this.newTab(p.srcURL, { spaceId: tab.spaceId, opener: tab.url }) },
        { label: 'Copy Image', click: () => wc.copyImageAt(p.x, p.y) },
        { label: 'Save Image As…', click: () => wc.downloadURL(p.srcURL) },
        { type: 'separator' });
    }
    if (p.isEditable) items.push({ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' });
    else if (p.selectionText) {
      const q = p.selectionText.trim().slice(0, 60);
      items.push({ role: 'copy' }, { label: `Search for “${q}”`, click: () => this.newTab(this.resolveInput(q.includes(' ') ? q : `${q} `), { spaceId: tab.spaceId, opener: tab.url }) }, { type: 'separator' });
    }
    items.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
      { label: 'Reload', click: () => wc.reload() });
    if (!this.policy.disableDevTools) items.push({ type: 'separator' }, { label: 'Inspect', click: () => wc.inspectElement(p.x, p.y) });
    Menu.buildFromTemplate(items).popup();
  }

  // ───────────────────────────── sessions ─────────────────────────────
  private prepareSession(ses: Session, spaceId: string): void {
    if (this.sessions.has(ses)) return;
    this.sessions.add(ses);
    ses.setUserAgent(cleanUA(ses.getUserAgent()));
    this.shield.attach(ses);
    this.extensions.attach(ses);
    ses.setPermissionRequestHandler((wc, perm, cb, details) => {
      void this.perms.request(wc, perm, details as { requestingUrl?: string; mediaTypes?: string[] }).then(cb);
    });
    ses.setPermissionCheckHandler((_wc, perm, origin) => this.perms.check(origin, perm));
    ses.protocol.handle('arbor', req => this.serveInternal(req.url, spaceId));
    ses.on('will-download', (e, item) => {
      const name = item.getFilename();
      const from = hostOf(item.getURL());
      if (!DANGEROUS_EXT.test(name)) return;
      const risky = item.getURL().startsWith('http:') || analyzeHost(from).level !== 'safe';
      const choice = dialog.showMessageBoxSync(this.win, {
        type: 'warning', buttons: ['Cancel download', 'Keep anyway'], defaultId: 0, cancelId: 0,
        title: 'Executable download', message: `“${name}” can run code on your computer.`,
        detail: `Source: ${from}${risky ? '\nThis source looks risky (insecure connection or suspicious domain).' : ''}\nOnly keep it if you trust where it came from.`,
      });
      if (choice === 0) e.preventDefault();
    });
  }

  private serveInternal(raw: string, spaceId: string): Promise<Response> | Response {
    const u = new URL(raw);
    // Only the pages host is served. arbor://search is answered by the navigation guard in wire(), and anything else is a 404.
    if (u.host !== 'pages') return new Response('Not found', { status: 404 });
    if (u.pathname === '/favicon') return this.serveFavicon(u.searchParams.get('u') ?? '');
    const file = path.normalize(path.join(this.pagesDir, decodeURIComponent(u.pathname)));
    if (!file.startsWith(this.pagesDir + path.sep) || !fs.existsSync(file)) return new Response('Not found', { status: 404 });
    if (file === path.join(this.pagesDir, 'newtab.html')) {
      // The new tab has no preload; its engine picker reads the engines from a JSON block filled in here.
      const html = fs.readFileSync(file, 'utf8')
        .replace('{"__arbor":"engines"}', () => scriptJson(this.newTabEngines()))
        .replace('{"__arbor":"home"}', () => scriptJson(this.newTabHome(spaceId)));
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    }
    return net.fetch(pathToFileURL(file).toString());
  }

  // ───────────────────────────── layout ─────────────────────────────
  /** The page area: right of the sidebar, below the top bar and any banners. */
  private contentRect() {
    const { width: W, height: H } = this.win.getContentBounds();
    const left = this.fullscreen ? 0 : this.settings.data.compact && !this.peek ? PAD : SIDEBAR;
    const pad = this.fullscreen ? 0 : PAD;
    const top = this.fullscreen ? 0 : TOOLBAR + this.topInset;
    return { x: left, y: top, width: Math.max(0, W - left - pad), height: Math.max(0, H - top - pad) };
  }

  private glanceRect() {
    const c = this.contentRect();
    const mx = Math.round(Math.max(24, c.width * 0.06));
    return { x: c.x + mx, y: c.y + 56, width: Math.max(0, c.width - 2 * mx), height: Math.max(0, c.height - 56 - 24) };
  }

  layout(): void {
    const { width: W, height: H } = this.win.getContentBounds();
    this.ui.setBounds({ x: 0, y: 0, width: W, height: H });
    const active = this.active;
    const c = this.contentRect();
    const split = this.split && active && (active.id === this.split.a || active.id === this.split.b) && !this.fullscreen ? this.split : undefined;
    const hidePages = this.overlay || !!this.glance || this.suggesting;
    for (const t of this.tabs) {
      if (!t.view) continue;
      let show = !hidePages && (t === active || (!!split && (t.id === split.a || t.id === split.b)));
      if (show && split) {
        const gap = PAD;
        const lw = Math.round((c.width - gap) * split.ratio);
        t.view.setBounds(t.id === split.a ? { ...c, width: lw } : { ...c, x: c.x + lw + gap, width: c.width - lw - gap });
        t.view.setBorderRadius(10);
      } else if (show) {
        t.view.setBounds(c);
        t.view.setBorderRadius(this.fullscreen ? 0 : 10);
      }
      t.view.setVisible(show);
    }
    if (this.glance) {
      this.glance.view.setBounds(this.glanceRect());
      this.glance.view.setVisible(!this.overlay && !this.suggesting);
    }
    // Tabs woken after the popup opened are added on top of it; re-adding moves the popup back to the top.
    if (this.popup) this.win.contentView.addChildView(this.popup.view);
  }

  // ───────────────────────────── glance ─────────────────────────────
  private async openGlance(url: string, from: Tab): Promise<void> {
    this.closePopup();
    if (this.glance) this.closeGlance();
    // Snapshot the current page so it can sit dimmed behind the preview.
    let backdrop = '';
    try { const img = await from.view?.webContents.capturePage(); if (img && !img.isEmpty()) backdrop = `data:image/jpeg;base64,${img.toJPEG(70).toString('base64')}`; } catch { /* ignore */ }
    const partition = `persist:space-${from.spaceId}`;
    const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, safeDialogs: true } });
    view.setBorderRadius(12);
    view.setBackgroundColor(this.pageBg());
    const g = { view, spaceId: from.spaceId, opener: from.url, url, title: '', loading: true } as NonNullable<Browser['glance']>;
    this.glance = g;
    this.win.contentView.addChildView(view);
    const wc = view.webContents;
    const live = () => this.glance === g;
    wc.on('before-input-event', (e, input) => { if (live()) this.onInput(e, input, wc); });
    wc.on('page-title-updated', (_e, t) => { if (live()) { g.title = t; this.sendGlance(); } });
    wc.on('page-favicon-updated', (_e, icons) => { if (live()) { g.favicon = icons[0]; this.sendGlance(); } });
    wc.on('did-start-loading', () => { if (live()) { g.loading = true; this.sendGlance(); } });
    wc.on('did-stop-loading', () => { if (live()) { g.loading = false; this.sendGlance(); } });
    wc.on('did-navigate', (_e, u) => {
      if (!live()) return;
      g.url = u;
      if (!u.startsWith('arbor:')) { this.trail.visit(u, '', g.spaceId, g.prevUrl ?? g.opener, g.prevUrl ? 'nav' : 'open'); g.prevUrl = u; }
      this.sendGlance();
    });
    wc.setWindowOpenHandler(({ url: u }) => { if (live() && /^https?:/.test(u)) this.newTab(u, { spaceId: g.spaceId, opener: g.url, background: true }); return { action: 'deny' }; });
    wc.on('will-navigate', (e, u) => { if (!/^(https?|arbor):/.test(u)) e.preventDefault(); });
    wc.on('context-menu', (_e, p) => { if (live() && p.linkURL) this.newTab(p.linkURL, { spaceId: g.spaceId, opener: g.url, background: true }); });
    this.layout();
    this.ui.webContents.send('glance', { open: true, backdrop, rect: this.glanceRect(), url, title: '', loading: true });
    void wc.loadURL(url).catch(() => {});
    wc.focus();
  }

  // ───────────────────────────── extension toolbar popups ─────────────────────────────
  /**
   * Opens an extension's toolbar popup as a WebContentsView above the page, next to the sidebar button
   * (anchor = the button's rect in window coordinates). An extension without a popup opens its options page.
   */
  openActionPopup(id: string, anchor: { x: number; y: number; width: number; height: number }): void {
    this.closePopup();
    const action = this.extensions.actions().find(a => a.id === id);
    if (!action) return;
    const box = { x: Number(anchor.x) || 0, y: Number(anchor.y) || 0, width: Number(anchor.width) || 0, height: Number(anchor.height) || 0 };
    if (!action.popup) {
      const options = optionsUrlOf(id, this.extensions.manifest(id));
      if (options) this.newTab(options, { spaceId: this.activeSpaceId });
      return;
    }
    const spaceId = this.activeSpaceId;
    const partition = `persist:space-${spaceId}`;
    this.prepareSession(session.fromPartition(partition), spaceId);
    const view = new WebContentsView({
      webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, enablePreferredSizeMode: true },
    });
    view.setBorderRadius(10);
    view.setBackgroundColor(this.pageBg());
    const p = { view, id, anchor: box };
    this.popup = p;
    const live = () => this.popup === p;
    const wc = view.webContents;
    this.win.contentView.addChildView(view);
    this.placePopup(320, 420);
    wc.on('before-input-event', (e, input) => { if (live()) this.onInput(e, input, wc); });
    wc.on('blur', () => { if (live()) this.closePopup(); });
    wc.on('render-process-gone', () => { if (live()) this.closePopup(); });
    if (process.env.ARBOR_SELFTEST) wc.on('console-message', (...args: unknown[]) => console.log('[popup console]', JSON.stringify(args).slice(0, 400)));
    wc.on('destroyed', () => { if (live()) this.popup = undefined; });
    wc.on('preferred-size-changed', (_e, size) => {
      if (live()) this.placePopup(clamp(Math.round(size.width), 40, 800), clamp(Math.round(size.height), 40, 600));
    });
    wc.setWindowOpenHandler(({ url }) => {
      if (live() && (/^https?:/.test(url) || url.startsWith('chrome-extension:'))) this.newTab(url, { spaceId: this.activeSpaceId });
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      if (url.startsWith('chrome-extension:')) return;
      e.preventDefault();
      if (live() && /^https?:/.test(url)) { this.newTab(url, { spaceId: this.activeSpaceId }); this.closePopup(); }
    });
    void wc.loadURL(`chrome-extension://${id}/${(action.popup).replace(/^\/+/, '')}`).catch(() => { /* surfaced via did-fail-load */ });
    wc.focus();
  }

  /** Sizes and places the popup under its toolbar button, staying inside the window. */
  private placePopup(width: number, height: number): void {
    const p = this.popup;
    if (!p) return;
    const { width: W, height: H } = this.win.getContentBounds();
    const w = Math.min(width, Math.max(40, W - 16));
    const h = Math.min(height, Math.max(40, H - 16));
    // The anchor is an extension button in the top bar: open below it, right-aligned to its right edge.
    const x = clamp(p.anchor.x + p.anchor.width - w, 8, W - w - 8);
    // Never over the top bar itself: the button sits inside it, so keep the popup clear of its bottom edge.
    const y = clamp(Math.max(p.anchor.y + p.anchor.height + 6, TOOLBAR + 6), 8, H - h - 8);
    p.view.setBounds({ x, y, width: w, height: h });
  }

  /** Closes the popup. `refocus` returns keyboard focus to the active page (used for Escape). */
  closePopup(refocus = false): void {
    const p = this.popup;
    if (!p) return;
    this.popup = undefined;
    this.win.contentView.removeChildView(p.view);
    if (!p.view.webContents.isDestroyed()) p.view.webContents.close();
    if (refocus && !this.overlay && !this.glance) this.active?.view?.webContents.focus();
  }

  private sendGlance(): void {
    const g = this.glance;
    if (!g) return;
    this.ui.webContents.send('glance', { open: true, rect: this.glanceRect(), url: g.url, title: g.title, favicon: g.favicon, loading: g.loading });
  }

  closeGlance(): void {
    const g = this.glance;
    if (!g) return;
    this.glance = undefined;
    this.win.contentView.removeChildView(g.view);
    g.view.webContents.close();
    this.ui.webContents.send('glance', { open: false });
    this.layout();
    this.active?.view?.webContents.focus();
  }

  /** Turn the preview into a real tab, keeping the live page (no reload). Optionally split it beside the opener. */
  promoteGlance(split = false): void {
    const g = this.glance;
    if (!g) return;
    const opener = this.active;
    this.glance = undefined;
    this.ui.webContents.send('glance', { open: false });
    const tab: Tab = { id: ++this.seq, view: g.view, spaceId: g.spaceId, title: g.title, url: g.url, favicon: g.favicon, pinned: false,
      loading: g.loading, audible: false, lastActive: Date.now(), prevUrl: g.prevUrl };
    const idx = opener ? this.tabs.indexOf(opener) : -1;
    if (idx >= 0) this.tabs.splice(idx + 1, 0, tab); else this.tabs.push(tab);
    this.wire(tab, g.view.webContents);
    g.view.setBorderRadius(10);
    if (split && opener && opener.spaceId === tab.spaceId) this.split = { a: opener.id, b: tab.id, ratio: 0.5 };
    this.activate(tab.id);
  }

  // ───────────────────────────── split view ─────────────────────────────
  splitWith(id: number): void {
    const a = this.active, b = this.tabs.find(t => t.id === id);
    if (!a || !b || a === b || a.spaceId !== b.spaceId) return;
    this.split = { a: a.id, b: b.id, ratio: 0.5 };
    this.wake(b);
    this.layout(); this.pushState();
  }

  unsplit(): void { this.split = undefined; this.layout(); this.pushState(); }

  // ───────────────────────────── keyboard ─────────────────────────────
  private onInput(e: Electron.Event, i: Input, src?: WebContents): void {
    if (i.type !== 'keyDown') return;
    if (this.popup && src === this.popup.view.webContents && i.key === 'Escape') { e.preventDefault(); this.closePopup(true); return; }
    if (this.glance && src === this.glance.view.webContents) {
      if (i.key === 'Escape') { e.preventDefault(); this.closeGlance(); return; }
      if ((i.control || i.meta) && i.key === 'Enter') { e.preventDefault(); this.promoteGlance(i.shift); return; }
    }
    if (this.recording && src === this.ui.webContents) return;

    const mod = i.control || i.meta;
    const k = i.key.toLowerCase();
    const run = (fn: () => void) => { e.preventDefault(); fn(); };
    const wc = this.active?.view?.webContents;
    const cmd = (name: string) => { this.ui.webContents.focus(); this.ui.webContents.send('command', name); };

    // Fixed: Ctrl+1..9 switches tabs, Ctrl+Alt+1..9 switches spaces (not rebindable).
    const digit = /^Digit[1-9]$/.test(i.code) ? i.code.slice(5) : /^[1-9]$/.test(k) ? k : null;
    if (digit && mod && !i.shift && i.alt) return run(() => { const s = this.saved.data.spaces[+digit - 1]; if (s) this.switchSpace(s.id); });
    if (digit && mod && !i.shift && !i.alt) return run(() => { const ts = this.spaceTabs(); const t = digit === '9' ? ts.at(-1) : ts[+digit - 1]; if (t) this.activate(t.id); });

    const actions: Record<string, () => void> = {
      newTab: () => { this.newTab(); cmd('focus-url'); },
      reopenTab: () => { const c = this.closed.pop(); if (c) this.newTab(c.url, { spaceId: c.spaceId }); },
      closeTab: () => { const a = this.active; if (a) this.closeTab(a.id); },
      focusUrl: () => cmd('focus-url'),
      palette: () => cmd('palette'),
      find: () => cmd('find'),
      graph: () => cmd('graph'),
      security: () => cmd('security'),
      compact: () => this.toggleCompact(),
      split: () => this.toggleSplit(),
      reload: () => wc?.reload(),
      hardReload: () => wc?.reloadIgnoringCache(),
      back: () => wc?.navigationHistory.goBack(),
      forward: () => wc?.navigationHistory.goForward(),
      nextTab: () => this.cycleTab(1),
      prevTab: () => this.cycleTab(-1),
      zoomIn: () => wc?.setZoomLevel(wc.getZoomLevel() + 0.5),
      zoomOut: () => wc?.setZoomLevel(wc.getZoomLevel() - 0.5),
      zoomReset: () => wc?.setZoomLevel(0),
      devtools: () => { if (!this.policy.disableDevTools) wc?.toggleDevTools(); },
    };

    const accel = accelFrom({ code: i.code, key: i.key, ctrl: i.control, alt: i.alt, shift: i.shift, meta: i.meta });
    const id = accel ? this.keymap.lookup(accel) : undefined;
    const action = id ? actions[id] : undefined;
    if (action) return run(action);

    // Fixed aliases for keys that are not in the rebindable table.
    if (!this.policy.disableDevTools && mod && i.shift && k === 'i') return run(() => wc?.toggleDevTools());
    if (k === 'f5') return run(() => (i.shift ? wc?.reloadIgnoringCache() : wc?.reload()));
    if (mod && k === '+') return run(() => wc?.setZoomLevel(wc.getZoomLevel() + 0.5));
  }

  private toggleSplit(): void {
    if (this.split) return this.unsplit();
    const ts = this.spaceTabs(); const i2 = ts.findIndex(t => t.id === this.active?.id); const other = ts[i2 + 1] ?? ts[i2 - 1];
    if (other) this.splitWith(other.id);
  }

  private cycleTab(dir: number): void {
    const ts = this.spaceTabs();
    if (!ts.length) return;
    const i = ts.findIndex(t => t.id === this.active?.id);
    this.activate(ts[(i + dir + ts.length) % ts.length].id);
  }

  // ───────────────────────────── spaces ─────────────────────────────
  switchSpace(id: string): void {
    this.closePopup();
    this.closeGlance();
    if (!this.saved.data.spaces.some(s => s.id === id)) return;
    this.saved.data.activeSpaceId = id;
    const a = this.active ?? this.spaceTabs(id)[0];
    if (a) this.activate(a.id); else { this.layout(); this.pushState(); }
    this.persist();
  }

  private toggleCompact(): void {
    this.settings.data.compact = !this.settings.data.compact;
    this.settings.save();
    this.layout();
    this.pushState();
  }

  // ───────────────────────────── permissions prompt ─────────────────────────────
  private promptPermission(req: PromptRequest): void {
    this.ui.webContents.send('permission', req);
  }

  // ───────────────────────────── extensions ─────────────────────────────
  /** Installed extensions with their permission audit (for the UI and reports). */
  private extensionRows() {
    return this.extensions.list().map(e => {
      const m = e.manifest as ExtManifest | undefined;
      return {
        id: e.id, name: e.name, version: e.version, description: m?.description,
        optionsUrl: optionsUrlOf(e.id, m), ...classifyManifest(m ?? {}),
      };
    });
  }

  /** Called by the Web Store installer before any extension is added. */
  private async confirmInstall(req: InstallRequest): Promise<boolean> {
    if (!isExtensionAllowed(req.id, this.policy)) {
      await dialog.showMessageBox(this.win, {
        type: 'warning', buttons: ['OK'],
        message: `“${req.name}” is blocked by ${this.policy.organization ?? 'your organization'}`,
      });
      return false;
    }
    const { level, findings } = classifyManifest(req.manifest);
    const choice = await dialog.showMessageBox(this.win, {
      type: level === 'high' ? 'warning' : 'question', title: 'Add extension',
      message: `Add “${req.name}” to Arbor?`,
      detail: `It will be able to:\n• ${findings.map(f => f.plain).join('\n• ')}\n\nRisk: ${level.toUpperCase()}`,
      buttons: ['Cancel', 'Add extension'], defaultId: 0, cancelId: 0,
    });
    return choice.response === 1;
  }

  // ───────────────────────────── state & persistence ─────────────────────────────
  private pushState(): void {
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => {
      if (this.ui.webContents.isDestroyed()) return;
      this.ui.webContents.send('state', this.state());
    }, 16);
  }

  private state() {
    const active = this.active;
    return {
      spaces: this.saved.data.spaces,
      activeSpaceId: this.activeSpaceId,
      activeTabId: active?.id,
      tabs: this.tabs.map(t => {
        const wc = t.view?.webContents;
        return {
          id: t.id, spaceId: t.spaceId, title: t.title || prettyUrl(t.url), url: t.url, favicon: t.favicon,
          pinned: t.pinned, loading: t.loading, audible: t.audible, muted: !!wc?.isAudioMuted(), sleeping: !t.view,
          canGoBack: !!wc?.navigationHistory.canGoBack(), canGoForward: !!wc?.navigationHistory.canGoForward(),
          risk: t.risk, warning: t.warning, blocked: wc ? this.shield.blockedFor(wc.id).count : 0,
        };
      }),
      settings: { ...this.settings.data, httpsOnly: this.setting('httpsOnly'), blockTrackers: this.setting('blockTrackers'),
        phishingProtection: this.setting('phishingProtection'), searchEngine: this.setting('searchEngine') },
      theme: this.themeSetting(),
      dark: nativeTheme.shouldUseDarkColors,
      locked: this.lockedKeys(),
      organization: this.policy.organization,
      extensionInstallBlocked: !!this.policy.extensionInstallBlocked,
      version: app.getVersion(),
      updatePolicyLocked: this.policy.disableAutoUpdate === true,
      shield: { ready: !!this.shield.blocker, total: this.shield.totalBlocked },
      split: this.split,
      glanceOpen: !!this.glance,
      maximized: this.win.isMaximized(),
      platform: process.platform,
    };
  }

  private persist(): void {
    this.saved.data.tabs = this.tabs
      .filter(t => /^https?:/.test(t.url))
      .map(t => ({ url: t.url, title: t.title, favicon: t.favicon, spaceId: t.spaceId, pinned: t.pinned }));
    this.saved.save();
  }

  /**
   * WebContentsView pages are NOT destroyed when their window closes; they must be closed explicitly,
   * and the quit must wait until they are gone, otherwise Chromium's shutdown waits on them forever
   * (this surfaced once extensions began holding tab references).
   */
  async shutdown(timeoutMs = 3000): Promise<void> {
    this.persistAll();
    const pages = [this.popup?.view.webContents, this.glance?.view.webContents, ...this.tabs.map(t => t.view?.webContents), this.ui.webContents]
      .filter((wc): wc is WebContents => !!wc && !wc.isDestroyed());
    this.popup = undefined;
    this.glance = undefined;
    const gone = pages.map(wc => new Promise<void>(r => { wc.once('destroyed', () => r()); wc.close({ waitForBeforeUnload: false }); }));
    await Promise.race([Promise.all(gone), new Promise(r => setTimeout(r, timeoutMs))]);
    if (process.env.ARBOR_SELFTEST) console.log('[quit] pages still alive:', pages.filter(wc => !wc.isDestroyed()).length);
  }

  persistAll(): void {
    this.persist();
    this.saved.flush(); this.settings.flush(); this.trail.flush(); this.savedTrails.flush(); this.graphLayout.flush(); this.bookmarks.flush(); this.perms.flush(); this.keymap.flush();
  }

  private restore(): void {
    const { tabs, activeSpaceId } = this.saved.data;
    for (const s of this.saved.data.spaces) s.icon = normalizeSpaceIcon(s.icon);
    for (const t of tabs) this.newTab(t.url, { ...t, background: true, sleeping: true });
    for (const s of this.saved.data.spaces) { const first = this.spaceTabs(s.id)[0]; if (first) this.activeBySpace.set(s.id, first.id); }
    if (!this.spaceTabs(activeSpaceId).length) this.newTab(this.policy.homepage ?? NEWTAB, { spaceId: activeSpaceId });
    else this.activate(this.activeBySpace.get(activeSpaceId)!);
  }

  openExternalUrl(url: string): void { this.newTab(url); this.win.focus(); }

  /** Saves the UI layer plus every visible page with its bounds; scripts/composite.sh stitches them into one image. */
  private async captureLayers(dir: string, name: string): Promise<void> {
    await new Promise(r => setTimeout(r, 150));
    const layers: { file: string; rect: Electron.Rectangle }[] = [];
    const save = async (wc: WebContents, file: string, rect: Electron.Rectangle) => {
      fs.writeFileSync(path.join(dir, file), (await wc.capturePage()).toPNG()); layers.push({ file, rect });
    };
    await save(this.ui.webContents, `${name}.ui.png`, this.ui.getBounds());
    for (const [i, t] of this.tabs.entries()) if (t.view?.getVisible()) await save(t.view.webContents, `${name}.p${i}.png`, t.view.getBounds());
    if (this.glance?.view.getVisible()) await save(this.glance.view.webContents, `${name}.glance.png`, this.glance.view.getBounds());
    if (this.popup?.view.getVisible()) await save(this.popup.view.webContents, `${name}.popup.png`, this.popup.view.getBounds());
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ scale: screen.getPrimaryDisplay().scaleFactor, layers }));
  }

  /**
   * Dev-only: walk through first-run onboarding on a fresh profile and save screenshots (ARBOR_ONBOARD_SHOTS=<dir>).
   * Pair it with ARBOR_IMPORT_HOME=<synthetic home> so the import step reads made-up profiles, never real ones.
   */
  async onboardingTest(dir: string): Promise<void> {
    fs.mkdirSync(dir, { recursive: true });
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    const js = <T = unknown>(code: string) => this.ui.webContents.executeJavaScript(code) as Promise<T>;
    const log = (s: string) => console.log(`[onboard] ${s}`);
    const shot = (name: string) => this.captureLayers(dir, name);
    const key = async (keyCode: string) => {
      this.ui.webContents.sendInputEvent({ type: 'keyDown', keyCode });
      this.ui.webContents.sendInputEvent({ type: 'char', keyCode });
      this.ui.webContents.sendInputEvent({ type: 'keyUp', keyCode });
      await wait(250);
    };
    const step = () => js<string>(`document.querySelector('#ob-steps [aria-current=step]')?.textContent ?? ''`);
    const focused = () => js<string>(`(document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent || document.activeElement?.tagName || '').trim().replace(/\\s+/g, ' ').slice(0, 60)`);
    try {
      await wait(3500);
      log(`fresh profile: firstRunDone=${this.settings.data.firstRunDone} onboardingVisible=${await js(`!document.getElementById('onboarding').classList.contains('hidden')`)} pagesHidden=${this.overlay}`);
      log(`profile dir: ${app.getPath('userData')}`);
      await shot('ob-1-welcome');
      log(`step=${await step()} focus="${await focused()}"`);
      // Keyboard: Tab from the heading reaches "Get started", Enter activates it.
      this.ui.webContents.focus();
      await key('Tab');
      log(`after Tab focus="${await focused()}"`);
      await key('Return'); await wait(700);
      log(`after Enter step=${await step()}`);
      if ((await step()).trim().endsWith('Welcome')) { await js(`document.querySelector('[data-go=search]').click()`); await wait(700); }
      await shot('ob-2-search');
      // Arrow keys move through the engine radio group.
      await js(`document.querySelector('.ob-engine[aria-checked=true]').focus()`);
      await key('Right');
      log(`after ArrowRight checked=${await js(`document.querySelector('.ob-engine[aria-checked=true]')?.dataset.engine`)} focus="${await focused()}"`);
      await js(`document.querySelector('.ob-engine[data-engine=google]').click()`); await wait(200);
      await shot('ob-2b-search-google');
      await js(`document.querySelector('[data-save-engine]').click()`); await wait(1800);
      log(`engine after Continue: ${this.setting('searchEngine')} chosen=${this.settings.data.searchEngineChosen}`);
      log(`detected: ${await js(`[...document.querySelectorAll('.ob-browser')].map(b => b.dataset.id + '[' + [...b.querySelectorAll('input:checked')].map(i => i.dataset.kind).join('+') + ']').join(' ')`)}`);
      await shot('ob-3-import');
      await js(`document.querySelector('[data-import]').click()`);
      await wait(120); await shot('ob-3b-importing');
      for (let i = 0; i < 100 && !(await js<boolean>(`!!document.querySelector('.ob-result')`)); i++) await wait(100);
      await wait(500);
      log(`results: ${JSON.stringify(await js(`[...document.querySelectorAll('.ob-result')].map(r => r.textContent.trim().replace(/\\s+/g, ' '))`))}`);
      log(`stores: bookmarks=${this.bookmarks.count()} trailNodes=${this.trail.snapshot().nodes.length}`);
      await shot('ob-3c-imported');
      await js(`document.querySelector('.ob-browsers').scrollIntoView({ block: 'end' }); document.querySelector('.ob-stage').scrollTop = 1e6`); await wait(300);
      await shot('ob-3d-imported-scrolled');
      // Idempotent: the same import again adds nothing.
      const again = await this.runImport([{ id: 'chrome', bookmarks: true, history: true }, { id: 'firefox', bookmarks: true, history: true }]);
      log(`import again: ${JSON.stringify(Array.isArray(again) ? again.map(r => ({ id: r.id, bookmarks: r.bookmarks, history: r.history })) : again)}`);
      log(`stores after re-import: bookmarks=${this.bookmarks.count()} trailNodes=${this.trail.snapshot().nodes.length}`);
      await js(`document.querySelector('[data-go=done]').click()`); await wait(900);
      await shot('ob-4-done');
      log(`done step keys: ${await js(`[...document.querySelectorAll('.ob-keys kbd')].map(k => k.textContent).join(' | ')`)}`);
      await js(`window.arbor.call('setSetting', 'theme', 'light')`); await wait(700); await shot('ob-4b-done-light');
      await js(`window.arbor.call('setSetting', 'theme', 'dark')`); await wait(500);
      const [w0, h0] = this.win.getSize();
      this.win.setSize(720, 600); await wait(700); await shot('ob-4c-done-narrow'); this.win.setSize(w0, h0); await wait(500);
      await js(`document.querySelector('[data-finish]').click()`); await wait(2500);
      const a = this.active;
      log(`after finish: firstRunDone=${this.settings.data.firstRunDone} overlay=${this.overlay} active=${a?.url} onboardingHidden=${await js(`document.getElementById('onboarding').classList.contains('hidden')`)}`);
      const nt = a?.view?.webContents;
      if (nt) {
        log(`new tab: placeholder="${await nt.executeJavaScript(`document.getElementById('q').placeholder`)}" engine prompt shown=${await nt.executeJavaScript(`!document.getElementById('firstrun').classList.contains('hidden')`)}`);
        // A page (here Arbor's own no-preload new tab) has no bridge, so it cannot start an import.
        log(`page has window.arbor: ${await nt.executeJavaScript(`typeof window.arbor !== 'undefined'`)}`);
        await nt.executeJavaScript(`location.href = 'arbor://settings/import?id=chrome'`).catch(() => {}); await wait(400);
        log(`page tried arbor://settings/import -> importing=${this.importing} bookmarks=${this.bookmarks.count()}`);
      }
      await shot('ob-5-newtab');
      if (nt) {
        log(`new tab home: top=${await nt.executeJavaScript(`document.querySelectorAll('#top-list li').length`)} recent=${await nt.executeJavaScript(`document.querySelectorAll('#recent-list li').length`)} bookmarks=${await nt.executeJavaScript(`document.querySelectorAll('#marks-list li').length`)}`);
        await nt.executeJavaScript(`window.scrollTo(0, 420)`); await wait(400); await shot('ob-5b-newtab-lists');
        await js(`window.arbor.call('setSetting', 'theme', 'light')`); await wait(500);
        await nt.executeJavaScript(`window.scrollTo(0, 0)`); await wait(400); await shot('ob-5c-newtab-light');
        await nt.executeJavaScript(`window.scrollTo(0, 420)`); await wait(400); await shot('ob-5d-newtab-light-lists');
        await nt.executeJavaScript(`window.scrollTo(0, 0)`);
        await js(`window.arbor.call('setSetting', 'theme', 'dark')`); await wait(500);
      }
      // "Run setup again" from the command palette.
      this.ui.webContents.send('command', 'palette'); await wait(600);
      await js(`(() => { const p = document.getElementById('palette-input'); p.value = 'setup'; p.dispatchEvent(new Event('input')); })()`); await wait(500);
      await shot('ob-6-palette-setup');
      await js(`[...document.querySelectorAll('#palette-results .pr')].find(r => r.querySelector('.t')?.textContent === 'Run setup again')?.click()`); await wait(1200);
      log(`rerun open: ${await js(`!document.getElementById('onboarding').classList.contains('hidden')`)} title="${await js(`document.getElementById('ob-title')?.textContent`)}"`);
      await shot('ob-6b-rerun');
      await key('Escape'); await wait(500);
      log(`Escape closes a rerun: ${await js(`document.getElementById('onboarding').classList.contains('hidden')`)}`);
      // The import step again, at a narrow width: everything was imported already.
      this.win.setSize(720, 640); await wait(500);
      await js(`(() => { document.getElementById('open-security').click(); })()`); await wait(700);
      await js(`document.querySelector('[data-sec=data]').click()`); await wait(800);
      await shot('ob-7-settings-data');
      await js(`document.getElementById('imp-browser').click()`); await wait(2000);
      await shot('ob-7b-import-narrow');
      await js(`document.querySelector('[data-import]').click()`);
      for (let i = 0; i < 100 && !(await js<boolean>(`!!document.querySelector('.ob-result')`)); i++) await wait(100);
      await wait(400);
      log(`second import through the UI: ${JSON.stringify(await js(`[...document.querySelectorAll('.ob-result b')].map(r => r.textContent)`))}`);
      await js(`document.querySelector('.ob-stage').scrollTop = 1e6`); await wait(300);
      await shot('ob-7c-reimport-narrow');
      await key('Escape'); await wait(400);
      this.win.setSize(w0, h0); await wait(500);
      // Bookmarks list, opened through its palette command.
      await js(`document.getElementById('open-palette').click()`); await wait(400);
      await js(`(() => { const p = document.getElementById('palette-input'); p.value = 'Bookmarks'; p.dispatchEvent(new Event('input')); })()`); await wait(500);
      await js(`[...document.querySelectorAll('#palette-results .pr')].find(r => r.querySelector('.t')?.textContent === 'Bookmarks')?.click()`); await wait(800);
      log(`bookmarks list rows: ${await js(`document.querySelectorAll('#palette-results .pr').length`)} placeholder="${await js(`document.getElementById('palette-input').placeholder`)}"`);
      await shot('ob-8-bookmarks');
      await this.ui.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await wait(300);
      await js(`(() => { document.getElementById('open-palette').click(); })()`); await wait(400);
      await js(`(() => { const p = document.getElementById('palette-input'); p.value = 'graph'; p.dispatchEvent(new Event('input')); })()`); await wait(600);
      log(`palette "graph" groups: ${await js(`[...document.querySelectorAll('#palette-results .pr-group')].map(g => g.textContent).join(', ')`)}`);
      await shot('ob-9-palette-search');
      await this.ui.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await wait(300);
      // Imported history in the Trail Graph (All range).
      this.ui.webContents.send('command', 'graph'); await wait(1200);
      await js(`document.querySelector('[data-range=all]').click()`); await wait(3500);
      await shot('ob-10-graph-all');
      await this.ui.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await wait(400);
      // Reduced motion: emulate the media feature and open setup again; it must be fully drawn at once.
      const dbg = this.ui.webContents.debugger;
      dbg.attach('1.3');
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      this.ui.webContents.send('command', 'palette'); await wait(300);
      await js(`(() => { const p = document.getElementById('palette-input'); p.value = 'Run setup again'; p.dispatchEvent(new Event('input')); })()`); await wait(400);
      await js(`[...document.querySelectorAll('#palette-results .pr')].find(r => r.querySelector('.t')?.textContent === 'Run setup again')?.click()`); await wait(120);
      log(`reduced motion: matches=${await js(`matchMedia('(prefers-reduced-motion: reduce)').matches`)} card animation=${await js(`getComputedStyle(document.getElementById('ob-card')).animationName`)} ambient animation=${await js(`getComputedStyle(document.querySelector('.ob-amb i')).animationName`)} h1 opacity=${await js(`getComputedStyle(document.getElementById('ob-title')).opacity`)}`);
      await shot('ob-11-reduced-motion');
      dbg.detach();
      await key('Escape');
      log('done');
    } catch (err) {
      log(`error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    }
    app.quit();
  }

  /** Dev-only: drive the UI through its overlays and save screenshots (ARBOR_SELFTEST=<dir>). */
  async selfTest(dir: string): Promise<void> {
    const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    const shot = (name: string) => this.captureLayers(dir, name);
    const ui = (c: string) => this.ui.webContents.send('command', c);
    const setTheme = (t: Theme) => this.ui.webContents.executeJavaScript(`window.arbor.call('setSetting', 'theme', '${t}')`);
    const escape = () => this.ui.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await wait(4000);
    // Every dark shot below is taken under an explicit dark theme, whatever the host's system theme is.
    await setTheme('dark'); await wait(800);
    // New tab page: the first thing a user sees after opening a tab.
    const fresh = this.newTab(); await wait(1500); await shot('0-newtab');
    {
      // Engine picker: the first-run prompt shows on a fresh profile, and choosing from it sets the default engine.
      const nt = fresh.view!.webContents;
      console.log(`[selftest] newtab first-run prompt shown: ${await nt.executeJavaScript(`!document.getElementById('firstrun').classList.contains('hidden')`)}`);
      console.log(`[selftest] newtab placeholder: ${await nt.executeJavaScript(`document.getElementById('q').placeholder`)}`);
      await nt.executeJavaScript(`document.querySelector('#fr-engines .chip[data-id="google"]').click()`); await wait(700);
      console.log(`[selftest] newtab picked -> ${this.setting('searchEngine')} chosen=${this.settings.data.searchEngineChosen} placeholder: ${await nt.executeJavaScript(`document.getElementById('q').placeholder`)}`);
      await nt.executeJavaScript(`(() => { const q = document.getElementById('q'); q.value = 'w mycelium'; q.dispatchEvent(new Event('input')); })()`); await wait(200);
      console.log(`[selftest] newtab hint: ${await nt.executeJavaScript(`document.getElementById('hint').textContent`)}`);
      await shot('0b-newtab-picked');
      await nt.executeJavaScript(`window.scrollTo(0, document.body.scrollHeight)`); await wait(1200); await shot('0c-newtab-cards');
    }
    this.closeTab(fresh.id); await wait(300);
    for (const u of ['https://en.wikipedia.org/wiki/Tree_(graph_theory)', 'https://en.wikipedia.org/wiki/Graph_theory', 'https://news.ycombinator.com'])
      { this.navigate(u); await wait(2500); }
    this.newTab('https://en.wikipedia.org/wiki/Force-directed_graph_drawing', { opener: 'https://en.wikipedia.org/wiki/Graph_theory' });
    await wait(3000);
    // A website must not be able to change the default engine through the new tab's setting URL.
    await this.active!.view!.webContents.executeJavaScript(`location.href = 'arbor://settings/search-engine?id=bing'`).catch(() => {}); await wait(500);
    console.log(`[selftest] engine after a web page tried to set it: ${this.setting('searchEngine')}`);
    this.setDefaultEngine('duckduckgo');
    await shot('1-main');
    ui('security'); await wait(1500); await shot('2-security');
    await this.ui.webContents.executeJavaScript("document.querySelector('[data-sec=shortcuts]').click()");
    this.keymap.set('graph', 'Ctrl+Shift+Y'); await wait(200);
    await this.ui.webContents.executeJavaScript("document.querySelector('[data-sec=protection]').click(); document.querySelector('[data-sec=shortcuts]').click()");
    await wait(800); await shot('2b-shortcuts'); this.keymap.reset();
    ui('palette'); await wait(800); await shot('3-palette');
    ui('graph'); await wait(3500); await shot('4-graph');
    {
      const uj = (code: string) => this.ui.webContents.executeJavaScript(code);
      await uj(`document.getElementById('graph-canvas').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))`);
      await wait(380); await shot('4c-ripple');
      await uj(`document.getElementById('graph-genesis').click()`); await wait(1800); await shot('4d-genesis');
      console.log(`[selftest] genesis: ${await uj(`document.getElementById('graph-when').textContent`)}`);
      await uj(`document.getElementById('graph-genesis').click()`); await wait(300);
      await uj(`(() => { const s = document.getElementById('graph-scrub'); s.value = String(Number(s.max) / 2); s.dispatchEvent(new Event('input')); })()`);
      await wait(800); await shot('4e-genesis-scrub');
      await uj(`document.getElementById('graph-replay-exit').click()`); await wait(600);
    }
    const treeRoot = nodeId('https://en.wikipedia.org/wiki/Tree_(graph_theory)')!;
    const snap = this.trail.snapshot();
    const savedInfo = this.savedTrails.save('Graph theory dive', treeRoot, snap.nodes, snap.edges);
    await this.ui.webContents.executeJavaScript("document.getElementById('graph-trails').click()");
    await wait(800); await shot('4b-trails');
    fs.writeFileSync(path.join(dir, 'trail.md'), trailToMarkdown(this.savedTrails.get(savedInfo.id)!));
    ui('graph'); await wait(500);
    // Glance: preview a link, then promote it into a split view beside the current page.
    await this.openGlance('https://en.wikipedia.org/wiki/Mycorrhizal_network', this.active!); await wait(3500); await shot('6-glance');
    this.promoteGlance(true); await wait(1500); await shot('7-split');
    this.unsplit();
    this.navigate('https://paypa1-secure-login.com/'); await wait(2500); await shot('5-phish');
    try {
      const ses = this.active!.view!.webContents.session;
      await this.extensions.install('eimadpbcbfnmbkopoojfekhnkhdbieeh'); // Dark Reader
      await wait(2000);
      console.log('[selftest] extensions: ' + JSON.stringify(ses.extensions.getAllExtensions().map(e => ({ name: e.name, id: e.id, version: e.version }))));
      this.navigate('https://en.wikipedia.org/wiki/Mycelium'); await wait(4000);
      await shot('8-extension');
      ui('security'); await wait(800);
      await this.ui.webContents.executeJavaScript("document.querySelector('[data-sec=extensions]').click()");
      await wait(1000); await shot('9-extensions');
      // Toolbar popup: close the Security Center, then open Dark Reader's popup from a sidebar-sized anchor.
      ui('security'); await wait(800);
      // Popup host check with a fixture extension we control (Dark Reader's own popup needs
      // chrome.extension.isAllowedFileSchemeAccess, which Electron doesn't implement).
      const fixture = await ses.extensions.loadExtension(path.join(app.getAppPath(), 'test', 'fixtures', 'popup-extension'));
      await wait(800);
      const btn = await this.ui.webContents.executeJavaScript(
        `(() => { const b = [...document.querySelectorAll('#ext-actions button')].find(x => x.title.includes('Arbor popup test')); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
      console.log('[selftest] popup button in sidebar: ' + JSON.stringify(btn));
      this.openActionPopup(fixture.id, btn ?? { x: 20, y: 560, width: 28, height: 28 });
      await wait(2500); await shot('10-popup');
      this.closePopup();
    } catch (err) {
      console.log('[selftest] extension error: ' + (err instanceof Error ? err.stack ?? err.message : String(err)));
    }
    // Updates card: a dev build with no network, so the status shows the disabled reason.
    await this.ui.webContents.executeJavaScript("document.getElementById('open-security').click()");
    await wait(800);
    await this.ui.webContents.executeJavaScript("document.querySelector('[data-sec=protection]').click()");
    await wait(1000);
    await this.ui.webContents.executeJavaScript("document.getElementById('upd-check').scrollIntoView({ block: 'center' })");
    await wait(300); await shot('11-updates');
    await this.ui.webContents.executeJavaScript("document.getElementById('sec-close').click()");
    await wait(300);
    // Search engines and address-bar suggestions. Everything goes through the UI's own IPC (window.arbor.call).
    const js = (code: string) => this.ui.webContents.executeJavaScript(code);
    const added = await js(`window.arbor.call('addEngine', { name: 'SearXNG (example)', url: 'https://searx.example.org/search?q=%s', keyword: 'sx' })`);
    console.log(`[selftest] add engine: ${added ?? 'ok'}`);
    const info = await js(`window.arbor.call('listEngines')`) as { engines: unknown[] };
    console.log(`[selftest] engines: ${info.engines.length}`);
    this.ui.webContents.focus();
    await js(`(() => { const u = document.getElementById('url'); u.focus(); u.value = 'gra'; u.dispatchEvent(new Event('input')); })()`);
    await wait(800); await shot('12-suggest');
    console.log(`[selftest] suggest open: ${await js(`!document.getElementById('suggest').classList.contains('hidden')`)}`);
    await js(`document.getElementById('url').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await wait(200);
    console.log(`[selftest] suggest closed after Escape: ${await js(`document.getElementById('suggest').classList.contains('hidden')`)}`);
    await js(`(() => { const u = document.getElementById('url'); u.focus(); u.value = 'w mycelium'; })()`);
    console.log(`[selftest] resolve "w mycelium" -> ${this.resolveInput('w mycelium')}`);
    console.log(`[selftest] resolve "node.js tutorial" -> ${this.resolveInput('node.js tutorial')}`);
    await js(`document.getElementById('url').blur()`);
    await js(`document.getElementById('open-security').click()`);
    await wait(600);
    await js(`document.querySelector('[data-sec=protection]').click()`);
    await wait(800);
    await js(`document.getElementById('search-sec').scrollIntoView({ block: 'start' })`);
    await wait(300); await shot('13-search-settings');
    await js(`document.getElementById('sec-close').click()`);
    await wait(300);
    // Light theme, through the same IPC the Security Center's Appearance control uses.
    await setTheme('light'); await wait(800);
    const probe = (code: string) => this.ui.webContents.executeJavaScript(code) as Promise<string>;
    console.log(`[selftest] light: dataset=${await probe(`document.documentElement.dataset.theme`)} body=${await probe(`getComputedStyle(document.body).backgroundColor`)} nativeDark=${nativeTheme.shouldUseDarkColors}`);
    await shot('14-light-main');
    ui('palette'); await wait(800); await shot('15-light-palette'); await escape(); await wait(300);
    ui('security'); await wait(1500);
    await js(`document.querySelector('[data-sec=site]').click()`); await wait(800); await shot('16-light-security');
    await js(`document.getElementById('sec-close').click()`); await wait(300);
    ui('graph'); await wait(3500); await shot('17-light-graph'); await escape(); await wait(300);
    const lightTab = this.newTab(); await wait(1200); await shot('18-light-newtab'); this.closeTab(lightTab.id); await wait(300);
    ui('security'); await wait(1200);
    await js(`document.querySelector('[data-sec=data]').click()`); await wait(800); await shot('19-light-data');
    await js(`document.getElementById('sec-close').click()`); await wait(300);
    // Narrow window: toolbar labels collapse to icons.
    const [w0, h0] = this.win.getSize(); this.win.setSize(900, 640); await wait(800); await shot('20-narrow'); this.win.setSize(w0, h0); await wait(300);
    await setTheme('system'); await wait(500);
    console.log(`[selftest] theme restored: ${await js(`window.arbor.call('getState').then(s => s.settings.theme)`)}`);
    console.log('[selftest] done');
    app.quit();
  }

  // ───────────────────────────── onboarding & import ─────────────────────────────
  /** What the onboarding screens need: the engine picker (same list and rules as the new tab) and the platform. */
  private onboardingInfo() {
    const rows = this.engineRows();
    const defaultId = this.setting('searchEngine');
    return {
      engines: pickerEngines(rows, defaultId).map(e => ({ id: e.id, name: e.name })),
      defaultId, locked: this.lockedKeys().includes('searchEngine'), platform: process.platform,
    };
  }

  /**
   * Where to look for other browsers: the standard per-platform locations under the user's home directory.
   * ARBOR_IMPORT_HOME (development builds only) points the lookup at a synthetic home for tests.
   */
  private importDirs(): BaseDirs {
    const fake = !app.isPackaged ? process.env.ARBOR_IMPORT_HOME : undefined;
    return fake ? baseDirs(process.platform, fake) : baseDirs(process.platform, os.homedir(), process.env);
  }

  private async detectImportable(): Promise<DetectedBrowser[]> {
    const found = await detectBrowsers(process.platform, this.importDirs()).catch(() => [] as FoundBrowser[]);
    // The UI gets names and what is available, never file paths.
    return found.map(({ id, name, bookmarks, history, note }) => ({ id, name, bookmarks, history, ...(note ? { note } : {}) }));
  }

  /**
   * Imports bookmarks and history from the selected browsers, one after another, reporting progress to the UI.
   * Selections name a browser id only: the profile path is resolved again here, so the UI cannot point the import
   * at an arbitrary file. Only bookmarks and history are read (see import-job.ts).
   */
  private async runImport(raw: unknown): Promise<ImportResult[] | string> {
    if (this.importing) return 'An import is already running.';
    const ids = new Set(IMPORT_BROWSERS.map(b => b.id as string));
    const seen = new Set<string>();
    const sel = (Array.isArray(raw) ? raw : [])
      .filter((x): x is ImportSelection => !!x && typeof x === 'object' && ids.has((x as ImportSelection).id))
      .filter(x => !seen.has(x.id) && !!seen.add(x.id))
      .map(x => ({ id: x.id, bookmarks: x.bookmarks === true, history: x.history === true }))
      .filter(x => x.bookmarks || x.history);
    if (!sel.length) return [];
    this.importing = true;
    const send = (id: string, phase: ImportPhase, done = 0, total = 0) => {
      if (!this.ui.webContents.isDestroyed()) this.ui.webContents.send('import', { id, phase, done, total });
    };
    const results: ImportResult[] = [];
    try {
      const found = await detectBrowsers(process.platform, this.importDirs());
      const spaceId = this.saved.data.spaces.some(s => s.id === 'personal') ? 'personal' : this.activeSpaceId;
      for (const s of sel) {
        const b = found.find(f => f.id === s.id);
        const name = b?.name ?? IMPORT_BROWSERS.find(x => x.id === s.id)!.name;
        if (!b?.profile) { results.push({ id: s.id, name, errors: ['Not found on this computer.'] }); send(s.id, 'error'); continue; }
        const res: ImportResult = { id: b.id, name, errors: [] };
        try {
          const r = await readProfile({
            family: b.family, profile: b.profile, name,
            bookmarks: s.bookmarks && b.bookmarks, history: s.history && b.history, historyLimit: HISTORY_IMPORT_LIMIT,
          }, path.join(__dirname, 'import-worker.js'), phase => send(b.id, phase));
          res.errors.push(...r.errors);
          send(b.id, 'saving', 0, r.pages?.length ?? 0);
          if (r.bookmarks) res.bookmarks = this.bookmarks.import(r.bookmarks, b.id);
          if (r.pages) res.history = await this.trail.importPages(r.pages, spaceId, done => send(b.id, 'saving', done, r.pages!.length));
        } catch (err) {
          res.errors.push(`Could not read ${name} (${String((err as Error)?.message ?? err).slice(0, 120)}).`);
        }
        send(b.id, res.bookmarks || res.history ? 'done' : 'error');
        results.push(res);
      }
      this.trail.flush(); this.bookmarks.flush();
      // Open new tabs show top sites and bookmarks; let them pick up what was just imported.
      this.refreshNewTabs();
    } finally {
      this.importing = false;
    }
    return results;
  }

  /** Marks onboarding done and leaves the user on a new tab. */
  private finishOnboarding(): void {
    this.settings.data.firstRunDone = true;
    this.settings.flush();
    const a = this.active;
    if (!a || !a.url.startsWith(NEWTAB)) this.newTab();
    this.pushState();
  }

  // ───────────────────────────── IPC from the UI ─────────────────────────────
  private registerIpc(): void {
    const api: Record<string, (...a: never[]) => unknown> = {
      getState: () => this.state(),
      newTab: (url?: string) => this.newTab(url ? this.resolveInput(url) : NEWTAB),
      closeTab: (id: number) => this.closeTab(id),
      activateTab: (id: number) => this.activate(id),
      navigate: (input: string) => this.navigate(input),
      back: () => this.active?.view?.webContents.navigationHistory.goBack(),
      forward: () => this.active?.view?.webContents.navigationHistory.goForward(),
      reload: () => this.active?.view?.webContents.reload(),
      stop: () => this.active?.view?.webContents.stop(),
      togglePin: (id: number) => { const t = this.tabs.find(x => x.id === id); if (t) { t.pinned = !t.pinned; this.pushState(); this.persist(); } },
      toggleMute: (id: number) => { const wc = this.tabs.find(x => x.id === id)?.view?.webContents; if (wc) { wc.setAudioMuted(!wc.isAudioMuted()); this.pushState(); } },
      sleepTab: (id: number) => { const t = this.tabs.find(x => x.id === id); if (t && t !== this.active) this.sleep(t); },
      moveTab: (id: number, beforeId: number | null) => {
        const i = this.tabs.findIndex(t => t.id === id);
        if (i < 0) return;
        const [t] = this.tabs.splice(i, 1);
        const j = beforeId === null ? -1 : this.tabs.findIndex(x => x.id === beforeId);
        if (j < 0) this.tabs.push(t); else this.tabs.splice(j, 0, t);
        this.pushState(); this.persist();
      },
      moveTabToSpace: (id: number, spaceId: string) => {
        const t = this.tabs.find(x => x.id === id);
        if (!t || t.spaceId === spaceId) return;
        // Spaces are isolated containers (separate cookies), so the page is reloaded in the target space.
        const url = t.url; this.closeTab(id); this.newTab(url, { spaceId, background: true });
      },
      switchSpace: (id: string) => this.switchSpace(id),
      createSpace: (name: string, icon: string, color: string) => {
        const id = `${Date.now().toString(36)}`;
        this.saved.data.spaces.push({ id, name, icon: normalizeSpaceIcon(icon), color });
        this.switchSpace(id);
        this.newTab();
      },
      updateSpace: (id: string, patch: Partial<Space>) => {
        const s = this.saved.data.spaces.find(x => x.id === id);
        if (s) { Object.assign(s, { name: patch.name ?? s.name, icon: patch.icon === undefined ? s.icon : normalizeSpaceIcon(patch.icon), color: patch.color ?? s.color }); this.persist(); this.pushState(); }
      },
      deleteSpace: (id: string) => {
        const spaces = this.saved.data.spaces;
        if (spaces.length <= 1) return;
        this.spaceTabs(id).forEach(t => this.closeTab(t.id));
        this.saved.data.spaces = spaces.filter(s => s.id !== id);
        void session.fromPartition(`persist:space-${id}`).clearData();
        if (this.activeSpaceId === id) this.switchSpace(this.saved.data.spaces[0].id);
        this.persist(); this.pushState();
      },
      exportSpaces: async () => {
        const r = await dialog.showSaveDialog(this.win, { defaultPath: 'arbor-spaces.json' });
        if (r.filePath) fs.writeFileSync(r.filePath, JSON.stringify({ arbor: 1, spaces: this.saved.data.spaces, tabs: this.saved.data.tabs }, null, 2));
      },
      importSpaces: async () => {
        const r = await dialog.showOpenDialog(this.win, { filters: [{ name: 'Arbor spaces', extensions: ['json'] }] });
        if (!r.filePaths[0]) return;
        const data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8')) as { spaces: Space[]; tabs: { url: string; title: string; spaceId: string; pinned: boolean }[] };
        for (const s of data.spaces ?? []) if (!this.saved.data.spaces.some(x => x.id === s.id)) this.saved.data.spaces.push({ ...s, icon: normalizeSpaceIcon(s.icon) });
        for (const t of data.tabs ?? []) if (/^https?:/.test(t.url)) this.newTab(t.url, { ...t, background: true, sleeping: true });
        this.persist(); this.pushState();
      },
      glanceClose: () => this.closeGlance(),
      glancePromote: (split?: boolean) => this.promoteGlance(!!split),
      splitWith: (id: number) => this.splitWith(id),
      unsplit: () => this.unsplit(),
      setSplitRatio: (r: number) => { if (this.split) { this.split.ratio = Math.min(0.8, Math.max(0.2, r)); this.layout(); } },
      /**
       * Address-bar suggestions sit over the page. The page is hidden while they are open and a still capture of it
       * stands in, so the page stays visible behind the list without a live view drawing over it.
       */
      setSuggestOpen: async (open: boolean) => {
        const token = ++this.suggestToken;
        if (!open) {
          if (this.suggesting) { this.suggesting = false; this.layout(); }
          return null;
        }
        if (this.suggesting) return null;
        let backdrop = '';
        try {
          const img = await this.active?.view?.webContents.capturePage();
          if (img && !img.isEmpty()) backdrop = `data:image/jpeg;base64,${img.toJPEG(70).toString('base64')}`;
        } catch { /* no page to capture */ }
        if (token !== this.suggestToken) return null;   // closed while capturing
        this.suggesting = true; this.layout();
        return { backdrop, rect: this.contentRect() };
      },
      suggest: (query: string) => this.suggest(String(query ?? '')),
      listEngines: () => ({ engines: this.engineRows(), defaultId: this.setting('searchEngine'), locked: this.lockedKeys().includes('searchEngine') }),
      addEngine: (e: { name: string; url: string; keyword?: string }) => this.saveEngine(undefined, e),
      updateEngine: (id: string, patch: { name?: string; url?: string; keyword?: string }) => this.saveEngine(id, patch),
      removeEngine: (id: string) => this.removeEngine(id),
      setDefaultEngine: (id: string) => this.setDefaultEngine(String(id)),
      setOverlay: (on: boolean) => { if (on) this.closePopup(); this.overlay = on; this.layout(); if (!on) this.active?.view?.webContents.focus(); },
      listActions: () => this.extensions.actions(),
      openActionPopup: (id: string, rect: { x: number; y: number; width: number; height: number }) => this.openActionPopup(id, rect),
      closePopup: () => this.closePopup(true),
      setTopInset: (px: number) => { this.topInset = Math.max(0, Math.min(200, px)); this.layout(); },
      setPeek: (on: boolean) => { this.peek = on; this.layout(); },
      toggleCompact: () => this.toggleCompact(),
      focusPage: () => this.active?.view?.webContents.focus(),
      find: (text: string, forward = true, findNext = false) => {
        const wc = this.active?.view?.webContents;
        if (wc && text) wc.findInPage(text, { forward, findNext });
        else wc?.stopFindInPage('clearSelection');
      },
      stopFind: () => this.active?.view?.webContents.stopFindInPage('clearSelection'),
      palette: (q: string) => ({
        tabs: this.tabs.filter(t => `${t.title} ${t.url}`.toLowerCase().includes(q.toLowerCase())).slice(0, 8)
          .map(t => ({ id: t.id, title: t.title || prettyUrl(t.url), url: t.url, favicon: t.favicon, spaceId: t.spaceId })),
        history: q ? this.trail.search(q, 8) : [],
        bookmarks: q ? this.bookmarks.list(q, 6) : [],
      }),
      // Bookmarks (imported, or added with "Bookmark this page")
      listBookmarks: (q?: string) => ({ items: this.bookmarks.list(String(q ?? '')), total: this.bookmarks.count() }),
      removeBookmark: (id: string) => this.bookmarks.remove(String(id)),
      bookmarkActive: () => {
        const t = this.active;
        if (!t || !/^https?:/.test(t.url)) return { ok: false, message: 'Only web pages can be bookmarked.' };
        if (this.bookmarks.has(t.url)) return { ok: false, message: 'This page is already bookmarked.' };
        this.bookmarks.add(t.url, t.title);
        return { ok: true, message: `Bookmarked “${t.title || prettyUrl(t.url)}”.` };
      },
      // First-run onboarding. Only this UI can call these (see the sender check below), never a web page.
      onboardingInfo: () => this.onboardingInfo(),
      detectBrowsers: () => this.detectImportable(),
      runImport: (sel: ImportSelection[]) => this.runImport(sel),
      finishOnboarding: () => this.finishOnboarding(),
      // Trail graph
      getTrail: () => ({ ...this.trail.snapshot(), open: this.tabs.map(t => ({ id: t.id, url: t.url })) }),
      clearTrail: () => { this.trail.clear(); this.graphLayout.clear(); },
      // Saved graph layout (node positions and pins)
      getGraphLayout: () => this.graphLayout.get(),
      saveGraphLayout: (patch: unknown) => this.graphLayout.save(patch),
      clearGraphLayout: () => this.graphLayout.clear(),
      openUrl: (url: string) => {
        const open = this.tabs.find(t => t.url === url);
        if (open) this.activate(open.id); else this.newTab(url);
      },
      // Saved trails
      saveTrail: (name: string, rootId: string) => {
        const s = this.trail.snapshot();
        return this.savedTrails.save(name.trim() || 'Untitled trail', rootId, s.nodes, s.edges);
      },
      listTrails: () => this.savedTrails.list(),
      deleteTrail: (id: string) => this.savedTrails.remove(id),
      renameTrail: (id: string, name: string) => this.savedTrails.rename(id, name.trim() || 'Untitled trail'),
      reopenTrail: (id: string) => {
        const t = this.savedTrails.get(id);
        if (!t) return undefined;
        const spaceId = Date.now().toString(36);
        this.saved.data.spaces.push({ id: spaceId, name: t.name, icon: 'compass', color: '#4fd1c5' });
        for (const n of subtree(t.rootId, t.nodes, t.edges).nodes) {
          this.newTab(n.url, { spaceId, title: n.title, favicon: n.favicon, background: true, sleeping: true });
        }
        const first = this.spaceTabs(spaceId)[0];
        this.switchSpace(spaceId);
        if (first) this.activate(first.id);
        return spaceId;
      },
      exportTrail: async (id: string) => {
        const t = this.savedTrails.get(id);
        if (!t) return undefined;
        const r = await dialog.showSaveDialog(this.win, {
          defaultPath: `${slugify(t.name)}.md`, filters: [{ name: 'Markdown', extensions: ['md'] }],
        });
        if (!r.filePath) return undefined;
        fs.writeFileSync(r.filePath, trailToMarkdown(t));
        return r.filePath;
      },
      copyTrailMarkdown: (id: string) => {
        const t = this.savedTrails.get(id);
        if (t) clipboard.writeText(trailToMarkdown(t));
      },
      // Updates
      updateStatus: () => this.updater.status,
      checkForUpdates: () => this.updater.check(),
      restartToUpdate: () => this.updater.restartToUpdate(),
      openReleasePage: () => this.updater.openReleasePage(),
      setAutoUpdate: (on: boolean) => this.setAutoUpdate(!!on),
      // Security
      securityReport: () => this.securityReport(),
      // Extensions
      listExtensions: () => this.extensionRows(),
      uninstallExtension: (id: string) => this.extensions.uninstall(id),
      openExtensionOptions: (id: string) => {
        const url = optionsUrlOf(id, this.extensions.manifest(id));
        if (url) this.newTab(url);
      },
      openWebStore: () => this.newTab('https://chromewebstore.google.com/'),
      setSetting: (key: keyof Settings, value: never) => {
        if (key === 'autoUpdate') { this.setAutoUpdate(!!value); return; }
        if (this.lockedKeys().includes(key)) return;
        if (key === 'theme' && !THEMES.includes(value as Theme)) return;
        (this.settings.data as unknown as Record<string, unknown>)[key] = value;
        this.settings.save();
        if (key === 'theme') this.applyTheme();
        this.pushState();
      },
      resetSettings: () => {
        this.settings.data = { ...DEFAULT_SETTINGS, siteAllowlist: [], httpsExceptions: [], searchEngines: [], firstRunDone: true };
        this.keymap.reset();
        this.settings.save(); this.applyTheme(); this.layout(); this.pushState();
        this.updater.start();
      },
      // Keyboard shortcuts
      getKeymap: () => this.keymap.list(),
      setShortcut: (id: string, accel: string | null) => {
        const r = this.keymap.set(id, accel);
        return { error: r.error, stolenFrom: r.stolenFrom && COMMANDS.find(c => c.id === r.stolenFrom)?.label };
      },
      resetShortcuts: (id?: string) => this.keymap.reset(id),
      setRecording: (on: boolean) => { this.recording = !!on; },
      toggleSiteShield: (host: string) => {
        const list = this.settings.data.siteAllowlist;
        const i = list.indexOf(host);
        if (i >= 0) list.splice(i, 1); else list.push(host);
        this.settings.save();
        this.active?.view?.webContents.reload();
      },
      permissionRespond: (id: number, allow: boolean, remember: boolean) => this.perms.respond(id, allow, remember),
      revokePermission: (origin: string, permission?: string) => this.perms.revoke(origin, permission),
      breachCheck: (password: string) => pwnedCount(password),
      proceedAnyway: () => {
        const t = this.active;
        if (t?.warning?.kind !== 'danger') return;
        const url = t.warning.url;
        this.riskBypass.add(hostOf(url));
        t.warning = undefined;
        this.navigate(url, t);
      },
      continueHttp: () => {
        const t = this.active;
        if (t?.warning?.kind !== 'https-failed') return;
        const url = t.warning.httpUrl;
        this.settings.data.httpsExceptions.push(hostOf(url));
        this.settings.save();
        t.warning = undefined; t.httpsFrom = undefined;
        this.navigate(url, t);
      },
      goBackFromWarning: () => {
        const t = this.active;
        if (!t) return;
        t.warning = undefined;
        const wc = t.view?.webContents;
        if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); else this.navigate(NEWTAB, t);
      },
      exportReport: async () => {
        const r = await dialog.showSaveDialog(this.win, { defaultPath: `arbor-security-report-${new Date().toISOString().slice(0, 10)}.json` });
        if (!r.filePath) return;
        const report = {
          generatedAt: new Date().toISOString(), app: `Arbor ${app.getVersion()}`,
          policy: { sources: this.policySources, ...this.policy },
          settings: this.state().settings, trackersBlockedThisSession: this.shield.totalBlocked,
          permissions: this.perms.all(),
          extensions: this.extensionRows().map(({ id, name, version, level, findings }) => ({ id, name, version, level, findings })),
          openTabs: this.tabs.map(t => ({ url: t.url, risk: t.risk?.level ?? 'n/a', reasons: t.risk?.reasons ?? [] })),
        };
        fs.writeFileSync(r.filePath, JSON.stringify(report, null, 2));
        return r.filePath;
      },
      // Window
      minimize: () => this.win.minimize(),
      maximize: () => (this.win.isMaximized() ? this.win.unmaximize() : this.win.maximize()),
      close: () => this.win.close(),
    };
    ipcMain.handle('arbor:call', (e, method: string, ...args: any[]) => {
      if (e.sender !== this.ui.webContents) throw new Error('forbidden');
      const fn = Object.hasOwn(api, method) ? api[method] : undefined;
      if (!fn) throw new Error(`unknown method ${method}`);
      return fn(...(args as never[]));
    });
  }

  private securityReport() {
    const t = this.active;
    const wc = t?.view?.webContents;
    const url = t?.url ?? '';
    const host = hostOf(url);
    const https = url.startsWith('https:');
    const blocked = wc ? this.shield.blockedFor(wc.id) : { count: 0, hosts: [] };
    const risk = t?.risk;
    const granted = /^https?:/.test(url) ? this.perms.forOrigin(url) : {};
    const allowList = Object.entries(granted).filter(([, d]) => d === 'allow').map(([p]) => p);

    // Shield score: start at 100, subtract for each weakness we can observe.
    let score = 100;
    const notes: string[] = [];
    if (!/^https?:/.test(url)) { score = 100; notes.push('Internal Arbor page'); }
    else {
      if (!https) { score -= 40; notes.push('Connection is not encrypted (HTTP)'); }
      if (risk?.level === 'danger') { score -= 50; } else if (risk?.level === 'caution') score -= 15;
      risk?.reasons.forEach(r => notes.push(r));
      if (blocked.count > 20) { score -= 10; notes.push(`Heavy tracking: ${blocked.count} trackers blocked`); }
      else if (blocked.count > 0) notes.push(`${blocked.count} tracker${blocked.count > 1 ? 's' : ''} blocked`);
      if (allowList.length) { score -= 5 * allowList.length; notes.push(`Has access to: ${allowList.join(', ')}`); }
      if (this.settings.data.siteAllowlist.includes(host)) { score -= 10; notes.push('Shield is turned off for this site'); }
    }
    score = Math.max(0, Math.min(100, score));
    const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
    return {
      url, host, https, grade, score, notes, risk, blocked,
      shieldOff: this.settings.data.siteAllowlist.includes(host),
      sitePermissions: granted,
      permissions: this.perms.all(),
      totalBlocked: this.shield.totalBlocked,
      extensions: this.extensionRows().map(({ id, name, version, level, findings }) => ({ id, name, version, level, findings })),
      policy: { organization: this.policy.organization, sources: this.policySources, keys: Object.keys(this.policy) },
    };
  }
}

function optionsUrlOf(id: string, m: ExtManifest | undefined): string | undefined {
  const page = (m?.options_ui as { page?: unknown } | undefined)?.page ?? m?.options_page;
  return typeof page === 'string' && page ? `chrome-extension://${id}/${page.replace(/^\/+/, '')}` : undefined;
}
function hostOf(u: string): string { try { return new URL(u).hostname; } catch { return ''; } }
function clamp(v: number, lo: number, hi: number): number { return Math.max(lo, Math.min(hi, v)); }
function prettyUrl(u: string): string {
  if (u.startsWith(NEWTAB)) return 'New Tab';
  try { const x = new URL(u); return x.hostname.replace(/^www\./, '') + (x.pathname === '/' ? '' : x.pathname); } catch { return u; }
}
/** Drop the Electron/app tokens so sites (e.g. Google sign-in) treat Arbor as the Chromium it is. */
export function cleanUA(ua: string): string { return ua.replace(/\s(Electron|arbor|Arbor)\/\S+/g, ''); }
