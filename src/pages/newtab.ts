// New tab page script. The page has no preload and no IPC: the main process injects the engine list into
// #arbor-engines when it serves the page, the search form posts to arbor://search, and choosing an engine
// navigates to arbor://settings/search-engine, which the main process accepts only from this page.
import { matchKeyword, looksLikeUrl, urlFromInput, pickerEngines, type NewTabEngines, type SearchEngine } from '../shared/search';

/** Monogram colours: an icon-ish mark per engine without shipping anyone's logo. */
const MARK: Record<string, [string, string]> = {
  google: ['G', '#4285f4'], duckduckgo: ['D', '#de5833'], bing: ['B', '#00809d'], brave: ['B', '#fb542b'],
  startpage: ['S', '#6573ff'], ecosia: ['E', '#2f9e6a'], kagi: ['K', '#d4911c'], wikipedia: ['W', '#6b6f78'],
  github: ['G', '#6e5494'], youtube: ['Y', '#e62117'],
};
function markOf(e: { id: string; name: string }): [string, string] {
  if (MARK[e.id]) return MARK[e.id]!;
  let h = 0; for (const c of e.id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return [(e.name.trim()[0] ?? '?').toUpperCase(), `hsl(${h} 45% 45%)`];
}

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

// The backdrop rests while the tab is in the background.
const syncPaused = () => document.body.classList.toggle('paused', document.hidden);
document.addEventListener('visibilitychange', syncPaused);
syncPaused();

render();
firstRun();
