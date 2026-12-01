import { TrailGraph, timeAgo, PATH_CAP_MAX, type GNodeIn, type GEdgeIn, type ReplayState, type ToolsState, type NodeRef } from './graph';
import type { LayoutMap } from '../shared/graph-tools';
import { accelFrom, formatAccel } from '../shared/accel';
import { statusText, type UpdateStatus } from '../shared/update';
import { ICONS, SPACE_ICONS } from './icons';
import { createOnboarding } from './onboarding';
import type { Bookmark } from '../shared/import';

// ───────────────────────────── bridge types ─────────────────────────────
interface Space { id: string; name: string; color: string; icon: string }
interface Risk { level: 'safe' | 'caution' | 'danger'; reasons: string[]; displayHost: string; imitates?: string }
interface TabInfo {
  id: number; spaceId: string; title: string; url: string; favicon?: string; pinned: boolean; loading: boolean;
  audible: boolean; muted: boolean; sleeping: boolean; canGoBack: boolean; canGoForward: boolean; risk?: Risk; blocked: number;
  warning?: { kind: 'https-failed'; httpUrl: string } | { kind: 'danger'; url: string; risk: Risk };
}
interface State {
  spaces: Space[]; activeSpaceId: string; activeTabId?: number; tabs: TabInfo[];
  settings: { httpsOnly: boolean; blockTrackers: boolean; phishingProtection: boolean; searchEngine: string; compact: boolean; siteAllowlist: string[]; httpsExceptions: string[]; autoUpdate: boolean; theme: Theme; firstRunDone?: boolean };
  /** The effective theme: the setting, or the OS when the setting is 'system'. */
  dark: boolean;
  split?: { a: number; b: number; ratio: number }; glanceOpen: boolean;
  locked: string[]; organization?: string; extensionInstallBlocked?: boolean; shield: { ready: boolean; total: number }; maximized: boolean; platform: string;
  version: string; updatePolicyLocked: boolean;
}
type Theme = 'system' | 'light' | 'dark';
const THEME_LABEL: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' };
interface PermissionPrompt { id: number; origin: string; permission: string; detail: string }
declare global {
  interface Window { arbor: { call<T = unknown>(method: string, ...args: unknown[]): Promise<T>; on(event: string, cb: (...a: any[]) => void): void } }
}
const api = window.arbor;
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;

// ───────────────────────────── icons ─────────────────────────────
const icon = (name: string) => `<svg viewBox="0 0 24 24" class="i">${ICONS[name] ?? ''}</svg>`;
/** Arbor's own mark (the tree). Used for the logo only; everything else uses the Lucide set. */
const ARBOR_MARK = '<svg viewBox="0 0 24 24" class="mark"><path d="M12 22v-7"/><path d="M12 15l-4-4M12 13l4-4"/><circle cx="12" cy="6" r="4"/></svg>';
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

// ───────────────────────────── motion helpers ─────────────────────────────
const motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const reducedMotion = () => motionQuery.matches;
const SPRING = 'cubic-bezier(.22, 1, .36, 1)'; // no overshoot: chrome motion is 120-180ms ease-out
const EASE_OUT = 'cubic-bezier(.22, 1, .36, 1)';
const CLOSE_MS = 140;
const closeTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
/** Shows or hides a floating surface. Hiding plays a short exit (the .closing class) before display:none lands. */
function setShown(el: HTMLElement, show: boolean): void {
  clearTimeout(closeTimers.get(el));
  if (show) { el.classList.remove('closing'); el.classList.remove('hidden'); return; }
  if (el.classList.contains('hidden')) { el.classList.remove('closing'); return; }
  if (reducedMotion()) { el.classList.remove('closing'); el.classList.add('hidden'); return; }
  el.classList.add('closing');
  closeTimers.set(el, setTimeout(() => { el.classList.remove('closing'); el.classList.add('hidden'); }, CLOSE_MS));
}
const isShown = (el: HTMLElement) => !el.classList.contains('hidden') && !el.classList.contains('closing');
/** Restarts a one-shot CSS animation class (used for the space-switch crossfade). */
function replay(el: HTMLElement, cls: string): void {
  if (reducedMotion()) return;
  el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls);
  el.addEventListener('animationend', () => el.classList.remove(cls), { once: true });
}
// The ambient background and other loops rest while the window is hidden.
const syncPaused = () => document.body.classList.toggle('paused', document.hidden);
document.addEventListener('visibilitychange', syncPaused);
syncPaused();

// ───────────────────────────── state ─────────────────────────────
let S: State;
let permQueue: PermissionPrompt[] = [];
let find: { open: boolean; text: string; active: number; matches: number } = { open: false, text: '', active: 0, matches: 0 };
let overlay: 'palette' | 'graph' | 'security' | 'dialog' | 'onboarding' | null = null;
let lastInset = -1;
let U: UpdateStatus | undefined;   // latest update status from the main process
const NEWTAB = 'arbor://pages/newtab.html';

const activeTab = () => S?.tabs.find(t => t.id === S.activeTabId);
const spaceColor = (id: string) => S.spaces.find(s => s.id === id)?.color ?? '#888';

// ───────────────────────────── static wiring ─────────────────────────────
// Toolbar and sidebar buttons carry a visible label (.lbl) next to the icon (.ic); see style.css for when labels collapse.
$('#back .ic').innerHTML = icon('arrow-left');
$('#forward .ic').innerHTML = icon('arrow-right');
$('#reload .ic').innerHTML = icon('rotate-cw');
$('#reveal .ic').innerHTML = icon('panel-left');
$('#newtab .ic').innerHTML = icon('plus');
$('#open-graph .ic').innerHTML = icon('waypoints');
$('#open-security').insertAdjacentHTML('afterbegin', icon('shield-check'));
$('#open-palette .ic').innerHTML = icon('command');
$('#toggle-compact .ic').innerHTML = icon('panel-left');
$('.logo').innerHTML = ARBOR_MARK;
$('.shield-logo').innerHTML = icon('shield');
$('#glance-close').innerHTML = icon('x');
$('#graph-close').innerHTML = icon('x');
$('#sec-close').innerHTML = icon('x');

document.querySelectorAll<HTMLButtonElement>('[data-win]').forEach(b => b.onclick = () => api.call(b.dataset.win!));
$('#back').onclick = () => api.call('back');
$('#forward').onclick = () => api.call('forward');
$('#reload').onclick = () => api.call(activeTab()?.loading ? 'stop' : 'reload');
$('#newtab').onclick = () => { api.call('newTab'); focusUrl(); };
$('#open-graph').onclick = () => openGraph();
$('#open-security').onclick = () => openSecurity('site');
$('#siteshield').onclick = () => openSecurity('site');
$('#open-palette').onclick = () => openPalette();
$('#toggle-compact').onclick = () => api.call('toggleCompact');
$('#reveal').onclick = () => api.call('toggleCompact');
$('#toolbar').addEventListener('dblclick', e => { if (e.target === e.currentTarget) api.call('maximize'); });
$('.sbhead').addEventListener('dblclick', e => { if (e.target === e.currentTarget) api.call('maximize'); });

// Compact mode: hovering the left edge peeks the sidebar.
$('#edge').addEventListener('mouseenter', () => { document.body.classList.add('peek'); api.call('setPeek', true); });
$('#sidebar').addEventListener('mouseleave', () => {
  if (!document.body.classList.contains('peek') || overlay || document.activeElement === urlInput) return;
  document.body.classList.remove('peek'); api.call('setPeek', false);
});

// URL bar
const urlInput = $<HTMLInputElement>('#url');
function focusUrl() { urlInput.focus(); urlInput.select(); }
function displayUrl(u?: string) {
  if (!u || u.startsWith(NEWTAB)) return '';
  if (u.startsWith('arbor://pages/warning')) return new URL(u).searchParams.get('host') ?? '';
  try { const x = new URL(u); return x.protocol.startsWith('http') ? x.host.replace(/^www\./, '') + (x.pathname !== '/' ? x.pathname : '') : u; } catch { return u; }
}
/** The unfocused address: host in full colour, path and query dimmed, no scheme and no www. */
function prettyHtml(u?: string): string {
  if (!u) return '';
  if (u.startsWith(NEWTAB)) return '<b>New tab</b>';
  if (u.startsWith('arbor://')) return `<b>${esc(displayUrl(u))}</b>`;
  try {
    const x = new URL(u);
    if (!x.protocol.startsWith('http')) return esc(u);
    const rest = (x.pathname === '/' ? '' : x.pathname) + x.search + x.hash;
    return `<b>${esc(x.host.replace(/^www\./, ''))}</b>${esc(rest)}`;
  } catch { return esc(u); }
}
urlInput.addEventListener('focus', () => {
  const t = activeTab(); urlInput.value = t && !t.url.startsWith(NEWTAB) ? t.url : ''; urlInput.select();
  void refreshEngines();
});
urlInput.addEventListener('blur', () => {
  urlInput.value = displayUrl(activeTab()?.url); $('#urlpretty').innerHTML = prettyHtml(activeTab()?.url);
  clearChip();
  setTimeout(() => { if (document.activeElement !== urlInput) closeSuggest(); }, 120);
});
urlInput.addEventListener('input', () => {
  // "w " (a keyword and a space) turns into a chip, so the query after it goes to that engine.
  if (!chip) {
    const m = /^!?(\S+) $/.exec(urlInput.value);
    const hit = m ? engineByKeyword(m[1]!) : undefined;
    if (hit) { chip = hit; urlInput.value = ''; renderChip(); }
  }
  scheduleSuggest();
});
urlInput.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (sugOpen) { e.preventDefault(); moveSuggest(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'ArrowDown' && (urlInput.value.trim() || chip)) { e.preventDefault(); scheduleSuggest(); }
  } else if (e.key === 'Enter' && sugOpen && sugItems[sugSel]) {
    e.preventDefault(); void chooseSuggest(sugItems[sugSel]!);
  } else if (e.key === 'Escape') {
    if (sugOpen) { e.preventDefault(); closeSuggest(); }
    else { urlInput.blur(); api.call('focusPage'); }
  } else if (e.key === 'Backspace' && chip && !urlInput.value) {
    e.preventDefault(); clearChip(); scheduleSuggest();
  }
});
$<HTMLFormElement>('#urlform').onsubmit = e => {
  e.preventDefault();
  if (!urlInput.value.trim()) return;
  const v = queryText();
  closeSuggest(); clearChip();
  api.call('navigate', v);
  urlInput.blur();
};

// ───────────────────────────── address-bar suggestions ─────────────────────────────
// The list is an HTML panel under the field. The page is hidden while it is open and a still capture of it
// stands in behind the list (main process: setSuggestOpen), so nothing live draws over the list.
interface Suggestion { kind: 'tab' | 'history' | 'trail' | 'search' | 'url'; title: string; url: string; tabId?: number; engine?: string; favicon?: string }
interface EngineRow { id: string; name: string; url: string; keyword?: string; builtin?: boolean; managed: boolean }
interface EnginesInfo { engines: EngineRow[]; defaultId: string; locked: boolean }
interface Rect { x: number; y: number; width: number; height: number }
let engines: EngineRow[] = [];
let chip: EngineRow | null = null;   // a keyword typed followed by a space, shown as "Search Wikipedia"
let sugItems: Suggestion[] = [];
let sugSel = 0;
let sugOpen = false;
let sugSeq = 0;                       // bumps on every keystroke and close, so late answers are dropped
let sugTimer: ReturnType<typeof setTimeout> | undefined;
const sugEl = $('#suggest');
const sugBg = $<HTMLImageElement>('#suggest-bg');
const chipEl = $('#engchip');

async function refreshEngines(): Promise<void> {
  try { engines = (await api.call<EnginesInfo>('listEngines')).engines; } catch { /* keep the last list */ }
}
void refreshEngines();
addEventListener('resize', () => { if (sugOpen) drawSuggest(); });

const engineByKeyword = (k: string) => engines.find(e => !!e.keyword && e.keyword.replace(/^!/, '').toLowerCase() === k.toLowerCase());
function renderChip() { chipEl.textContent = `Search ${chip!.name}`; chipEl.title = 'Backspace clears it'; chipEl.classList.remove('hidden'); }
function clearChip() { chip = null; chipEl.textContent = ''; chipEl.classList.add('hidden'); }
/** With a chip the text is "<keyword> <query>", which the main process routes like a typed keyword. */
function queryText(): string { return chip ? `${chip.keyword ?? ''} ${urlInput.value}`.trim() : urlInput.value.trim(); }

function scheduleSuggest() { clearTimeout(sugTimer); sugTimer = setTimeout(() => void updateSuggest(), 60); }
async function updateSuggest() {
  const seq = ++sugSeq;
  const q = urlInput.value.trim() ? queryText() : '';
  const items = q ? await api.call<Suggestion[]>('suggest', q).catch(() => [] as Suggestion[]) : [];
  if (seq !== sugSeq) return;   // a newer keystroke or a close superseded this answer
  sugItems = items; sugSel = 0;
  if (!items.length) { closeSuggest(); return; }
  if (!sugOpen) {
    sugOpen = true;
    void api.call<{ backdrop: string; rect: Rect } | null>('setSuggestOpen', true).then(bg => { if (bg && sugOpen) showBackdrop(bg); });
  }
  drawSuggest();
}
function showBackdrop(bg: { backdrop: string; rect: Rect }) {
  if (!bg.backdrop) return;
  sugBg.src = bg.backdrop;
  Object.assign(sugBg.style, { left: `${bg.rect.x}px`, top: `${bg.rect.y}px`, width: `${bg.rect.width}px`, height: `${bg.rect.height}px` });
  sugBg.classList.remove('hidden');
}
function drawSuggest() {
  if (!sugOpen || !sugItems.length) { sugEl.classList.add('hidden'); return; }
  const r = $('#urlform').getBoundingClientRect();
  Object.assign(sugEl.style, { left: `${r.left}px`, width: `${r.width}px` });
  sugEl.replaceChildren(...sugItems.map((it, i) => suggestRow(it, i)));
  sugEl.classList.remove('hidden');
}
function suggestRow(it: Suggestion, i: number): HTMLElement {
  const row = document.createElement('div');
  row.className = `pr${i === sugSel ? ' sel' : ''}`;
  row.setAttribute('role', 'option');
  row.append(suggestIcon(it));
  const t = document.createElement('span'); t.className = 't'; t.textContent = it.title; row.append(t);
  const u = document.createElement('span'); u.className = 'u'; u.textContent = suggestUrl(it); row.append(u);
  if (it.kind === 'tab') { const h = document.createElement('span'); h.className = 'sg-hint'; h.textContent = 'Switch to tab'; row.append(h); }
  row.onmousedown = e => e.preventDefault();   // keeps focus in the field so the click lands before blur closes the list
  row.onmouseenter = () => { sugSel = i; markSel(); };
  row.onclick = () => void chooseSuggest(it);
  return row;
}
function suggestIcon(it: Suggestion): HTMLElement {
  const wrap = document.createElement('span'); wrap.className = 'sg-ic';
  if (it.favicon && (it.kind === 'tab' || it.kind === 'history' || it.kind === 'trail')) {
    const img = document.createElement('img'); img.src = it.favicon; img.alt = '';
    img.onerror = () => { wrap.innerHTML = icon('globe'); };
    wrap.append(img);
  } else wrap.innerHTML = icon(it.kind === 'search' ? 'search' : it.kind === 'url' ? 'arrow-up-right' : 'globe');
  return wrap;
}
function suggestUrl(it: Suggestion): string {
  try {
    const x = new URL(it.url);
    return x.host.replace(/^www\./, '') + (x.pathname === '/' ? '' : x.pathname) + (it.kind === 'search' ? x.search : '');
  } catch { return it.url; }
}
function markSel() { sugEl.querySelectorAll('.pr').forEach((x, j) => x.classList.toggle('sel', j === sugSel)); }
function moveSuggest(d: number) {
  if (!sugItems.length) return;
  sugSel = (sugSel + d + sugItems.length) % sugItems.length;
  markSel();
  sugEl.querySelectorAll('.pr')[sugSel]?.scrollIntoView({ block: 'nearest' });
}
function closeSuggest() {
  clearTimeout(sugTimer);
  sugSeq++;
  sugItems = [];
  sugEl.classList.add('hidden');
  sugBg.classList.add('hidden');
  if (sugOpen) { sugOpen = false; void api.call('setSuggestOpen', false); }
}
async function chooseSuggest(it: Suggestion) {
  closeSuggest(); clearChip();
  urlInput.blur();
  if (it.kind === 'tab' && it.tabId !== undefined) void api.call('activateTab', it.tabId);
  else void api.call('navigate', it.url);
}

document.addEventListener('keydown', e => {
  // Onboarding covers everything; Escape is its own business (it closes only a re-run).
  if (overlay === 'onboarding') { if (e.key === 'Escape') { e.preventDefault(); onboarding.escape(); } return; }
  // The Save-trail dialog sits on top of the graph: Escape closes only it.
  if (e.key === 'Escape' && trailDialog) { e.preventDefault(); hideTrailDialog(); }
  else if (e.key === 'Escape' && isShown($('#graph-menu'))) { hideGraphMenu(); }
  // In the graph, Escape first clears the path finder, then focus mode, then the selection.
  else if (e.key === 'Escape' && overlay === 'graph' && graph?.escape()) { e.preventDefault(); }
  else if (e.key === 'Escape' && overlay) { e.preventDefault(); closeOverlay(); }
  else if (e.key === 'Escape' && S?.glanceOpen) { e.preventDefault(); api.call('glanceClose'); }
});

// ───────────────────────────── render ─────────────────────────────
api.on('state', (s: State) => { S = s; render(); maybeOnboard(); });
api.on('command', (c: string) => {
  if (overlay === 'onboarding') return;   // shortcuts wait until setup is finished or skipped
  if (c === 'focus-url') { if (S.settings.compact) peek(); focusUrl(); }
  else if (c === 'palette') openPalette();
  else if (c === 'graph') overlay === 'graph' ? closeOverlay() : openGraph();
  else if (c === 'security') overlay === 'security' ? closeOverlay() : openSecurity('site');
  else if (c === 'find') openFind();
});
api.on('permission', (p: PermissionPrompt) => { permQueue.push(p); renderBanners(); });
api.on('find', (r: { active: number; matches: number }) => { find.active = r.active; find.matches = r.matches; renderBanners(); });
api.on('extensions', () => { void renderActions(); });
api.on('update', (s: UpdateStatus) => {
  U = s; renderUpdatePill();
  if (overlay === 'security' && secTab === 'protection') void renderSecurity();
});
void api.call<UpdateStatus>('updateStatus').then(s => { U = s; renderUpdatePill(); });
void api.call<State>('getState').then(s => { S = s; render(); maybeOnboard(); });

// ───────────────────────────── onboarding ─────────────────────────────
const onboarding = createOnboarding({
  api, icon, esc,
  onActive: on => {
    if (on) { if (overlay && overlay !== 'onboarding') closeOverlay(); closeSuggest(); overlay = 'onboarding'; api.call('setOverlay', true); }
    else if (overlay === 'onboarding') { overlay = null; api.call('setOverlay', false); renderSplitter(); }
  },
});
/** Opens onboarding once at startup on a fresh profile (the main process decides firstRunDone). */
let onboardChecked = false;
function maybeOnboard() {
  if (onboardChecked || !S) return;
  onboardChecked = true;
  if (S.settings.firstRunDone === false) void onboarding.open('welcome');
}
void renderActions();

function peek() { document.body.classList.add('peek'); api.call('setPeek', true); }

let paintedDark: boolean | undefined;
let paintedSpace: string | undefined;
function render() {
  document.documentElement.dataset.theme = S.dark ? 'dark' : 'light';
  if (S.dark !== paintedDark) { paintedDark = S.dark; graph?.refreshPalette(); }
  const space = S.spaces.find(s => s.id === S.activeSpaceId);
  document.documentElement.style.setProperty('--space', space?.color ?? '#6fbf73');
  document.body.classList.toggle('compact', S.settings.compact);
  document.body.classList.toggle('mac', S.platform === 'darwin');
  const sn = $('#spacename');
  const snHtml = space ? `${icon(space.icon)}<span>${esc(space.name)}</span>` : '';
  if (sn.dataset.key !== snHtml) { sn.dataset.key = snHtml; sn.innerHTML = snHtml; if (paintedSpace !== undefined && paintedSpace !== S.activeSpaceId) replay(sn, 'swap'); }
  if (!S.settings.compact) document.body.classList.remove('peek');

  const t = activeTab();
  $<HTMLButtonElement>('#back').disabled = !t?.canGoBack;
  $<HTMLButtonElement>('#forward').disabled = !t?.canGoForward;
  const loading = !!t?.loading;
  const reload = $('#reload');
  if (reload.dataset.loading !== String(loading)) {
    reload.dataset.loading = String(loading);
    $('#reload .ic').innerHTML = icon(loading ? 'x' : 'rotate-cw');
    $('#reload .lbl').textContent = loading ? 'Stop' : 'Reload';
    reload.title = loading ? 'Stop (Esc)' : 'Reload (Ctrl+R)';
    reload.setAttribute('aria-label', loading ? 'Stop' : 'Reload');
  }
  if (document.activeElement !== urlInput) urlInput.value = displayUrl(t?.url);
  $('#urlpretty').innerHTML = prettyHtml(t?.url);

  // Site indicator
  const ind = $('#siteshield');
  let cls = 'internal', ic = 'globe', tip = 'Arbor page';
  if (t && /^https?:/.test(t.url)) {
    if (t.risk?.level === 'danger') { cls = 'danger'; ic = 'triangle-alert'; tip = 'Dangerous site'; }
    else if (!t.url.startsWith('https:')) { cls = 'insecure'; ic = 'lock-open'; tip = 'Not secure (HTTP)'; }
    else if (t.risk?.level === 'caution') { cls = 'caution'; ic = 'triangle-alert'; tip = 'Be careful on this site'; }
    else { cls = ''; ic = 'lock'; tip = `Secure · ${t.blocked} trackers blocked`; }
  }
  ind.className = `site-ind ${cls}`; ind.innerHTML = icon(ic); ind.title = tip; ind.setAttribute('aria-label', `Site security: ${tip}`);

  const tabs = S.tabs.filter(x => x.spaceId === S.activeSpaceId);
  const spaceSwitched = paintedSpace !== undefined && paintedSpace !== S.activeSpaceId;
  paintedSpace = S.activeSpaceId;
  renderPinned(tabs.filter(x => x.pinned));
  renderTabs(tabs.filter(x => !x.pinned), spaceSwitched);
  if (spaceSwitched) { replay($('#tabs'), 'swap'); replay($('#pinned'), 'swap'); }
  renderSpaces();
  const cnt = S.shield.total;
  $('#shieldcount').textContent = cnt ? (cnt > 999 ? `${Math.floor(cnt / 1000)}k` : String(cnt)) : '';
  $('#open-security').title = `Security Center (Ctrl+Shift+S)\n${S.shield.ready ? `${cnt} trackers blocked this session` : 'Loading blocklists…'}`;
  renderBanners();
  renderSplitter();
  if (overlay === 'security') void renderSecurity();
}

// Update pill: sits at the top of the sidebar footer and is hidden unless there is something to act on.
function renderUpdatePill() {
  const el = $('#update-pill');
  const u = U;
  let label = '';
  let action: [string, string] | undefined;
  if (u?.state === 'ready') { label = `Update ready · v${u.version ?? ''}`; action = ['Restart', 'restartToUpdate']; }
  else if (u?.state === 'available') { label = `Arbor v${u.version ?? ''} is available`; action = ['Download', 'openReleasePage']; }
  else if (u?.state === 'downloading') label = `Downloading update… ${Math.round(u.percent ?? 0)}%`;
  el.classList.toggle('hidden', !label);
  if (!label) { el.replaceChildren(); return; }
  const msg = document.createElement('span'); msg.className = 'msg'; msg.textContent = label;
  const btn = document.createElement('button'); btn.className = 'btn primary';
  if (action) { btn.textContent = action[0]; btn.onclick = () => void api.call(action![1]); }
  el.replaceChildren(msg, ...(action ? [btn] : []));
}

// ───────────────────────────── split view divider ─────────────────────────────
const splitter = $('#splitter');
function paneGeometry() {
  const left = S.settings.compact && !document.body.classList.contains('peek') ? 8 : 264;
  const top = 44 + Math.max(0, lastInset);
  return { left, top, width: innerWidth - left - 8, height: innerHeight - top - 8 };
}
function inSplit(id?: number) { return !!S.split && (id === S.split.a || id === S.split.b); }
function renderSplitter() {
  const show = !!S.split && inSplit(S.activeTabId) && !overlay && !S.glanceOpen;
  splitter.classList.toggle('hidden', !show);
  if (!show) return;
  const g = paneGeometry();
  const lw = Math.round((g.width - 8) * S.split!.ratio);
  Object.assign(splitter.style, { left: `${g.left + lw}px`, top: `${g.top}px`, height: `${g.height}px` });
}
splitter.addEventListener('pointerdown', e => {
  splitter.setPointerCapture(e.pointerId); splitter.classList.add('drag');
  const move = (ev: PointerEvent) => {
    const g = paneGeometry();
    const r = Math.min(0.8, Math.max(0.2, (ev.clientX - g.left - 4) / (g.width - 8)));
    S.split!.ratio = r; renderSplitter(); api.call('setSplitRatio', r);
  };
  const up = () => { splitter.classList.remove('drag'); splitter.removeEventListener('pointermove', move); };
  splitter.addEventListener('pointermove', move);
  splitter.addEventListener('pointerup', up, { once: true });
});
splitter.addEventListener('dblclick', () => api.call('setSplitRatio', 0.5).then(() => { S.split!.ratio = 0.5; renderSplitter(); }));
addEventListener('resize', () => S && renderSplitter());

// ───────────────────────────── glance ─────────────────────────────
interface GlanceMsg { open: boolean; backdrop?: string; rect?: { x: number; y: number; width: number; height: number }; url?: string; title?: string; favicon?: string; loading?: boolean }
api.on('glance', (m: GlanceMsg) => {
  $('#glance').classList.toggle('hidden', !m.open);
  if (!m.open) { renderSplitter(); return; }
  if (m.backdrop !== undefined) $<HTMLImageElement>('#glance-bg').src = m.backdrop || '';
  const bar = $('#glance-bar');
  if (m.rect) Object.assign(bar.style, { left: `${m.rect.x}px`, top: `${m.rect.y - 50}px`, width: `${m.rect.width}px` });
  let host = ''; try { host = new URL(m.url ?? '').host.replace(/^www\./, ''); } catch { /* */ }
  $('#glance-title').textContent = m.loading && !m.title ? 'Loading…' : m.title || host;
  $('#glance-url').textContent = m.url ?? '';
  const fav = $('#glance-fav');
  fav.replaceChildren();
  if (m.loading) { const s = document.createElement('span'); s.className = 'spin'; fav.append(s); }
  else if (m.favicon) { const i = document.createElement('img'); i.src = m.favicon; i.className = 'fav'; fav.append(i); }
  else fav.textContent = (host[0] ?? '•').toUpperCase();
  splitter.classList.add('hidden');
});
$('#glance').addEventListener('mousedown', e => { if (e.target === e.currentTarget || e.target === $('#glance-bg')) api.call('glanceClose'); });
$('#glance-close').onclick = () => api.call('glanceClose');
$('#glance-promote').onclick = () => api.call('glancePromote', false);
$('#glance-split').onclick = () => api.call('glancePromote', true);

function favEl(t: TabInfo): HTMLElement {
  if (t.loading) { const s = document.createElement('span'); s.className = 'spin'; return s; }
  if (t.favicon) {
    const img = document.createElement('img'); img.className = 'fav'; img.src = t.favicon;
    img.onerror = () => img.replaceWith(letterFav(t)); return img;
  }
  return letterFav(t);
}
function letterFav(t: TabInfo): HTMLElement {
  const s = document.createElement('span'); s.className = 'fav';
  let h = ''; try { h = new URL(t.url).hostname.replace(/^www\./, ''); } catch { /* */ }
  if (t.url.startsWith(NEWTAB)) s.innerHTML = icon('sprout'); else s.textContent = (h[0] ?? '•').toUpperCase();
  s.style.background = t.url.startsWith(NEWTAB) ? 'var(--surface-3)' : `hsl(${[...h].reduce((a, c) => a + c.charCodeAt(0), 0) % 360} 45% 40%)`;
  return s;
}

function renderPinned(pins: TabInfo[]) {
  const root = $('#pinned');
  root.replaceChildren(...pins.map(t => {
    const b = document.createElement('button');
    b.className = `pin${t.id === S.activeTabId ? ' active' : ''}`;
    b.title = t.title;
    b.setAttribute('aria-label', `Pinned tab: ${t.title}`);
    b.append(favEl(t));
    b.onclick = () => api.call('activateTab', t.id);
    b.onauxclick = e => { if (e.button === 1) api.call('togglePin', t.id); };
    b.oncontextmenu = e => { e.preventDefault(); tabMenu(t, e); };
    return b;
  }));
}

let dragId: number | null = null;
/** Tab rows are keyed by tab id and reused across renders, so new tabs can grow in, closed ones collapse out
 *  and reordered ones glide (FLIP) instead of the whole list being rebuilt on every state push. */
const tabEls = new Map<number, HTMLElement>();
function renderTabs(tabs: TabInfo[], spaceSwitched = false) {
  const root = $('#tabs');
  const animate = !spaceSwitched && !reducedMotion() && tabEls.size + tabs.length > 0 && root.isConnected;
  const before = new Map<HTMLElement, number>();
  if (animate) for (const el of tabEls.values()) before.set(el, el.getBoundingClientRect().top);
  if (spaceSwitched) { for (const el of tabEls.values()) el.remove(); tabEls.clear(); root.querySelectorAll('.tab.leaving').forEach(x => x.remove()); }
  const keep = new Set(tabs.map(t => t.id));
  for (const [id, el] of tabEls) {
    if (keep.has(id)) continue;
    tabEls.delete(id);
    if (!animate) { el.remove(); continue; }
    el.classList.add('leaving'); el.style.pointerEvents = 'none'; el.draggable = false;
    const h = el.offsetHeight;
    el.animate([{ height: `${h}px`, opacity: 1, marginBottom: '0px' }, { height: '0px', opacity: 0, marginBottom: '-2px', transform: 'translateX(-8px)' }],
      { duration: 160, easing: EASE_OUT, fill: 'forwards' }).onfinish = () => el.remove();
  }
  const fresh = new Set<HTMLElement>();
  const ordered = tabs.map(t => {
    let el = tabEls.get(t.id);
    if (!el) { el = document.createElement('div'); tabEls.set(t.id, el); fresh.add(el); }
    fillTab(el, t);
    return el;
  });
  // Put rows in order, moving only the ones that are out of place (moving a node restarts its spinner).
  let prev: Element | null = null;
  for (const el of ordered) {
    let want: Element | null = prev ? prev.nextElementSibling : root.firstElementChild;
    while (want && want.classList.contains('leaving')) want = want.nextElementSibling;
    if (want !== el) root.insertBefore(el, want);
    prev = el;
  }
  if (!animate) return;
  for (const el of ordered) {
    if (fresh.has(el)) {
      el.animate([{ height: '0px', opacity: 0, transform: 'translateX(-8px) scale(.98)' }, { height: '32px', opacity: 1, transform: 'none' }],
        { duration: 180, easing: SPRING });
      continue;
    }
    const top = before.get(el);
    const dy = top === undefined ? 0 : top - el.getBoundingClientRect().top;
    if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 180, easing: SPRING });
  }
}
function fillTab(el: HTMLElement, t: TabInfo) {
  el.className = `tab${t.id === S.activeTabId ? ' active' : ''}${t.sleeping ? ' sleeping' : ''}${inSplit(t.id) ? ' insplit' : ''}${dragId === t.id ? ' dragging' : ''}`;
  el.replaceChildren();
  el.draggable = true;
  el.title = `${t.title}\n${t.url}${t.sleeping ? '\n(sleeping, will reload when opened)' : ''}`;
  el.append(favEl(t));
  const title = document.createElement('span'); title.className = 'title'; title.textContent = t.title;
  el.append(title);
  if (t.risk?.level === 'danger') { const d = document.createElement('span'); d.className = 'riskdot'; el.append(d); }
  if (inSplit(t.id)) { const m = document.createElement('span'); m.className = 'splitmark'; m.innerHTML = icon('columns-2'); m.title = 'In split view'; el.append(m); }
  if (t.audible || t.muted) {
    const snd = document.createElement('button'); snd.className = 'snd'; snd.innerHTML = icon(t.muted ? 'volume-x' : 'volume-2');
    snd.title = t.muted ? 'Unmute tab' : 'Mute tab'; snd.setAttribute('aria-label', snd.title);
    snd.onclick = e => { e.stopPropagation(); api.call('toggleMute', t.id); };
    el.append(snd);
  }
  const x = document.createElement('button'); x.className = 'x'; x.innerHTML = icon('x'); x.title = 'Close (Ctrl+W)'; x.setAttribute('aria-label', `Close ${t.title}`);
  x.onclick = e => { e.stopPropagation(); api.call('closeTab', t.id); };
  el.append(x);
  el.onclick = () => api.call('activateTab', t.id);
  el.onauxclick = e => { if (e.button === 1) api.call('closeTab', t.id); };
  el.oncontextmenu = e => { e.preventDefault(); tabMenu(t, e); };
  el.ondragstart = e => { dragId = t.id; el.classList.add('dragging'); e.dataTransfer!.effectAllowed = 'move'; };
  el.ondragend = () => { dragId = null; el.classList.remove('dragging'); };
  el.ondragover = e => { if (dragId !== null && dragId !== t.id) { e.preventDefault(); el.classList.add('dropbefore'); } };
  el.ondragleave = () => el.classList.remove('dropbefore');
  el.ondrop = e => { e.preventDefault(); el.classList.remove('dropbefore'); if (dragId !== null) api.call('moveTab', dragId, t.id); };
}
{
  const root = $('#tabs');
  root.ondragover = e => { if (dragId !== null && e.target === root) e.preventDefault(); };
  root.ondrop = e => { if (dragId !== null && e.target === root) api.call('moveTab', dragId, null); };
}

// Extension toolbar buttons (sidebar footer). Click opens the popup; right-click opens the Extensions tab.
interface ExtAction { id: string; name: string; title: string; icon?: string; popup?: string }
async function renderActions() {
  const root = $('#ext-actions');
  const actions = await api.call<ExtAction[]>('listActions').catch(() => [] as ExtAction[]);
  const buttons = actions.map(a => {
    const b = document.createElement('button');
    b.title = a.title;
    b.setAttribute('aria-label', a.title);
    if (a.icon) {
      const img = document.createElement('img'); img.src = a.icon; img.alt = '';
      img.onerror = () => img.replaceWith(badge(a.name)); b.append(img);
    } else b.append(badge(a.name));
    b.onclick = () => {
      const r = b.getBoundingClientRect();
      void api.call('openActionPopup', a.id, { x: r.x, y: r.y, width: r.width, height: r.height });
    };
    b.oncontextmenu = e => { e.preventDefault(); openSecurity('extensions'); };
    return b;
  });
  root.replaceChildren(...buttons);
}
function badge(name: string): HTMLElement {
  const s = document.createElement('span'); s.className = 'fav';
  s.textContent = (name.trim()[0] ?? '•').toUpperCase();
  return s;
}

function renderSpaces() {
  const root = $('#spaces');
  const items = S.spaces.map((s, i) => {
    const b = document.createElement('button');
    b.className = `space${s.id === S.activeSpaceId ? ' on' : ''}`;
    b.style.setProperty('--c', s.color);
    b.innerHTML = `${icon(s.icon)}<span class="lbl">${esc(s.name)}</span>`;
    b.title = `${s.name}  (Ctrl+Alt+${i + 1})\nRight-click to edit · drop a tab here to move it`;
    b.setAttribute('aria-label', `Space: ${s.name}`);
    if (s.id === S.activeSpaceId) b.setAttribute('aria-current', 'true');
    b.onclick = () => api.call('switchSpace', s.id);
    b.oncontextmenu = e => { e.preventDefault(); spaceDialog(s); };
    b.ondragover = e => { if (dragId !== null) { e.preventDefault(); b.classList.add('drop'); } };
    b.ondragleave = () => b.classList.remove('drop');
    b.ondrop = e => { e.preventDefault(); b.classList.remove('drop'); if (dragId !== null) api.call('moveTabToSpace', dragId, s.id); };
    return b;
  });
  const add = document.createElement('button');
  add.className = 'space add'; add.innerHTML = `${icon('plus')}<span class="lbl">New</span>`; add.title = 'New space'; add.setAttribute('aria-label', 'New space');
  add.onclick = () => spaceDialog();
  root.replaceChildren(...items, add);
}

// Tab context menu (HTML, lives inside the sidebar so it is never covered by the page)
let menuEl: HTMLDivElement | null = null;
function tabMenu(t: TabInfo, e: MouseEvent) {
  menuEl?.remove();
  const m = document.createElement('div');
  m.className = 'modal menu'; m.style.cssText = `position:fixed;z-index:9;width:220px;padding:4px;left:${Math.min(e.clientX, 40)}px;top:${Math.min(e.clientY, innerHeight - 260)}px`;
  const item = (label: string, fn: () => void) => {
    const b = document.createElement('button'); b.className = 'row'; b.textContent = label;
    b.onclick = () => { m.remove(); fn(); }; m.append(b);
  };
  item(t.pinned ? 'Unpin tab' : 'Pin tab', () => api.call('togglePin', t.id));
  item(t.muted ? 'Unmute' : 'Mute', () => api.call('toggleMute', t.id));
  if (!t.sleeping && t.id !== S.activeTabId) item('Put tab to sleep', () => api.call('sleepTab', t.id));
  if (inSplit(t.id)) item('Exit split view', () => api.call('unsplit'));
  else if (t.id !== S.activeTabId) item('Split view with current tab', () => api.call('splitWith', t.id));
  item('Copy link', () => navigator.clipboard.writeText(t.url));
  for (const s of S.spaces) if (s.id !== t.spaceId) item(`Move to ${s.name}`, () => api.call('moveTabToSpace', t.id, s.id));
  item('Close tab', () => api.call('closeTab', t.id));
  document.body.append(m);
  menuEl = m;
  setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }));
}

// ───────────────────────────── banners (find, permissions, warnings) ─────────────────────────────
function renderBanners() {
  const root = $('#banners');
  const nodes: HTMLElement[] = [];
  const t = activeTab();
  const mk = (cls: string, html: string, buttons: [string, string, () => void][]) => {
    const b = document.createElement('div'); b.className = `banner ${cls}`;
    b.innerHTML = `<span class="msg">${html}</span>`;
    for (const [label, bc, fn] of buttons) { const x = document.createElement('button'); x.className = `btn ${bc}`; x.textContent = label; x.onclick = fn; b.append(x); }
    nodes.push(b); return b;
  };
  if (t?.warning?.kind === 'danger') {
    const r = t.warning.risk;
    mk('danger', `${icon('triangle-alert')} <b>Arbor blocked a likely phishing site:</b> ${esc(r.displayHost)}${r.imitates ? ` imitates <b>${esc(r.imitates)}</b>` : ''}`,
      [['Go back to safety', 'primary', () => api.call('goBackFromWarning')], ['Proceed anyway', '', () => api.call('proceedAnyway')]]);
  }
  if (t?.warning?.kind === 'https-failed') {
    let host = ''; try { host = new URL(t.warning.httpUrl).host; } catch { /* */ }
    mk('warn', `<b>${esc(host)}</b> doesn't support a secure connection. Anything you send could be seen by others on your network.`,
      [['Continue on HTTP', '', () => api.call('continueHttp')]]);
  }
  if (notice) mk('', `${icon('bookmark')} ${esc(notice)}`, []).setAttribute('role', 'status');
  const p = permQueue[0];
  if (p) {
    const b = mk('', `<b>${esc(p.origin.replace(/^https?:\/\//, ''))}</b> wants to ${esc(p.detail)}. <label class="check" style="display:inline-flex;margin-left:8px"><input type="checkbox" id="perm-remember" checked> Remember</label>`, [
      ['Block', '', () => answer(false)], ['Allow', 'primary', () => answer(true)]]);
    const answer = (allow: boolean) => {
      const remember = b.querySelector<HTMLInputElement>('#perm-remember')!.checked;
      api.call('permissionRespond', p.id, allow, remember);
      permQueue.shift(); renderBanners();
    };
  }
  if (find.open) {
    const b = document.createElement('div'); b.className = 'banner';
    b.innerHTML = `<input class="find" id="find-input" placeholder="Find in page" spellcheck="false"><span class="muted">${find.text ? `${find.active}/${find.matches}` : ''}</span><span style="flex:1"></span>`;
    const prev = document.createElement('button'); prev.className = 'icon'; prev.innerHTML = icon('chevron-down').replace('class="i"', 'class="i flip"'); prev.onclick = () => api.call('find', find.text, false, true);
    const next = document.createElement('button'); next.className = 'icon'; next.innerHTML = icon('chevron-down'); next.onclick = () => api.call('find', find.text, true, true);
    const close = document.createElement('button'); close.className = 'icon'; close.innerHTML = icon('x'); close.onclick = closeFind;
    b.append(prev, next, close);
    const old = document.getElementById('find-input') as HTMLInputElement | null;
    const hadFocus = document.activeElement === old;
    const inp = b.querySelector<HTMLInputElement>('#find-input')!;
    inp.value = find.text;
    inp.oninput = () => { find.text = inp.value; api.call('find', find.text, true, false); };
    inp.onkeydown = e => { if (e.key === 'Enter') api.call('find', find.text, !e.shiftKey, true); if (e.key === 'Escape') closeFind(); };
    nodes.push(b);
    root.replaceChildren(...nodes);
    if (hadFocus || !old) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  } else root.replaceChildren(...nodes);
  const h = nodes.length ? root.getBoundingClientRect().height + 6 : 0;
  if (h !== lastInset) { lastInset = h; api.call('setTopInset', h); }
}
function openFind() { find.open = true; renderBanners(); document.getElementById('find-input')?.focus(); }
function closeFind() { find = { open: false, text: '', active: 0, matches: 0 }; api.call('stopFind'); renderBanners(); api.call('focusPage'); }

// ───────────────────────────── overlays ─────────────────────────────
function showOverlay(name: NonNullable<typeof overlay>) {
  closeSuggest();
  for (const id of ['palette', 'graph', 'security', 'dialog']) setShown($(`#${id}`), id === name);
  if (overlay !== name) api.call('setOverlay', true);
  overlay = name;
  splitter.classList.add('hidden');
}
function closeOverlay() {
  for (const id of ['palette', 'graph', 'security', 'dialog']) setShown($(`#${id}`), false);
  graph?.stop();
  stopRecording?.();
  trailDialog = false;
  hideGraphMenu();
  toggleTrails(false);
  overlay = null;
  api.call('setOverlay', false);
  renderSplitter();
}

// Command palette
type PItem = { label: string; sub?: string; fav?: string; icon?: string; kbd?: string; run: () => void };
// [label, command id (for the live shortcut hint; '' if none), action]
const COMMANDS: [string, string, () => void][] = [
  ['New tab', 'newTab', () => { api.call('newTab'); focusUrl(); }],
  ['Open Trail Graph', 'graph', () => openGraph()],
  ['Saved trails', '', () => { void openGraph().then(() => toggleTrails(true)); }],
  ['Open Security Center', 'security', () => openSecurity('site')],
  ['Check a password for breaches', '', () => openSecurity('breach')],
  ['Review site permissions', '', () => openSecurity('permissions')],
  ['Toggle compact mode', 'compact', () => api.call('toggleCompact')],
  ['Toggle light/dark theme', '', () => api.call('setSetting', 'theme', S.dark ? 'light' : 'dark')],
  ['Split view with next tab / exit split', 'split', () => { if (S.split) api.call('unsplit'); else { const ts = S.tabs.filter(x => x.spaceId === S.activeSpaceId); const i = ts.findIndex(x => x.id === S.activeTabId); const o = ts[i + 1] ?? ts[i - 1]; if (o) api.call('splitWith', o.id); } }],
  ['New space', '', () => spaceDialog()],
  ['Export spaces', '', () => api.call('exportSpaces')],
  ['Import spaces', '', () => api.call('importSpaces')],
  ['Export security report', '', () => api.call('exportReport')],
  ['Manage extensions', '', () => openSecurity('extensions')],
  ['Manage search engines', '', () => openSecurity('protection')],
  ['Chrome Web Store', '', () => api.call('openWebStore')],
  ['Find in page', 'find', () => openFind()],
  ['Check for updates', '', () => api.call('checkForUpdates')],
  ['Bookmarks', '', () => openBookmarks()],
  ['Bookmark this page', '', () => void bookmarkActive()],
  ['Import bookmarks and history from another browser', '', () => void onboarding.open('import', true)],
  ['Run setup again', '', () => void onboarding.open('welcome', true)],
];
const hintFor = (id: string) => (id && id in keymapCache ? formatAccel(keymapCache[id]!) : '');
let pItems: PItem[] = []; let pSel = 0;
const pInput = $<HTMLInputElement>('#palette-input');
/** 'bookmarks' turns the palette into the Bookmarks list: every bookmark, filtered as you type. */
let pMode: 'all' | 'bookmarks' = 'all';
function openPalette(mode: 'all' | 'bookmarks' = 'all') {
  pMode = mode;
  showOverlay('palette'); pInput.value = '';
  pInput.placeholder = mode === 'bookmarks' ? 'Search bookmarks…' : 'Search tabs, history, or type a command…';
  void refreshKeymap().then(updatePalette); pInput.focus();
}
function openBookmarks() { openPalette('bookmarks'); }
async function bookmarkActive() {
  const r = await api.call<{ ok: boolean; message: string }>('bookmarkActive');
  showNotice(r.message);
}
/** A short-lived banner above the page (bookmark added, and so on). Banners push the page down, so it stays visible. */
let notice: string | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
function showNotice(text: string) {
  notice = text; renderBanners();
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice = null; renderBanners(); }, 2600);
}
$('#palette').addEventListener('mousedown', e => { if (e.target === e.currentTarget) closeOverlay(); });
pInput.oninput = () => void updatePalette();
pInput.onkeydown = e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); pSel = (pSel + (e.key === 'ArrowDown' ? 1 : -1) + pItems.length) % pItems.length; drawPalette(); }
  if (e.key === 'Enter') { e.preventDefault(); runP(pItems[pSel]); }
};
function runP(it?: PItem) { if (!it) return; closeOverlay(); it.run(); }
async function updatePalette() {
  const q = pInput.value.trim();
  if (pMode === 'bookmarks') {
    const b = await api.call<{ items: Bookmark[]; total: number }>('listBookmarks', q);
    const items: (PItem & { group: string })[] = b.items.map(x => ({
      group: b.total ? `Bookmarks · ${b.total.toLocaleString()}` : 'Bookmarks', label: x.title, sub: x.folder ? `${x.folder} · ${x.url}` : x.url, icon: 'bookmark',
      run: () => api.call('openUrl', x.url),
    }));
    if (!items.length) items.push({ group: 'Bookmarks', label: b.total ? 'No bookmarks match.' : 'No bookmarks yet. Import them from another browser', icon: 'download', run: () => void onboarding.open('import', true) });
    pItems = items; pSel = 0; drawPalette(items);
    return;
  }
  const r = await api.call<{ tabs: { id: number; title: string; url: string; favicon?: string; spaceId: string }[]; history: GNodeIn[]; bookmarks: Bookmark[] }>('palette', q);
  const items: (PItem & { group: string })[] = [];
  if (q) items.push({ group: 'Go', label: `${/\s/.test(q) || !q.includes('.') ? 'Search for' : 'Open'} “${q}”`, icon: 'search', run: () => api.call('newTab', q) });
  for (const t of r.tabs) items.push({ group: 'Open tabs', label: t.title, sub: t.url, fav: t.favicon, run: () => api.call('activateTab', t.id) });
  for (const b of r.bookmarks ?? []) items.push({ group: 'Bookmarks', label: b.title, sub: b.url, icon: 'bookmark', run: () => api.call('openUrl', b.url) });
  for (const h of r.history.filter(h => !r.tabs.some(t => t.url === h.url))) items.push({ group: 'From your trail', label: h.title, sub: h.url, fav: h.favicon, icon: 'globe', run: () => api.call('openUrl', h.url) });
  const trails = (await api.call<TrailSummary[]>('listTrails')).filter(t => !q || t.name.toLowerCase().includes(q.toLowerCase())).slice(0, 5);
  for (const t of trails) items.push({ group: 'Saved trails', label: t.name, icon: 'bookmark', sub: `${t.count} pages`, run: () => void api.call('reopenTrail', t.id) });
  for (const [label, id, run] of COMMANDS) if (!q || label.toLowerCase().includes(q.toLowerCase())) items.push({ group: 'Commands', label, kbd: hintFor(id), run });
  pItems = items; pSel = 0; drawPalette(items);
}
function drawPalette(items = pItems as (PItem & { group?: string })[]) {
  const root = $('#palette-results');
  root.replaceChildren();
  let g = '';
  items.forEach((it, i) => {
    if (it.group && it.group !== g) { g = it.group; const h = document.createElement('div'); h.className = 'pr-group'; h.textContent = g; root.append(h); }
    const row = document.createElement('div'); row.className = `pr${i === pSel ? ' sel' : ''}`;
    row.innerHTML = `${it.fav ? `<img class="fav" src="${esc(it.fav)}">` : (it.icon ? icon(it.icon) : '<span class="noicon"></span>')}<span class="t">${esc(it.label)}</span>${it.sub ? `<span class="u">${esc(it.sub)}</span>` : ''}${it.kbd ? `<kbd>${esc(it.kbd)}</kbd>` : ''}`;
    row.onmouseenter = () => { pSel = i; root.querySelectorAll('.pr').forEach((r, j) => r.classList.toggle('sel', j === i)); };
    row.onclick = () => runP(it);
    root.append(row);
    if (i === pSel) row.scrollIntoView({ block: 'nearest' });
  });
}

// Trail graph
let graph: TrailGraph | undefined;
let graphRange: 'session' | 'week' | 'all' = 'session';
async function openGraph() {
  showOverlay('graph');
  if (!graph) {
    graph = new TrailGraph($<HTMLCanvasElement>('#graph-canvas'), {
      colorFor: spaceColor, onOpen: url => { closeOverlay(); api.call('openUrl', url); }, onContext: showGraphMenu, onReplay: renderReplay,
      onTools: renderTools, onLayout: patch => void api.call('saveGraphLayout', patch),
    });
    // The saved layout is read once; from then on the graph keeps its own copy up to date as it saves.
    graph.setLayout(await api.call<LayoutMap>('getGraphLayout').catch(() => ({})));
  }
  await loadGraph();
  $('#graph-canvas').focus({ preventScroll: true });   // so Space sends a ripple straight away
  setTimeout(() => graph?.fit(), 900);
}

// Genesis replay controls (bottom right of the graph): play/pause, a scrubber, and the date of the page being revealed.
const scrub = $<HTMLInputElement>('#graph-scrub');
$('#graph-replay-exit').innerHTML = icon('x');
function renderReplay(r: ReplayState) {
  const btn = $('#graph-genesis');
  const state = !r.active ? 'idle' : r.playing ? 'playing' : 'paused';
  if (btn.dataset.state !== state) {
    btn.dataset.state = state;
    $('#graph-genesis .ic').innerHTML = icon(state === 'playing' ? 'pause' : 'play');
    $('#graph-genesis .lbl').textContent = state === 'idle' ? 'Genesis' : state === 'playing' ? 'Pause' : r.pos >= r.count ? 'Replay' : 'Play';
    btn.setAttribute('aria-label', state === 'idle' ? 'Genesis: replay the graph' : state === 'playing' ? 'Pause replay' : 'Play replay');
  } else if (state === 'paused') $('#graph-genesis .lbl').textContent = r.pos >= r.count ? 'Replay' : 'Play';
  $('#graph-replay').classList.toggle('active', r.active);
  for (const id of ['#graph-scrub', '#graph-when', '#graph-replay-exit']) $(id).classList.toggle('hidden', !r.active);
  if (!r.active) return;
  scrub.max = String(r.count);
  if (document.activeElement !== scrub || r.playing) scrub.value = String(r.pos);
  scrub.style.setProperty('--p', `${(r.count ? r.pos / r.count : 0) * 100}%`);
  const shown = Math.min(r.count, Math.ceil(r.pos));
  const when = r.at ? new Date(r.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  $('#graph-when').textContent = `${shown}/${r.count}${when ? ` · ${when}` : ''}`;
  $('#graph-when').title = r.title ?? '';
}
$('#graph-genesis').onclick = () => {
  const st = $('#graph-genesis').dataset.state;
  if (!st || st === 'idle') graph?.genesis();
  else graph?.setReplayPlaying(st !== 'playing');
};
scrub.oninput = () => graph?.seek(Number(scrub.value));
$('#graph-replay-exit').onclick = () => graph?.endReplay();
renderReplay({ active: false, playing: false, pos: 0, count: 0 });
async function loadGraph() {
  const d = await api.call<{ nodes: GNodeIn[]; edges: GEdgeIn[]; sessionStart: number; open: { id: number; url: string }[] }>('getTrail');
  const since = graphRange === 'session' ? d.sessionStart : graphRange === 'week' ? Date.now() - 7 * 864e5 : 0;
  const nodes = d.nodes.filter(n => n.last >= since).sort((a, b) => b.last - a.last).slice(0, 600);
  const ids = new Set(nodes.map(n => n.id));
  $('.graph-empty').classList.toggle('hidden', nodes.length > 0);
  graph!.setData(nodes, d.edges.filter(e => ids.has(e.from) && ids.has(e.to)), {
    hubs: $<HTMLInputElement>('#graph-hubs').checked, openUrls: new Set(d.open.map(o => o.url)), currentUrl: activeTab()?.url,
  });
}
document.querySelectorAll<HTMLButtonElement>('#graph-range button').forEach(b => b.onclick = () => {
  graphRange = b.dataset.range as typeof graphRange;
  document.querySelectorAll('#graph-range button').forEach(x => x.classList.toggle('on', x === b));
  void loadGraph();
});
$('#graph-hubs').onchange = () => void loadGraph();
$<HTMLInputElement>('#graph-search').oninput = e => graph?.setQuery((e.target as HTMLInputElement).value);
$('#graph-close').onclick = closeOverlay;
$('#graph-trails').onclick = () => toggleTrails();
$('#graph-reset-layout').onclick = async () => {
  await api.call('clearGraphLayout');
  graph?.resetLayout();
  setTimeout(() => graph?.fit(), 900);
};

// ───────────────────────────── graph tool cards ─────────────────────────────
// Path finder result, and the selected page with its pin and focus controls. Rebuilt from the graph's ToolsState.
let tools: ToolsState = {};
let focusHops = 2;   // focus mode's default neighbourhood size
function renderTools(t: ToolsState) {
  tools = t;
  const box = $('#graph-cards');
  const had = new Set([...box.children].map(c => (c as HTMLElement).dataset.kind));
  box.replaceChildren();
  if (t.picking || t.path) box.append(pathCard(t));
  if (t.focus || t.selected) box.append(nodeCard(t));
  // a card that was already showing is updated in place, without popping in again
  for (const c of box.children) if (had.has((c as HTMLElement).dataset.kind)) c.classList.add('still');
}
function card(kind: string, kicker: string, title: string, sub: string, onClose: () => void, closeLabel: string): HTMLElement {
  const el = document.createElement('section');
  el.className = 'gcard'; el.dataset.kind = kind;
  el.innerHTML = `<div class="ghead"><div><span class="gkicker">${esc(kicker)}</span><b title="${esc(title)}">${esc(title)}</b>${sub ? `<span class="sub" title="${esc(sub)}">${esc(sub)}</span>` : ''}</div>
    <button class="icon" title="${esc(closeLabel)}" aria-label="${esc(closeLabel)}">${icon('x')}</button></div>`;
  el.querySelector<HTMLButtonElement>('.icon')!.onclick = onClose;
  return el;
}
const short = (s: string, n = 28) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
function pathSummary(steps: NodeRef[]): string {
  const k = steps.length - 1;
  const via = steps.slice(1, -1).map(s => short(s.label, 22));
  const viaText = !via.length ? 'direct link' : `via ${via.length > 3 ? `${via.slice(0, 2).join(' → ')} → … (+${via.length - 2})` : via.join(' → ')}`;
  return `${k} step${k === 1 ? '' : 's'} · ${viaText}`;
}
function pathCard(t: ToolsState): HTMLElement {
  if (t.picking && !t.path) {
    const el = card('path', 'Path finder', `From ${t.picking.label}`, 'Click another page to find the shortest route. Esc cancels.', () => graph?.clearPath(), 'Cancel');
    return el;
  }
  const p = t.path!;
  const el = card('path', 'Path', p.steps ? pathSummary(p.steps) : `No path within ${p.cap} step${p.cap === 1 ? '' : 's'}`,
    `${short(p.from.label)} → ${short(p.to.label)}`, () => graph?.clearPath(), 'Clear path (Esc)');
  if (p.steps) {
    const ol = document.createElement('ol');
    ol.className = 'steps';
    p.steps.forEach((s, i) => {
      const li = document.createElement('li');
      li.className = 'step'; li.tabIndex = 0; li.title = s.url ?? s.label;
      li.innerHTML = `<i class="dot">${i}</i><span>${esc(s.label)}</span>`;
      li.onmouseenter = li.onfocus = () => graph?.highlight(s.id);
      ol.append(li);
    });
    ol.onmouseleave = () => graph?.highlight(undefined);
    ol.addEventListener('focusout', () => graph?.highlight(undefined));
    el.append(ol);
  } else {
    const w = document.createElement('div');
    w.className = 'gwarn';
    w.textContent = p.cap < PATH_CAP_MAX ? 'Allow more steps, or widen the range to 7 days or All.' : 'These pages are not linked in this view. Try the All range.';
    el.append(w);
  }
  const row = document.createElement('div');
  row.className = 'grow';
  row.innerHTML = `<span class="grow-lbl">Max steps</span>
    <span class="stepper"><button data-d="-1" aria-label="Fewer steps">${icon('minus')}</button><output>${p.cap}</output><button data-d="1" aria-label="More steps">${icon('plus')}</button></span>
    <span class="spacer"></span><button class="btn" data-act="clear">Clear path</button>`;
  row.querySelectorAll<HTMLButtonElement>('[data-d]').forEach(b => b.onclick = () => graph?.setPathCap(p.cap + Number(b.dataset.d)));
  row.querySelector<HTMLButtonElement>('[data-act=clear]')!.onclick = () => graph?.clearPath();
  el.append(row);
  return el;
}
function nodeCard(t: ToolsState): HTMLElement {
  const n = (t.focus?.center ?? t.selected)!;
  const f = t.focus;
  const sub = f ? `${f.count} page${f.count === 1 ? '' : 's'} within ${f.hops} hop${f.hops === 1 ? '' : 's'}` : n.hub ? 'Site' : n.url ?? '';
  const el = card('node', f ? 'Focus' : n.hub ? 'Site' : 'Selected', n.label, sub,
    () => { if (f) graph?.setFocus(undefined); graph?.select(undefined); }, f ? 'Show all and deselect' : 'Deselect');
  const actions = document.createElement('div');
  actions.className = 'grow';
  actions.innerHTML = `<button class="btn${n.pinned ? ' on' : ''}" data-act="pin" aria-pressed="${n.pinned}" title="Pin in place (P, or double-click)">${icon(n.pinned ? 'pin-off' : 'pin')}${n.pinned ? 'Unpin' : 'Pin'}</button>
    ${n.hub || t.picking ? '' : `<button class="btn" data-act="path" title="Then click the target page (or Shift+click)">${icon('waypoints')}Path from here</button>`}`;
  actions.querySelector<HTMLButtonElement>('[data-act=pin]')!.onclick = () => graph?.togglePin(n.id);
  const pb = actions.querySelector<HTMLButtonElement>('[data-act=path]');
  if (pb) pb.onclick = () => graph?.startPath(n.id);
  const focus = document.createElement('div');
  focus.className = 'grow';
  focus.innerHTML = `<span class="grow-lbl">Focus</span><div class="seg" role="group" aria-label="Neighbourhood size">${[1, 2, 3].map(h =>
    `<button data-h="${h}" class="${f?.hops === h ? 'on' : ''}" aria-pressed="${f?.hops === h}" title="Show only pages within ${h} hop${h === 1 ? '' : 's'} (F)">${h} hop${h === 1 ? '' : 's'}</button>`).join('')}</div>
    <span class="spacer"></span>${f ? '<button class="btn" data-act="all">Show all</button>' : ''}`;
  focus.querySelectorAll<HTMLButtonElement>('[data-h]').forEach(b => b.onclick = () => { focusHops = Number(b.dataset.h); graph?.setFocus(n.id, focusHops); });
  const all = focus.querySelector<HTMLButtonElement>('[data-act=all]');
  if (all) all.onclick = () => graph?.setFocus(undefined);
  el.append(actions, focus);
  return el;
}

// ───────────────────────────── saved trails ─────────────────────────────
interface TrailSummary { id: string; name: string; createdAt: number; count: number; rootTitle: string }
let trailsOpen = false;
let trailNotice = '';
let trailDialog = false;   // the Save-trail dialog is up; #dialog is shown without leaving the graph overlay

function toggleTrails(on = !trailsOpen) {
  trailsOpen = on;
  if (!on) trailNotice = '';
  setShown($('#trails-panel'), on);
  if (on) void renderTrails();
}

async function renderTrails() {
  const list = await api.call<TrailSummary[]>('listTrails');
  if (!trailsOpen) return;
  const panel = $('#trails-panel');
  panel.innerHTML = `<h3>Saved trails</h3><div class="trails-body">${trailNotice ? `<div class="trails-notice">${esc(trailNotice)}</div>` : ''}${list.length ? '' :
    '<p class="muted">Right-click any page in the graph and choose “Save trail from here” to keep a research path.</p>'}</div>`;
  const body = panel.querySelector<HTMLElement>('.trails-body')!;
  for (const t of list) {
    const card = document.createElement('div');
    card.className = 'trail-card';
    card.innerHTML = `<b title="${esc(t.name)}">${esc(t.name)}</b>
      <span class="muted">${t.count} pages · ${timeAgo(t.createdAt)}</span>
      <div class="actions">
        <button class="btn primary" data-act="reopen">Reopen</button>
        <button class="btn" data-act="export">Export .md</button>
        <button class="btn" data-act="copy">Copy MD</button>
        <button class="btn danger" data-act="delete">Delete</button>
      </div>`;
    const act = (name: string) => card.querySelector<HTMLButtonElement>(`[data-act="${name}"]`)!;
    act('reopen').onclick = async () => { await api.call('reopenTrail', t.id); closeOverlay(); };
    act('export').onclick = () => void api.call('exportTrail', t.id);
    const copy = act('copy');
    copy.onclick = async () => {
      await api.call('copyTrailMarkdown', t.id);
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy MD'; }, 1500);
    };
    act('delete').onclick = async () => {
      if (!confirm(`Delete “${t.name}”? This cannot be undone.`)) return;
      await api.call('deleteTrail', t.id);
      trailNotice = '';
      void renderTrails();
    };
    body.append(card);
  }
}

interface GraphNodeInfo { id: string; url?: string; label: string; hub: boolean }
function showGraphMenu(n: GraphNodeInfo, x: number, y: number) {
  const m = $('#graph-menu');
  m.replaceChildren();
  const item = (label: string, fn: () => void) => {
    const b = document.createElement('button');
    b.className = 'row'; b.textContent = label;
    b.onclick = () => { hideGraphMenu(); fn(); };
    m.append(b);
  };
  // the graph selects the node before it asks for this menu, so `tools.selected` describes it
  const pinned = tools.selected?.id === n.id && tools.selected.pinned;
  if (!n.hub && n.url) {
    const url = n.url;
    if (tools.picking && tools.picking.id !== n.id) item('Find path to here', () => graph?.pathTo(n.id));
    else item('Find path from here', () => graph?.startPath(n.id));
    item('Save trail from here…', () => saveTrailDialog(n));
    item('Open', () => { closeOverlay(); api.call('openUrl', url); });
    item('Copy link', () => void navigator.clipboard.writeText(url));
  }
  item(pinned ? 'Unpin' : 'Pin in place', () => graph?.togglePin(n.id));
  item(tools.focus?.center.id === n.id ? 'Show all' : 'Focus here', () => graph?.setFocus(tools.focus?.center.id === n.id ? undefined : n.id, focusHops));
  m.style.left = `${Math.max(8, Math.min(x, innerWidth - 218))}px`;
  m.style.top = `${Math.max(8, Math.min(y, innerHeight - m.childElementCount * 31 - 16))}px`;
  setShown(m, true);
  setTimeout(() => document.addEventListener('click', hideGraphMenu, { once: true }));
}
function hideGraphMenu() { setShown($('#graph-menu'), false); }

function saveTrailDialog(n: GraphNodeInfo) {
  const body = $('#dialog-body');
  body.innerHTML = `<h3>Save trail from here</h3>
    <input type="text" id="tr-name" maxlength="60" placeholder="Trail name" value="${esc(n.label.trim().slice(0, 60))}">
    <p class="muted">Keeps this page and everything reached from it in the graph, so you can reopen the branch later as a space of sleeping tabs.</p>
    <div class="actions"><button class="btn" id="tr-cancel">Cancel</button><button class="btn primary" id="tr-ok">Save</button></div>`;
  const input = body.querySelector<HTMLInputElement>('#tr-name')!;
  const save = async () => {
    const name = input.value.trim().slice(0, 60);
    hideTrailDialog();
    try {
      const r = await api.call<TrailSummary>('saveTrail', name, n.id);
      trailNotice = `Saved “${r.name}” · ${r.count} pages`;
    } catch {
      trailNotice = 'Could not save this trail.';
    }
    toggleTrails(true);
  };
  body.querySelector<HTMLButtonElement>('#tr-ok')!.onclick = () => void save();
  body.querySelector<HTMLButtonElement>('#tr-cancel')!.onclick = () => hideTrailDialog();
  input.onkeydown = e => { if (e.key === 'Enter') void save(); };
  trailDialog = true;
  setShown($('#dialog'), true);
  input.focus(); input.select();
}
function hideTrailDialog() { trailDialog = false; setShown($('#dialog'), false); }

// ───────────────────────────── Security Center ─────────────────────────────
type Sec = 'site' | 'protection' | 'permissions' | 'extensions' | 'breach' | 'data' | 'shortcuts';
let secTab: Sec = 'site';
interface Report {
  url: string; host: string; https: boolean; grade: string; score: number; notes: string[]; risk?: Risk;
  blocked: { count: number; hosts: [string, number][] }; shieldOff: boolean; sitePermissions: Record<string, string>;
  permissions: { decisions: Record<string, Record<string, 'allow' | 'deny'>>; log: { t: number; origin: string; permission: string; decision: string; by: string }[] };
  totalBlocked: number; policy: { organization?: string; sources: string[]; keys: string[] };
}
function openSecurity(tab: Sec) {
  stopRecording?.();
  void refreshEngines();
  secTab = tab;
  shortcutNote = null;
  document.querySelectorAll<HTMLButtonElement>('#sec-tabs button').forEach(b => b.classList.toggle('on', b.dataset.sec === tab));
  showOverlay('security');
  void renderSecurity();
}
document.querySelectorAll<HTMLButtonElement>('#sec-tabs button').forEach(b => b.onclick = () => openSecurity(b.dataset.sec as Sec));
$('#sec-close').onclick = closeOverlay;

async function renderSecurity() {
  const body = $('#sec-body');
  if (secTab === 'breach') { if (!body.querySelector('#pw')) renderBreach(body); return; }
  if (secTab === 'shortcuts') { await renderShortcuts(body); return; }
  if (secTab === 'extensions') { await renderExtensions(body); return; }
  const tab = secTab;
  const r = await api.call<Report>('securityReport');
  if (tab !== secTab) return;   // the user switched tabs while the report was loading
  const managed = S.organization ? `<div class="managed">Some settings are managed by ${esc(S.organization)}</div>` : S.locked.length ? '<div class="managed">Some settings are managed by your organization</div>' : '';
  if (secTab === 'site') {
    const web = /^https?:/.test(r.url);
    body.innerHTML = `<div class="sec-grid">
      <div class="sec"><h3>Shield score</h3>
        <div class="grade"><div class="g ${r.grade}">${r.grade}</div><div><div class="host">${web ? esc(r.risk?.displayHost ?? r.host) : 'Arbor page'}</div>
        <div class="status">${web ? (r.https ? 'Encrypted connection (HTTPS)' : 'Not encrypted (HTTP)') : ''}</div></div></div>
        <ul class="notes">${r.notes.map(n => `<li>${esc(n)}</li>`).join('') || '<li>No issues found</li>'}</ul>
      </div>
      <div class="sec"><h3>Trackers blocked on this page</h3><div class="big">${r.blocked.count}</div>
        <div class="trackers">${r.blocked.hosts.slice(0, 30).map(([h, n]) => `<div class="kv"><span>${esc(h)}</span><span>${n}</span></div>`).join('') || '<p class="muted">None on this page.</p>'}</div>
        ${web ? `<div class="kv"><span>Shield on this site</span><button class="toggle ${r.shieldOff ? '' : 'on'}" id="site-shield"></button></div>` : ''}
      </div>
      <div class="sec"><h3>Site permissions</h3>
        ${Object.entries(r.sitePermissions).map(([p, d]) => `<div class="kv"><span>${esc(p)}</span><span><span class="pill ${d}">${d}</span> <button class="btn" data-revoke="${esc(p)}">Reset</button></span></div>`).join('') || '<p class="muted">This site has not asked for any permissions.</p>'}
      </div></div>`;
    body.querySelector('#site-shield')?.addEventListener('click', async () => { await api.call('toggleSiteShield', r.host); setTimeout(renderSecurity, 300); });
    body.querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach(b => b.onclick = async () => { await api.call('revokePermission', new URL(r.url).origin, b.dataset.revoke); void renderSecurity(); });
  } else if (secTab === 'protection') {
    const eng = await api.call<EnginesInfo>('listEngines');
    const tg = (key: string, label: string, desc: string) => {
      const locked = S.locked.includes(key);
      return `<div class="kv"><span><b style="color:var(--fg)">${label}</b><br><span class="muted">${desc}</span>${locked ? '<br><span class="managed">Managed by policy</span>' : ''}</span>
        <button class="toggle ${(S.settings as unknown as Record<string, boolean>)[key] ? 'on' : ''} ${locked ? 'locked' : ''}" data-set="${key}"></button></div>`;
    };
    body.innerHTML = `${managed}<div class="sec-grid">
      <div class="sec"><h3>Protection</h3>
        ${tg('blockTrackers', 'Block trackers & ads', 'Network-level blocking with EasyList/EasyPrivacy-class filter lists.')}
        ${tg('httpsOnly', 'HTTPS-only mode', 'Upgrade every connection to HTTPS; warn before falling back.')}
        ${tg('phishingProtection', 'Phishing & lookalike protection', 'On-device detection of typo-squats, homoglyphs and brand impersonation.')}
      </div>
      ${searchSectionHtml(eng)}
      <div class="sec"><h3>This session</h3><div class="big">${r.totalBlocked.toLocaleString()}</div><p>trackers and ads blocked</p>
        <div class="kv"><span>HTTP exceptions</span><span>${S.settings.httpsExceptions.length}</span></div>
        <div class="kv"><span>Sites with shield off</span><span>${S.settings.siteAllowlist.length}</span></div>
      </div>
      <div class="sec"><h3>For IT &amp; admins</h3>
        <p>Arbor reads <code>/etc/arbor/policies.json</code> and <code>~/.config/Arbor/policies.json</code>. Updates never overwrite them.</p>
        <div class="kv"><span>Active policy files</span><span>${r.policy.sources.length ? r.policy.sources.map(esc).join('<br>') : 'none'}</span></div>
        <div class="kv"><span>Policy keys</span><span>${r.policy.keys.map(esc).join(', ') || '—'}</span></div>
        <div class="actions"><button class="btn" id="export-report">Export security report</button><button class="btn" id="reset-settings">Reset to defaults</button></div>
      </div>
      <div class="sec"><h3>Updates</h3>
        <div class="kv"><span>Current version</span><span>${esc(S.version)}</span></div>
        <div class="kv"><span>Check for updates automatically</span><input type="checkbox" id="upd-auto" ${S.settings.autoUpdate ? 'checked' : ''} ${S.updatePolicyLocked ? 'disabled' : ''}></div>
        ${S.updatePolicyLocked ? '<div class="managed">Update checks are managed by your organization</div>' : ''}
        <div class="actions"><button class="btn" id="upd-check">Check now</button>${U?.state === 'ready' ? '<button class="btn primary" id="upd-restart">Restart to update</button>' : ''}</div>
        <div class="muted" id="upd-status">${esc(U ? statusText(U) : '')}</div>
      </div></div>`;
    body.querySelectorAll<HTMLButtonElement>('[data-set]').forEach(b => b.onclick = () => {
      const k = b.dataset.set!; if (S.locked.includes(k)) return;
      api.call('setSetting', k, !(S.settings as unknown as Record<string, boolean>)[k]);
    });
    bindSearchSection(body, eng);
    body.querySelector<HTMLInputElement>('#upd-auto')!.onchange = e => api.call('setAutoUpdate', (e.target as HTMLInputElement).checked);
    body.querySelector<HTMLButtonElement>('#upd-check')!.onclick = () => void api.call('checkForUpdates');
    body.querySelector<HTMLButtonElement>('#upd-restart')?.addEventListener('click', () => void api.call('restartToUpdate'));
    body.querySelector<HTMLButtonElement>('#export-report')!.onclick = () => api.call('exportReport');
    body.querySelector<HTMLButtonElement>('#reset-settings')!.onclick = () => { if (confirm('Reset all Arbor settings to defaults? Tabs, spaces and your trail are kept.')) api.call('resetSettings'); };
  } else if (secTab === 'permissions') {
    const d = r.permissions.decisions;
    body.innerHTML = `<div class="sec-grid">
      <div class="sec"><h3>Remembered decisions</h3>
        ${Object.entries(d).flatMap(([o, ps]) => Object.entries(ps).map(([p, v]) => `<div class="kv entry"><span>${esc(o.replace(/^https?:\/\//, ''))} · ${esc(p)}</span><span><span class="pill ${v}">${v}</span> <button class="btn" data-o="${esc(o)}" data-p="${esc(p)}">Revoke</button></span></div>`)).join('') || '<p class="muted">No saved permissions yet.</p>'}
      </div></div>
      <div class="sec"><h3>Audit log</h3>
        <table class="log"><tr><th>When</th><th>Site</th><th>Permission</th><th>Decision</th><th>By</th></tr>
        ${r.permissions.log.slice(0, 100).map(l => `<tr><td>${timeAgo(l.t)}</td><td>${esc(l.origin.replace(/^https?:\/\//, ''))}</td><td>${esc(l.permission)}</td><td><span class="pill ${l.decision}">${l.decision}</span></td><td class="muted">${l.by}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nothing yet.</td></tr>'}</table>
      </div>`;
    body.querySelectorAll<HTMLButtonElement>('[data-o]').forEach(b => b.onclick = async () => { await api.call('revokePermission', b.dataset.o, b.dataset.p); void renderSecurity(); });
  } else if (secTab === 'data') {
    const themeSeg = (['system', 'light', 'dark'] as Theme[]).map(t => {
      const on = S.settings.theme === t;
      return `<button data-theme-set="${t}" class="${on ? 'on' : ''}" aria-pressed="${on}">${THEME_LABEL[t]}</button>`;
    }).join('');
    body.innerHTML = `<div class="sec-grid">
      <div class="sec"><h3>Appearance</h3><p>Arbor and the pages it shows its own content on follow this setting. System uses your OS theme.</p>
        <div class="kv"><span>Theme</span><div class="seg" id="theme-seg" role="group" aria-label="Theme">${themeSeg}</div></div>
      </div>
      <div class="sec"><h3>Spaces are isolated</h3><p>Each space has its own cookies, logins and storage, so your Work accounts never see your Personal browsing.</p>
        ${S.spaces.map(s => `<div class="kv"><span style="display:flex;align-items:center;gap:8px;color:var(--fg)"><span style="color:${s.color};display:grid">${icon(s.icon)}</span>${esc(s.name)}</span><span class="muted">${S.tabs.filter(t => t.spaceId === s.id).length} tabs</span></div>`).join('')}
        <div class="actions"><button class="btn" id="exp">Export spaces</button><button class="btn" id="imp">Import spaces</button></div></div>
      <div class="sec"><h3>Trail graph data</h3><p>Your trail is stored only on this device.</p>
        <div class="actions"><button class="btn danger" id="clear-trail">Clear trail history</button></div></div>
      <div class="sec"><h3>Bookmarks &amp; import</h3><p>Bring bookmarks and history over from Chrome, Chromium, Brave, Edge, Vivaldi or Firefox. Passwords and logins are never imported.</p>
        <div class="kv"><span>Bookmarks</span><span id="bm-count">…</span></div>
        <div class="actions"><button class="btn" id="show-bm">Show bookmarks</button><button class="btn" id="imp-browser">Import from another browser</button></div></div>
      <div class="sec"><h3>Setup</h3><p>Walk through the welcome, search engine and import steps again.</p>
        <div class="actions"><button class="btn" id="rerun-setup">Run setup again</button></div></div></div>`;
    void api.call<{ total: number }>('listBookmarks', '').then(b => { const c = body.querySelector('#bm-count'); if (c) c.textContent = b.total.toLocaleString(); });
    body.querySelector<HTMLButtonElement>('#show-bm')!.onclick = () => openBookmarks();
    body.querySelector<HTMLButtonElement>('#imp-browser')!.onclick = () => void onboarding.open('import', true);
    body.querySelector<HTMLButtonElement>('#rerun-setup')!.onclick = () => void onboarding.open('welcome', true);
    body.querySelectorAll<HTMLButtonElement>('[data-theme-set]').forEach(b => b.onclick = () => {
      const t = b.dataset.themeSet as Theme;
      body.querySelectorAll<HTMLButtonElement>('[data-theme-set]').forEach(x => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-pressed', String(on)); });
      void api.call('setSetting', 'theme', t);
    });
    body.querySelector<HTMLButtonElement>('#exp')!.onclick = () => api.call('exportSpaces');
    body.querySelector<HTMLButtonElement>('#imp')!.onclick = () => api.call('importSpaces');
    body.querySelector<HTMLButtonElement>('#clear-trail')!.onclick = () => { if (confirm('Clear your entire trail graph?')) { api.call('clearTrail'); graph?.setLayout({}); } };
  }
}

// ───────────────────────────── extensions ─────────────────────────────
interface ExtRow {
  id: string; name: string; version: string; description?: string; optionsUrl?: string;
  level: 'high' | 'medium' | 'low'; findings: { permission: string; level: string; plain: string }[];
}
const RISK_LABEL = { high: 'High risk', medium: 'Medium risk', low: 'Low risk' } as const;

async function renderExtensions(body: HTMLElement) {
  const rows = await api.call<ExtRow[]>('listExtensions');
  const blocked = !!S.extensionInstallBlocked;
  const note = blocked ? `<div class="managed">Extension installs are managed by ${esc(S.organization ?? 'your organization')}</div>` : '';
  const cards = rows.map(x => `<div class="card">
      <div class="kv"><span><b style="color:var(--fg)">${esc(x.name)}</b> <span class="muted">${esc(x.version)}</span></span>
        <span class="pill risk-${x.level}">${RISK_LABEL[x.level]}</span></div>
      ${x.description ? `<div class="muted ext-desc">${esc(x.description)}</div>` : ''}
      <ul class="notes">${x.findings.map(f => `<li>${esc(f.plain)}</li>`).join('')}</ul>
      <div class="actions">${x.optionsUrl ? `<button class="btn" data-ext-opt="${esc(x.id)}">Options</button>` : ''}<button class="btn danger" data-ext-rm="${esc(x.id)}" data-ext-name="${esc(x.name)}">Remove</button></div>
    </div>`).join('');
  body.innerHTML = `${note}<div class="sec-grid">
    <div class="sec sec-head"><div><h3>Extensions</h3>
      <p>Install from the Chrome Web Store. Arbor shows what each extension can access before and after you install it.</p></div>
      <button class="btn primary" id="get-ext" ${blocked ? 'disabled' : ''}>Get extensions</button>
    </div>
    ${cards || '<div class="sec"><p class="muted">No extensions yet. Content-script extensions like Dark Reader work today; toolbar-popup extensions (e.g. password managers) are limited for now.</p></div>'}
  </div>`;
  body.querySelector<HTMLButtonElement>('#get-ext')!.onclick = () => { void api.call('openWebStore'); closeOverlay(); };
  body.querySelectorAll<HTMLButtonElement>('[data-ext-opt]').forEach(b => b.onclick = () => { void api.call('openExtensionOptions', b.dataset.extOpt); closeOverlay(); });
  body.querySelectorAll<HTMLButtonElement>('[data-ext-rm]').forEach(b => b.onclick = async () => {
    if (!confirm(`Remove “${b.dataset.extName}” from Arbor?`)) return;
    await api.call('uninstallExtension', b.dataset.extRm);
    void renderSecurity();
  });
}

// ───────────────────────────── keyboard shortcuts ─────────────────────────────
interface KeyRow { id: string; label: string; accel: string | null; default: string | null; isDefault: boolean }
let shortcutNote: { err?: boolean; text: string } | null = null;
let stopRecording: (() => void) | null = null;
let recordingId: string | null = null;
let keymapCache: Record<string, string | null> = {};

async function refreshKeymap(): Promise<void> {
  try { const rows = await api.call<KeyRow[]>('getKeymap'); keymapCache = Object.fromEntries(rows.map(r => [r.id, r.accel])); } catch { /* keep previous */ }
}

async function renderShortcuts(body: HTMLElement) {
  const rows = await api.call<KeyRow[]>('getKeymap');
  body.innerHTML = `<div class="sec-grid"><div class="sec">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px"><h3>Keyboard shortcuts</h3><button class="btn" id="sc-reset-all">Reset all</button></div>
    <p class="muted">Click Change, then press the new keys. Backspace disables a shortcut, Esc cancels.</p>
    ${shortcutNote ? `<div class="${shortcutNote.err ? 'err' : 'muted'}">${esc(shortcutNote.text)}</div>` : ''}
    ${rows.map(r => `<div class="kv"><span>${esc(r.label)}</span><span style="display:flex;gap:6px;align-items:center">
      <kbd class="${r.isDefault ? '' : 'modified'}" data-kbd="${esc(r.id)}">${recordingId === r.id ? 'Press keys…' : esc(formatAccel(r.accel))}</kbd>
      <button class="btn" data-sc-change="${esc(r.id)}">Change</button>
      <button class="btn" data-sc-disable="${esc(r.id)}" ${r.accel === null ? 'disabled' : ''}>Disable</button>
      ${r.isDefault ? '' : `<button class="btn" data-sc-reset="${esc(r.id)}">Reset</button>`}
    </span></div>`).join('')}
  </div></div>`;
  body.querySelector<HTMLButtonElement>('#sc-reset-all')!.onclick = async () => { await api.call('resetShortcuts'); shortcutNote = null; void renderSecurity(); };
  body.querySelectorAll<HTMLButtonElement>('[data-sc-change]').forEach(b => b.onclick = () => startRecording(b.dataset.scChange!));
  body.querySelectorAll<HTMLButtonElement>('[data-sc-disable]').forEach(b => b.onclick = () => void applyShortcut(b.dataset.scDisable!, null));
  body.querySelectorAll<HTMLButtonElement>('[data-sc-reset]').forEach(b => b.onclick = async () => { await api.call('resetShortcuts', b.dataset.scReset); shortcutNote = null; void renderSecurity(); });
}

function startRecording(id: string) {
  stopRecording?.();
  recordingId = id;
  const kbdEl = document.querySelector<HTMLElement>(`[data-kbd="${id}"]`);
  if (kbdEl) kbdEl.textContent = 'Press keys…';
  void api.call('setRecording', true);
  const onKey = (e: KeyboardEvent) => {
    e.preventDefault(); e.stopPropagation();   // capture phase: keeps Escape from also closing the overlay
    if (e.key === 'Escape') { finish(); shortcutNote = null; void renderSecurity(); return; }
    const accel = accelFrom({ code: e.code, key: e.key, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey });
    if (!accel) return;   // a lone modifier: keep waiting for the real key
    const bare = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
    finish();
    void applyShortcut(id, bare && (e.key === 'Backspace' || e.key === 'Delete') ? null : accel);
  };
  const finish = () => {
    window.removeEventListener('keydown', onKey, true);
    stopRecording = null;
    recordingId = null;
    void api.call('setRecording', false);
  };
  window.addEventListener('keydown', onKey, true);
  stopRecording = finish;
}

async function applyShortcut(id: string, accel: string | null) {
  const r = await api.call<{ error?: string; stolenFrom?: string }>('setShortcut', id, accel);
  shortcutNote = r.error ? { err: true, text: r.error } : r.stolenFrom ? { text: `Removed from “${r.stolenFrom}”` } : null;
  void renderSecurity();
}

function renderBreach(body: HTMLElement) {
  body.innerHTML = `<div class="sec-grid"><div class="sec"><h3>Has this password been leaked?</h3>
    <p>Arbor hashes your password on this device and sends only the first 5 characters of the hash to <i>Have I Been Pwned</i> (k-anonymity). Your password never leaves your computer.</p>
    <input type="password" id="pw" placeholder="Enter a password to check" autocomplete="off">
    <div class="actions"><button class="btn primary" id="pw-go">Check</button></div>
    <div id="pw-result" aria-live="polite"></div></div></div>`;
  const pw = body.querySelector<HTMLInputElement>('#pw')!;
  const out = body.querySelector<HTMLDivElement>('#pw-result')!;
  const go = async () => {
    if (!pw.value) return;
    out.className = 'muted'; out.textContent = 'Checking…';
    try {
      const n = await api.call<number>('breachCheck', pw.value);
      out.className = `result ${n ? 'bad' : 'good'}`;
      out.textContent = n ? `Found in ${n.toLocaleString()} known breaches. Change it everywhere you use it.` : 'Not found in any known breach.';
    } catch { out.className = 'result bad'; out.textContent = 'Could not reach the breach service. Check your connection.'; }
    pw.value = '';
  };
  body.querySelector<HTMLButtonElement>('#pw-go')!.onclick = go;
  pw.onkeydown = e => { if (e.key === 'Enter') void go(); };
  pw.focus();
}

// ───────────────────────────── search engines (Security Center) ─────────────────────────────
interface EngForm { id?: string; name: string; url: string; keyword: string; err?: { field: 'name' | 'url' | 'keyword'; msg: string } }
let engForm: EngForm | null = null;          // the add or edit form, kept across re-renders
let engNote: { err?: boolean; text: string } | null = null;
let engFocus: string | null = null;          // last focused form field, so a re-render does not drop the caret

/** Which field a validation message is about (see validateEngine in src/shared/search.ts). */
function engineFieldOf(msg: string): 'name' | 'url' | 'keyword' { return /keyword/i.test(msg) ? 'keyword' : /name/i.test(msg) ? 'name' : 'url'; }

function searchSectionHtml(info: EnginesInfo): string {
  const { engines: rows, defaultId, locked } = info;
  const rowHtml = (e: EngineRow) => {
    if (engForm?.id === e.id) return engineFormHtml();
    const custom = !e.builtin && !e.managed;
    return `<div class="eng">
      <div class="eng-info">
        <div class="eng-name"><span>${esc(e.name)}</span>${e.keyword ? `<code class="kw">${esc(e.keyword)}</code>` : ''}</div>
        <div class="eng-url" title="${esc(e.url)}">${esc(e.url)}</div>
      </div>
      <div class="eng-act">
        ${e.id === defaultId ? '<span class="pill allow">Default</span>' : `<button class="btn" data-eng-default="${esc(e.id)}" ${locked ? 'disabled' : ''}>Make default</button>`}
        ${e.managed ? '<span class="managed">Managed</span>' : ''}
        ${custom ? `<button class="icon" data-eng-edit="${esc(e.id)}" title="Edit">${icon('pencil')}</button><button class="icon" data-eng-remove="${esc(e.id)}" title="Remove">${icon('trash-2')}</button>` : ''}
      </div>
    </div>`;
  };
  const addBtn = engForm && !engForm.id ? engineFormHtml() : `<div class="actions"><button class="btn" id="eng-add">${icon('plus')}Add search engine</button></div>`;
  return `<div class="sec" id="search-sec">
    <h3>Search</h3>
    <p>Used when you type something that isn't a web address. Use %s where the search terms go. Example: https://search.example.com/?q=%s</p>
    <div class="kv"><span>Default engine</span><select id="engine" ${locked ? 'disabled' : ''}>${rows.map(e => `<option value="${esc(e.id)}" ${e.id === defaultId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select></div>
    ${locked ? '<div class="managed">The default engine is managed by your organization</div>' : ''}
    <div class="eng-list">${rows.map(rowHtml).join('')}</div>
    ${engNote ? `<div class="${engNote.err ? 'err' : 'muted'} eng-note">${esc(engNote.text)}</div>` : ''}
    ${addBtn}
    <p class="muted eng-foot">Want your own private search engine? Self-host SearXNG and add its URL here.</p>
  </div>`;
}

function engineFormHtml(): string {
  const f = engForm!;
  const err = (field: string) => f.err && f.err.field === field ? `<em class="ferr">${esc(f.err.msg)}</em>` : '';
  return `<form class="eng-form" id="eng-form" novalidate>
    <label class="field"><span>Name</span><input id="ef-name" type="text" maxlength="40" value="${esc(f.name)}" autocomplete="off" spellcheck="false">${err('name')}</label>
    <label class="field"><span>Address <span class="muted">use %s where the search terms go</span></span><input id="ef-url" type="text" placeholder="https://search.example.com/?q=%s" value="${esc(f.url)}" autocomplete="off" spellcheck="false">${err('url')}</label>
    <label class="field"><span>Keyword <span class="muted">optional: type it, then a space, in the address bar</span></span><input id="ef-kw" type="text" maxlength="12" value="${esc(f.keyword)}" autocomplete="off" spellcheck="false">${err('keyword')}</label>
    <div class="actions"><button type="button" class="btn" id="ef-cancel">Cancel</button><button type="submit" class="btn primary" id="ef-save">Save</button></div>
  </form>`;
}

function bindSearchSection(body: HTMLElement, info: EnginesInfo) {
  const sec = body.querySelector<HTMLElement>('#search-sec');
  if (!sec) return;
  const setDefault = async (id: string) => {
    const err = await api.call<string | null>('setDefaultEngine', id);
    engNote = err ? { err: true, text: err } : null;
    await refreshEngines(); void renderSecurity();
  };
  sec.querySelector<HTMLSelectElement>('#engine')!.onchange = e => void setDefault((e.target as HTMLSelectElement).value);
  sec.querySelectorAll<HTMLButtonElement>('[data-eng-default]').forEach(b => b.onclick = () => void setDefault(b.dataset.engDefault!));
  sec.querySelectorAll<HTMLButtonElement>('[data-eng-edit]').forEach(b => b.onclick = () => {
    const e = info.engines.find(x => x.id === b.dataset.engEdit);
    if (!e) return;
    engForm = { id: e.id, name: e.name, url: e.url, keyword: e.keyword ?? '' }; engNote = null; engFocus = '#ef-name'; void renderSecurity();
  });
  sec.querySelectorAll<HTMLButtonElement>('[data-eng-remove]').forEach(b => b.onclick = async () => {
    const e = info.engines.find(x => x.id === b.dataset.engRemove);
    if (!e || !confirm(`Remove “${e.name}”?`)) return;
    await api.call('removeEngine', e.id);
    engForm = null; engNote = null; await refreshEngines(); void renderSecurity();
  });
  sec.querySelector<HTMLButtonElement>('#eng-add')?.addEventListener('click', () => {
    engForm = { name: '', url: '', keyword: '' }; engNote = null; engFocus = '#ef-name'; void renderSecurity();
  });

  const form = sec.querySelector<HTMLFormElement>('#eng-form');
  if (!form || !engForm) return;
  const f = engForm;
  const bindField = (sel: string, key: 'name' | 'url' | 'keyword') => {
    const el = form.querySelector<HTMLInputElement>(sel)!;
    el.oninput = () => { f[key] = el.value; };
    el.onfocus = () => { engFocus = sel; };
  };
  bindField('#ef-name', 'name'); bindField('#ef-url', 'url'); bindField('#ef-kw', 'keyword');
  form.querySelector<HTMLButtonElement>('#ef-cancel')!.onclick = () => { engForm = null; engFocus = null; void renderSecurity(); };
  form.onsubmit = async e => {
    e.preventDefault();
    const body = { name: f.name, url: f.url, keyword: f.keyword };
    const err = f.id ? await api.call<string | null>('updateEngine', f.id, body) : await api.call<string | null>('addEngine', body);
    if (err) { f.err = { field: engineFieldOf(err), msg: err }; void renderSecurity(); return; }
    engForm = null; engNote = null; engFocus = null; await refreshEngines(); void renderSecurity();
  };
  if (engFocus) {
    const el = form.querySelector<HTMLInputElement>(engFocus);
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }
}

// ───────────────────────────── space dialog ─────────────────────────────
const COLORS = ['#6fbf73', '#6ea8fe', '#c792ea', '#f78c6c', '#ffcb6b', '#ff6b9d', '#4fd1c5', '#a3a8b0'];
function spaceDialog(s?: Space) {
  const body = $('#dialog-body');
  let color = s?.color ?? COLORS[S.spaces.length % COLORS.length]!;
  let pick = s?.icon ?? SPACE_ICONS[S.spaces.length % SPACE_ICONS.length]!;
  body.innerHTML = `<h3>${s ? 'Edit space' : 'New space'}</h3>
    <div class="iconpick">${SPACE_ICONS.map(n => `<button type="button" class="${n === pick ? 'on' : ''}" data-i="${n}" title="${n}" aria-label="${n}">${icon(n)}</button>`).join('')}</div>
    <input type="text" id="sp-name" value="${esc(s?.name ?? '')}" placeholder="Name (e.g. Research)">
    <div class="swatches">${COLORS.map(c => `<button class="swatch${c === color ? ' on' : ''}" data-c="${c}" style="background:${c}"></button>`).join('')}</div>
    <p class="muted">Each space is an isolated container with its own cookies and logins.</p>
    <div class="actions">${s && S.spaces.length > 1 ? '<button class="btn danger" id="sp-del" style="margin-right:auto">Delete</button>' : ''}<button class="btn" id="sp-cancel">Cancel</button><button class="btn primary" id="sp-ok">${s ? 'Save' : 'Create'}</button></div>`;
  body.querySelectorAll<HTMLButtonElement>('.swatch').forEach(b => b.onclick = () => {
    color = b.dataset.c!; body.querySelectorAll('.swatch').forEach(x => x.classList.toggle('on', x === b));
  });
  body.querySelectorAll<HTMLButtonElement>('.iconpick button').forEach(b => b.onclick = () => {
    pick = b.dataset.i!; body.querySelectorAll('.iconpick button').forEach(x => x.classList.toggle('on', x === b));
  });
  const name = body.querySelector<HTMLInputElement>('#sp-name')!;
  const ok = () => {
    const n = name.value.trim();
    if (!n) { name.focus(); return; }
    closeOverlay();
    if (s) api.call('updateSpace', s.id, { name: n, icon: pick, color }); else api.call('createSpace', n, pick, color);
  };
  body.querySelector<HTMLButtonElement>('#sp-ok')!.onclick = ok;
  name.onkeydown = e => { if (e.key === 'Enter') ok(); };
  body.querySelector<HTMLButtonElement>('#sp-cancel')!.onclick = closeOverlay;
  const del = body.querySelector<HTMLButtonElement>('#sp-del');
  if (del && s) del.onclick = () => { if (confirm(`Delete “${s.name}” and close its tabs? Its cookies and logins will be erased.`)) { closeOverlay(); api.call('deleteSpace', s.id); } };
  showOverlay('dialog');
  name.focus();
}
$('#dialog').addEventListener('mousedown', e => {
  if (e.target !== e.currentTarget) return;
  if (trailDialog) hideTrailDialog(); else closeOverlay();
});
