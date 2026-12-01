// First-run onboarding: a full-window layer in Arbor's own UI (the trusted renderer with the preload bridge).
// Four steps: welcome, search engine, import from another browser, done. Web pages have no way to reach any of
// this: the import and settings calls go through window.arbor, which only this UI has, and the main process
// accepts them only from this UI's WebContents.
import { engineMark } from '../shared/search';
import { importSummary, type DetectedBrowser, type ImportProgress, type ImportResult, type ImportSelection } from '../shared/import';
import { ONBOARDING_STEPS, type OnboardingStep } from '../shared/onboarding';
import { formatAccel } from '../shared/accel';

interface Api { call<T = unknown>(method: string, ...args: unknown[]): Promise<T>; on(event: string, cb: (...a: any[]) => void): void }
interface Deps {
  api: Api;
  icon: (name: string) => string;
  esc: (s: string) => string;
  /** Called when the layer opens or closes, so the app can hide the page and route keys. */
  onActive: (on: boolean) => void;
}
interface Info { engines: { id: string; name: string }[]; defaultId: string; locked: boolean; platform: string }

const STEP_LABEL: Record<OnboardingStep, string> = { welcome: 'Welcome', search: 'Search', import: 'Import', done: 'Done' };
const PHASE_TEXT: Record<string, string> = {
  copying: 'Making a private copy…', bookmarks: 'Reading bookmarks…', history: 'Reading history…', saving: 'Adding to Arbor…',
};
/** Arbor's mark, as on the new tab page. */
const MARK = '<svg class="ob-mark" viewBox="96 80 320 360" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="20" stroke-linecap="round"><path d="M256 398V250"/><path d="M256 296C256 248 214 236 170 206"/><path d="M256 262C256 222 298 206 342 178"/><path d="M256 250V146"/></g><circle cx="256" cy="398" r="26"/><circle cx="170" cy="206" r="30"/><circle cx="342" cy="178" r="30"/><circle cx="256" cy="128" r="34"/></svg>';
const BROWSER_MARK: Record<string, [string, string]> = {
  chrome: ['C', '#4285f4'], chromium: ['C', '#5b7fd6'], brave: ['B', '#fb542b'], edge: ['E', '#0f8ad8'], vivaldi: ['V', '#ef3939'], firefox: ['F', '#ff7139'],
};

export function createOnboarding({ api, icon, esc, onActive }: Deps) {
  const root = document.getElementById('onboarding')!;
  const card = document.getElementById('ob-card')!;
  const steps = document.getElementById('ob-steps')!;
  const live = document.getElementById('ob-live')!;
  let step: OnboardingStep = 'welcome';
  let open = false;
  /** True when opened from "Run setup again": Escape may close it, and the copy says "again". */
  let rerun = false;
  let info: Info | undefined;
  let engineId = '';
  let browsers: DetectedBrowser[] | undefined;
  let picks = new Map<string, { bookmarks: boolean; history: boolean }>();
  let importing = false;
  let results: ImportResult[] | undefined;
  let startedFresh = false;
  let keys: Record<string, string | null> = {};

  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const announce = (s: string) => { live.textContent = ''; requestAnimationFrame(() => { live.textContent = s; }); };

  root.querySelector('.ob-skip')!.addEventListener('click', () => void finish());
  root.querySelectorAll<HTMLButtonElement>('.ob-winctl [data-win]').forEach(b => b.onclick = () => void api.call(b.dataset.win!));

  // Everything behind the layer is inert while it is open, so Tab stays inside it.
  const setInert = (on: boolean) => {
    for (const el of Array.from(document.body.children)) if (el !== root && el.tagName !== 'SCRIPT') (el as HTMLElement).inert = on;
  };

  api.on('import', (p: ImportProgress) => {
    const row = card.querySelector<HTMLElement>(`.ob-browser[data-id="${p.id}"]`);
    if (!row) return;
    const status = row.querySelector<HTMLElement>('.ob-status')!;
    const bar = row.querySelector<HTMLElement>('.ob-bar')!;
    row.dataset.phase = p.phase;
    bar.classList.toggle('indeterminate', !(p.phase === 'saving' && p.total) && p.phase !== 'done' && p.phase !== 'error');
    if (p.phase === 'done' || p.phase === 'error') {
      bar.style.setProperty('--p', p.phase === 'done' ? '1' : '0');
      status.textContent = p.phase === 'done' ? 'Done' : 'Could not import';
    } else if (p.phase === 'saving' && p.total) {
      bar.style.setProperty('--p', String(p.done / p.total));
      status.textContent = `Adding ${p.done.toLocaleString('en-US')} of ${p.total.toLocaleString('en-US')} pages…`;
    } else status.textContent = PHASE_TEXT[p.phase] ?? '';
  });

  function renderSteps(): void {
    const i = ONBOARDING_STEPS.indexOf(step);
    steps.replaceChildren(...ONBOARDING_STEPS.map((s, j) => {
      const li = document.createElement('li');
      li.className = j < i ? 'past' : j === i ? 'now' : '';
      if (j === i) li.setAttribute('aria-current', 'step');
      li.innerHTML = `<span class="dot" aria-hidden="true">${j < i ? icon('check') : j + 1}</span><span class="lbl">${STEP_LABEL[s]}</span>`;
      li.setAttribute('aria-label', `Step ${j + 1} of ${ONBOARDING_STEPS.length}: ${STEP_LABEL[s]}${j < i ? ', done' : ''}`);
      return li;
    }));
  }

  /** Swaps the card's content with a short slide in the direction of travel, then focuses the step's heading. */
  function go(next: OnboardingStep, focus: 'heading' | 'primary' = 'heading'): void {
    const dir = ONBOARDING_STEPS.indexOf(next) >= ONBOARDING_STEPS.indexOf(step) ? 1 : -1;
    // Re-rendering the same step (import progress, results) must not replay the slide.
    const moved = next !== step || !card.childElementCount;
    step = next;
    root.querySelector<HTMLElement>('.ob-skip')!.hidden = next === 'done';
    renderSteps();
    card.innerHTML = render();
    bind();
    card.classList.remove('enter-fwd', 'enter-back');
    if (moved && !reduced()) {
      void card.offsetWidth;
      card.classList.add(dir > 0 ? 'enter-fwd' : 'enter-back');
    }
    const target = focus === 'primary' ? card.querySelector<HTMLElement>('[data-primary]') : card.querySelector<HTMLElement>('h1');
    target?.focus({ preventScroll: true });
    card.scrollTop = 0;
  }

  // ───────────────────────────── step markup ─────────────────────────────
  function render(): string {
    if (step === 'welcome') return `
      <div class="ob-hero">
        <div class="ob-brand rise" style="--d:0">${MARK}<span>Arbor</span></div>
        <h1 id="ob-title" tabindex="-1" class="rise" style="--d:1">${rerun ? 'Set up Arbor again' : 'Welcome to Arbor'}</h1>
        <p class="ob-lede rise" style="--d:2">A browser where your browsing grows into a tree. Every page you visit becomes a node and every link you follow becomes a branch, so you can always see how you got somewhere and find your way back.</p>
        <ul class="ob-points rise" style="--d:3">
          <li>${icon('waypoints')}<span><b>Trail Graph</b>Your pages and the links between them, as a map.</span></li>
          <li>${icon('shield-check')}<span><b>Security you can read</b>Every site graded in plain words.</span></li>
          <li>${icon('leaf')}<span><b>Spaces</b>Work and personal logins kept apart.</span></li>
        </ul>
        <div class="ob-actions center rise" style="--d:4"><button class="btn primary ob-cta" data-primary data-go="search">Get started ${icon('arrow-right')}</button></div>
        <p class="ob-fine rise" style="--d:5">Takes about a minute. Arbor collects no telemetry and your trail stays on this device.</p>
      </div>`;

    if (step === 'search') {
      const list = info?.engines ?? [];
      const chips = list.map(e => {
        const [letter, color] = engineMark(e);
        const on = e.id === engineId;
        return `<button type="button" role="radio" class="ob-engine" data-engine="${esc(e.id)}" aria-checked="${on}" tabindex="${on ? 0 : -1}" style="--c:${color}" ${info?.locked ? 'disabled' : ''}>
          <span class="m" aria-hidden="true">${esc(letter)}</span><span class="n">${esc(e.name)}</span><span class="tick" aria-hidden="true">${icon('check')}</span></button>`;
      }).join('');
      return `
        <h1 id="ob-title" tabindex="-1">Choose a search engine</h1>
        <p class="ob-sub">Arbor searches with it from the address bar and the new tab. You can change it any time in Security Center › Protection.</p>
        <div class="ob-engines" role="radiogroup" aria-labelledby="ob-title">${chips}</div>
        ${info?.locked ? '<p class="ob-note managed">Your organization manages the search engine.</p>' : ''}
        <div class="ob-actions"><button class="btn" data-go="welcome">${icon('arrow-left')} Back</button><span class="sp"></span>
          <button class="btn primary" data-primary data-save-engine>Continue ${icon('arrow-right')}</button></div>`;
    }

    if (step === 'import') {
      const safe = `<div class="ob-safe">${icon('lock')}<p><b>Passwords and logins are not imported. Sign in again in Arbor.</b>
        Only bookmarks and history are read, from a private copy of each browser's files that is deleted afterwards. Arbor never changes the other browser. Cookies, autofill, payment details and extensions stay where they are.</p></div>`;
      if (!browsers) return `
        <h1 id="ob-title" tabindex="-1">Bring your bookmarks and history</h1>
        <p class="ob-sub">Looking for other browsers on this computer…</p><div class="ob-loading"><span class="ob-bar indeterminate"><i></i></span></div>`;
      const done = !!results;
      const rows = browsers.map(b => {
        const pick = picks.get(b.id) ?? { bookmarks: false, history: false };
        const res = results?.find(r => r.id === b.id);
        const [letter, color] = BROWSER_MARK[b.id] ?? ['?', '#888'];
        const box = (kind: 'bookmarks' | 'history', label: string) => {
          const avail = b[kind];
          return `<label class="ob-check ${avail ? '' : 'off'}"><input type="checkbox" data-pick="${b.id}" data-kind="${kind}" ${pick[kind] && avail ? 'checked' : ''} ${!avail || importing || done ? 'disabled' : ''}>
            <span>${label}</span>${avail ? '' : '<span class="na">not found</span>'}</label>`;
        };
        const outcome = res ? `<div class="ob-result ${res.errors.length ? (res.bookmarks || res.history ? 'partial' : 'failed') : 'ok'}">
            ${icon(res.errors.length && !(res.bookmarks || res.history) ? 'triangle-alert' : 'check')}<div><b>${esc(importSummary(res))}</b>
            ${res.errors.map(e => `<span>${esc(e)}</span>`).join('')}</div></div>` : '';
        return `<div class="ob-browser" data-id="${b.id}" ${res ? 'data-phase="result"' : ''}>
          <div class="ob-bhead"><span class="ob-bmark" style="--c:${color}" aria-hidden="true">${letter}</span>
            <span class="ob-bname"><b>${esc(b.name)}</b><span>${esc(b.note ?? 'Default profile')}</span></span>
            <span class="ob-picks" role="group" aria-label="What to import from ${esc(b.name)}">${box('bookmarks', 'Bookmarks')}${box('history', 'History')}</span></div>
          <div class="ob-progress" aria-hidden="true"><span class="ob-bar indeterminate"><i></i></span><span class="ob-status"></span></div>
          ${outcome}</div>`;
      }).join('');
      const any = [...picks.values()].some(p => p.bookmarks || p.history);
      const empty = !browsers.length;
      const actions = done
        ? `<span class="sp"></span><button class="btn primary" data-primary data-go="done">Continue ${icon('arrow-right')}</button>`
        : `<button class="btn" data-go="search" ${importing ? 'disabled' : ''}>${icon('arrow-left')} Back</button><span class="sp"></span>
           ${empty ? '' : `<button class="btn ghost" data-skip-import ${importing ? 'disabled' : ''}>Skip</button>`}
           <button class="btn ${empty ? 'primary' : ''}" data-fresh ${empty ? 'data-primary' : ''} ${importing ? 'disabled' : ''}>Start fresh</button>
           ${empty ? '' : `<button class="btn primary" data-primary data-import ${!any || importing ? 'disabled' : ''}>${importing ? 'Importing…' : `${icon('download')} Import`}</button>`}`;
      return `
        <h1 id="ob-title" tabindex="-1">Bring your bookmarks and history</h1>
        <p class="ob-sub">${empty ? 'Arbor did not find Chrome, Chromium, Brave, Edge, Vivaldi or Firefox on this computer. Start fresh and your trail grows as you browse.'
          : 'Arbor found these browsers on this computer. Tick what to bring over: bookmarks go to your Bookmarks, and history becomes pages in your Trail Graph.'}</p>
        ${empty ? '' : `<div class="ob-browsers" aria-busy="${importing}">${rows}</div>`}
        ${safe}
        <div class="ob-actions">${actions}</div>`;
    }

    // done
    const recap = (results ?? []).filter(r => (r.bookmarks?.added ?? 0) + (r.history?.added ?? 0) > 0).map(r => `<li>${icon('check')}${esc(importSummary(r))}</li>`).join('');
    const k = (id: string, fallback: string) => esc(formatAccel(keys[id] === undefined ? fallback : keys[id]!).replace(/\+/g, ' ').replace('Shift', '⇧'));
    return `
      <div class="ob-hero">
        <div class="ob-brand rise" style="--d:0">${MARK}</div>
        <h1 id="ob-title" tabindex="-1" class="rise" style="--d:1">You're set</h1>
        <p class="ob-lede rise" style="--d:2">${startedFresh ? 'A fresh start. ' : ''}Four keys worth knowing:</p>
        <ul class="ob-keys rise" style="--d:3">
          <li><kbd>${k('palette', 'Ctrl+K')}</kbd><b>Command palette</b><span>Tabs, history, bookmarks and every command.</span></li>
          <li><kbd>${k('graph', 'Ctrl+Shift+G')}</kbd><b>Trail Graph</b><span>See how your pages connect.</span></li>
          <li><kbd>${k('security', 'Ctrl+Shift+S')}</kbd><b>Security Center</b><span>Site grades, trackers and permissions.</span></li>
          <li><kbd>⇧ Click</kbd><b>Glance</b><span>Preview a link without leaving the page.</span></li>
        </ul>
        ${recap ? `<ul class="ob-recap rise" style="--d:4">${recap}</ul>` : ''}
        <div class="ob-actions center rise" style="--d:5"><button class="btn primary ob-cta" data-primary data-finish>Open a new tab ${icon('arrow-right')}</button></div>
        <p class="ob-fine rise" style="--d:6">Run setup again any time from the command palette or Security Center › Data.</p>
      </div>`;
  }

  // ───────────────────────────── behaviour ─────────────────────────────
  function bind(): void {
    card.querySelectorAll<HTMLButtonElement>('[data-go]').forEach(b => b.onclick = () => go(b.dataset.go as OnboardingStep));
    card.querySelector<HTMLButtonElement>('[data-finish]')?.addEventListener('click', () => void finish());
    card.querySelector<HTMLButtonElement>('[data-save-engine]')?.addEventListener('click', async () => {
      // Same path as the new tab picker and Security Center: setDefaultEngine stores settings.searchEngine.
      if (info && !info.locked && engineId) await api.call('setDefaultEngine', engineId);
      go('import');
      void loadBrowsers();
    });
    const radios = [...card.querySelectorAll<HTMLButtonElement>('.ob-engine')];
    const choose = (b: HTMLButtonElement) => {
      engineId = b.dataset.engine!;
      radios.forEach(r => { const on = r === b; r.setAttribute('aria-checked', String(on)); r.tabIndex = on ? 0 : -1; });
    };
    radios.forEach((b, i) => {
      b.onclick = () => choose(b);
      b.onkeydown = e => {
        const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        const n = radios[(i + d + radios.length) % radios.length]!;
        choose(n); n.focus();
      };
    });
    card.querySelectorAll<HTMLInputElement>('[data-pick]').forEach(c => c.onchange = () => {
      const p = picks.get(c.dataset.pick!) ?? { bookmarks: false, history: false };
      p[c.dataset.kind as 'bookmarks' | 'history'] = c.checked;
      picks.set(c.dataset.pick!, p);
      const imp = card.querySelector<HTMLButtonElement>('[data-import]');
      if (imp) imp.disabled = ![...picks.values()].some(x => x.bookmarks || x.history);
    });
    card.querySelector<HTMLButtonElement>('[data-import]')?.addEventListener('click', () => void runImport());
    card.querySelector<HTMLButtonElement>('[data-fresh]')?.addEventListener('click', () => { startedFresh = true; go('done'); });
    card.querySelector<HTMLButtonElement>('[data-skip-import]')?.addEventListener('click', () => { startedFresh = false; go('done'); });
  }

  async function loadBrowsers(): Promise<void> {
    browsers = undefined;
    results = undefined;
    const list = await api.call<DetectedBrowser[]>('detectBrowsers').catch(() => [] as DetectedBrowser[]);
    browsers = list;
    picks = new Map(list.map(b => [b.id, { bookmarks: b.bookmarks, history: b.history }]));
    if (step === 'import') { go('import'); announce(list.length ? `Found ${list.length} browser${list.length > 1 ? 's' : ''}.` : 'No other browsers found.'); }
  }

  async function runImport(): Promise<void> {
    if (importing || !browsers) return;
    const sel: ImportSelection[] = [...picks.entries()].map(([id, p]) => ({ id: id as ImportSelection['id'], ...p })).filter(s => s.bookmarks || s.history);
    if (!sel.length) return;
    importing = true;
    go('import', 'primary');
    for (const s of sel) card.querySelector<HTMLElement>(`.ob-browser[data-id="${s.id}"]`)?.setAttribute('data-phase', 'queued');
    for (const s of sel) { const st = card.querySelector<HTMLElement>(`.ob-browser[data-id="${s.id}"] .ob-status`); if (st) st.textContent = 'Waiting…'; }
    announce('Importing. This can take a moment.');
    const r = await api.call<ImportResult[] | string>('runImport', sel).catch(e => String(e));
    importing = false;
    results = Array.isArray(r) ? r : [{ id: sel[0]!.id, name: 'Import', errors: [String(r)] }];
    startedFresh = false;
    go('import', 'primary');
    announce(results.map(importSummary).join(' '));
  }

  async function finish(): Promise<void> {
    await api.call('finishOnboarding');
    close();
  }

  function close(): void {
    if (!open) return;
    open = false;
    setInert(false);
    root.classList.add('closing');
    const end = () => { root.classList.add('hidden'); root.classList.remove('closing'); };
    if (reduced()) end(); else setTimeout(end, 240);
    onActive(false);
  }

  return {
    get isOpen() { return open; },
    async open(at: OnboardingStep = 'welcome', again = false): Promise<void> {
      rerun = again;
      if (!open) {
        open = true;
        onActive(true);
        root.classList.remove('hidden', 'closing');
        setInert(true);
      }
      root.classList.toggle('mac', (info?.platform ?? '') === 'darwin');
      info = await api.call<Info>('onboardingInfo');
      root.classList.toggle('mac', info.platform === 'darwin');
      engineId = info.defaultId;
      results = undefined; startedFresh = false;
      try { const rows = await api.call<{ id: string; accel: string | null }[]>('getKeymap'); keys = Object.fromEntries(rows.map(r => [r.id, r.accel])); } catch { keys = {}; }
      go(at);
      if (at === 'import') void loadBrowsers();
    },
    /** Escape: closes a re-run (never mid-import); on a first run it does nothing, so setup is not lost by accident. */
    escape(): void { if (rerun && !importing) close(); },
    close,
  };
}
