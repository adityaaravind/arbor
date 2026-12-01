// New tab page script. The page has no preload and no IPC: the main process injects the engine list into
// #arbor-engines when it serves the page, the search form posts to arbor://search, and choosing an engine
// navigates to arbor://settings/search-engine, which the main process accepts only from this page.
import { matchKeyword, looksLikeUrl, urlFromInput, pickerEngines, engineMark as markOf, type NewTabEngines, type SearchEngine } from '../shared/search';
import type { HomeLink, NewTabHome } from '../shared/home';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function readData(): NewTabEngines | null {
  try {
    const d = JSON.parse($('arbor-engines').textContent ?? '') as Partial<NewTabEngines>;
    return Array.isArray(d.engines) && typeof d.defaultId === 'string' ? d as NewTabEngines : null;
  } catch { return null; }
}

const data = readData();
const input = $<HTMLInputElement>('q');
const hint = $('hint');
const engines = (data?.engines ?? []) as SearchEngine[];
let defaultId = data?.defaultId ?? 'duckduckgo';
const current = () => engines.find(e => e.id === defaultId);

function chip(e: SearchEngine, onPick: (id: string) => void, role: 'radio' | 'button'): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'chip'; b.dataset.id = e.id;
  const [letter, color] = markOf(e);
  b.style.setProperty('--c', color);
  const m = document.createElement('span'); m.className = 'm'; m.textContent = letter; m.setAttribute('aria-hidden', 'true');
  const t = document.createElement('span'); t.textContent = e.name;
  b.append(m, t);
  b.setAttribute('role', role);
  if (role === 'radio') b.setAttribute('aria-checked', String(e.id === defaultId));
  b.title = e.keyword ? `Search with ${e.name} · type “${e.keyword} …” to use it once` : `Search with ${e.name}`;
  if (data?.locked) b.disabled = true;
  else b.onclick = () => onPick(e.id);
  return b;
}

function save(params: Record<string, string>): void {
  // Cancelled by the main process after it stores the choice, so this page stays put.
  location.href = `arbor://settings/search-engine?${new URLSearchParams(params)}`;
}

function pick(id: string): void {
  if (id === defaultId && data?.chosen) return;
  defaultId = id;
  if (data) data.chosen = true;
  save({ id });
  closeFirstRun();
  render();
  input.focus();
}

function render(): void {
  const cur = current();
  input.placeholder = cur ? `Search ${cur.name} or enter an address` : 'Search the web or enter an address';
  const em = $('engmark');
  if (cur) {
    const [letter, color] = markOf(cur);
    em.textContent = letter; em.classList.add('on'); em.style.setProperty('--c', color); em.title = `Searching with ${cur.name}`;
  }
  const row = $('engines');
  if (!data || !engines.length) { row.replaceChildren(); return; }
  const lbl = document.createElement('span'); lbl.className = 'lbl'; lbl.textContent = 'Search with';
  const chips = pickerEngines(engines, defaultId).map(e => chip(e, pick, 'radio'));
  row.replaceChildren(lbl, ...chips);
  if (data.locked) {
    const n = document.createElement('span'); n.className = 'note'; n.textContent = 'Your organization manages the search engine.';
    row.append(n);
  }
  updateHint();
}

// Arrow keys move between engines, as in any radio group.
$('engines').addEventListener('keydown', e => {
  if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  const chips = [...document.querySelectorAll<HTMLButtonElement>('#engines .chip')];
  const i = chips.indexOf(document.activeElement as HTMLButtonElement);
  if (i < 0) return;
  e.preventDefault();
  chips[(i + (e.key === 'ArrowRight' ? 1 : chips.length - 1)) % chips.length]!.focus();
});

function firstRun(): void {
  if (!data || data.chosen || data.locked) return;
  const box = $('firstrun');
  const cur = current();
  $('fr-dismiss').setAttribute('aria-label', cur ? `Dismiss and keep ${cur.name}` : 'Dismiss');
  $('fr-dismiss').title = cur ? `Keep ${cur.name}` : 'Dismiss';
  $('fr-engines').replaceChildren(...pickerEngines(engines, defaultId).map(e => chip(e, pick, 'button')));
  $('fr-dismiss').onclick = () => { data.chosen = true; save({ dismiss: '1' }); closeFirstRun(); input.focus(); };
  box.classList.remove('hidden');
}
function closeFirstRun(): void {
  const box = $('firstrun');
  if (box.classList.contains('hidden')) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { box.classList.add('hidden'); return; }
  box.classList.add('leaving');
  box.addEventListener('animationend', () => { box.classList.add('hidden'); box.classList.remove('leaving'); }, { once: true });
}

/** A one-line preview of what Enter will do: open an address, search a keyword engine, or search the default. */
function updateHint(): void {
  const q = input.value.trim();
  hint.replaceChildren();
  if (!q) return;
  const b = document.createElement('b');
  if (looksLikeUrl(q)) { b.textContent = urlFromInput(q); hint.append('↵ Go to ', b); return; }
  const routed = engines.length ? matchKeyword(q, engines) : null;
  const eng = routed?.engine ?? current();
  if (!eng) return;
  b.textContent = eng.name;
  hint.append('↵ Search ', b, ` for “${routed ? routed.query : q}”`);
}
input.addEventListener('input', updateHint);

// ───────── top sites, recent pages, bookmarks (from #arbor-home) ─────────
function readHome(): NewTabHome | null {
  try {
    const d = JSON.parse($('arbor-home').textContent ?? '') as Partial<NewTabHome>;
    return Array.isArray(d.top) && Array.isArray(d.recent) && Array.isArray(d.bookmarks) ? d as NewTabHome : null;
  } catch { return null; }
}

const safeHref = (url: string) => /^https?:\/\//i.test(url) ? url : null;

/** The site's favicon, or its first letter when there is none or it fails to load. */
/** A short name for a link: its page title, or the site when the title is only an address. */
const nameOf = (l: HomeLink) => !l.title || /^https?:\/\//i.test(l.title) ? l.host : l.title;

function favicon(l: HomeLink, cls: string): HTMLElement {
  const box = document.createElement('span'); box.className = cls; box.setAttribute('aria-hidden', 'true');
  const letter = () => { box.replaceChildren(); box.textContent = (nameOf(l).trim()[0] ?? '?').toUpperCase(); box.classList.add('letter'); };
  if (l.icon && (l.icon.startsWith('arbor://pages/favicon?') || l.icon.startsWith('data:image/'))) {
    const img = document.createElement('img'); img.alt = ''; img.decoding = 'async'; img.src = l.icon;
    img.addEventListener('error', letter, { once: true });
    box.append(img);
  } else letter();
  return box;
}

function tile(l: HomeLink): HTMLLIElement | null {
  const href = safeHref(l.url); if (!href) return null;
  const li = document.createElement('li');
  const a = document.createElement('a'); a.className = 'tile'; a.href = href; a.title = `${l.title}\n${l.url}`;
  const name = document.createElement('span'); name.className = 'tname'; name.textContent = nameOf(l);
  a.append(favicon(l, 'tfav'), name);
  li.append(a);
  return li;
}

function row(l: HomeLink): HTMLLIElement | null {
  const href = safeHref(l.url); if (!href) return null;
  const li = document.createElement('li');
  const a = document.createElement('a'); a.className = 'lrow'; a.href = href; a.title = l.url;
  const text = document.createElement('span'); text.className = 'ltext';
  const t = document.createElement('span'); t.className = 'lt'; t.textContent = nameOf(l);
  const h = document.createElement('span'); h.className = 'lh'; h.textContent = l.host;
  text.append(t, h);
  a.append(favicon(l, 'lfav'), text);
  li.append(a);
  return li;
}

function renderHome(): void {
  const home = readHome();
  if (!home) return;
  const fill = (section: string, list: string, items: HomeLink[], make: (l: HomeLink) => HTMLLIElement | null) => {
    const els = items.map(make).filter((x): x is HTMLLIElement => !!x);
    $(list).replaceChildren(...els);
    $(section).classList.toggle('hidden', !els.length);
    return els.length;
  };
  fill('top', 'top-list', home.top, tile);
  const r = fill('recent', 'recent-list', home.recent, row);
  const b = fill('marks', 'marks-list', home.bookmarks, row);
  $('lists').classList.toggle('hidden', !r && !b);
  $('lists').classList.toggle('single', !r || !b);
}

renderHome();
render();
firstRun();
