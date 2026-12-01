import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  webkitToUnixMs, prtimeToUnixMs, WEBKIT_EPOCH_OFFSET_MS, parseChromiumBookmarks, chromiumHistoryRows, firefoxHistoryRows,
  parseFirefoxBookmarks, firefoxDefaultProfile, isImportableUrl, mergeHistory, mergeBookmarks, importSummary, IMPORT_FILES,
  type Bookmark, type MergeNode, type FirefoxBookmarkRow,
} from '../src/shared/import';
import { nodeId } from '../src/shared/trails';
import { needsFirstRun } from '../src/shared/onboarding';
import { baseDirs, browserRoots, chromiumDefaultProfile, firefoxProfileDir } from '../src/main/browser-paths';
import { runImportJob } from '../src/main/import-job';
import { detectBrowsers } from '../src/main/importer';

const FIX = path.resolve('test/fixtures/import');
const read = (p: string) => fs.readFileSync(path.join(FIX, p), 'utf8');
const JAN_1_2024 = Date.UTC(2024, 0, 1);
const JUN_1_2024 = Date.UTC(2024, 5, 1);

/** Builds a SQLite file from a fixture .sql script (synthetic data only). */
function sqliteFrom(sqlFile: string, dest: string): string {
  const db = new DatabaseSync(dest);
  db.exec(read(sqlFile));
  db.close();
  return dest;
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'arbor-import-test-'));
const sha = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// ───────────────────────────── time ─────────────────────────────
test('Chromium WebKit time: microseconds since 1601 become Unix milliseconds', () => {
  assert.equal(webkitToUnixMs(13348540800000000), JAN_1_2024);
  assert.equal(webkitToUnixMs('13361673600000000'), JUN_1_2024);
  assert.equal(webkitToUnixMs(13361673600000000n), JUN_1_2024);
  assert.equal(webkitToUnixMs(WEBKIT_EPOCH_OFFSET_MS * 1000), undefined, 'the Unix epoch itself is not a real visit');
  assert.equal(webkitToUnixMs(0), undefined);
  assert.equal(webkitToUnixMs('0'), undefined);
  assert.equal(webkitToUnixMs(null), undefined);
  assert.equal(webkitToUnixMs('garbage'), undefined);
});

test('BigInt and string inputs past 2^53 keep millisecond precision', () => {
  // 2024-06-01T00:00:00.123456Z in WebKit microseconds
  const micros = (BigInt(JUN_1_2024 + 123) + BigInt(WEBKIT_EPOCH_OFFSET_MS)) * 1000n + 456n;
  assert.ok(micros > BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(webkitToUnixMs(micros), JUN_1_2024 + 123);
  assert.equal(webkitToUnixMs(micros.toString()), JUN_1_2024 + 123);
});

test('Firefox PRTime: microseconds since the Unix epoch', () => {
  assert.equal(prtimeToUnixMs(1717200000000000), JUN_1_2024);
  assert.equal(prtimeToUnixMs(null), undefined);
  assert.equal(prtimeToUnixMs(0), undefined);
});

test('only http and https URLs are importable', () => {
  assert.ok(isImportableUrl('https://example.com/'));
  assert.ok(isImportableUrl('http://localhost:3000/x'));
  for (const u of ['javascript:alert(1)', 'chrome://settings/', 'file:///etc/passwd', 'place:sort=8', 'data:text/html,hi', 'not a url', 42, null])
    assert.equal(isImportableUrl(u), false, String(u));
});

// ───────────────────────────── Chromium ─────────────────────────────
test('Chromium bookmarks: folders become paths, non-web URLs are skipped, titles are tidied', () => {
  const list = parseChromiumBookmarks(JSON.parse(read('chromium/Bookmarks')));
  assert.deepEqual(list.map(b => [b.title, b.folder]), [
    ['Example Docs', 'Bookmarks bar'],
    ['Graph theory', 'Bookmarks bar / Research'],
    ['Trees (data structure)', 'Bookmarks bar / Research / Deep'],
    ['https://untitled.example.net/page', 'Other bookmarks'],
  ]);
  assert.equal(list[0]!.added, JAN_1_2024);
  assert.equal(list[3]!.added, undefined, 'date_added "0" means unknown');
  assert.ok(!list.some(b => b.url.startsWith('javascript:') || b.url.startsWith('chrome:')));
});

test('Chromium bookmarks: a file without roots is rejected, empty roots give nothing', () => {
  assert.throws(() => parseChromiumBookmarks({}));
  assert.throws(() => parseChromiumBookmarks(null));
  assert.deepEqual(parseChromiumBookmarks({ roots: { bookmark_bar: { children: [] }, sync_transaction_version: '1' } }), []);
});

test('Chromium history rows: times converted, non-web and never-visited rows dropped', () => {
  const pages = chromiumHistoryRows([
    { url: 'https://a.example/', title: 'A', visit_count: 3n, last_visit_time: 13348540800000000n },
    { url: 'chrome://newtab/', title: 'New Tab', visit_count: 9, last_visit_time: 13348540800000000 },
    { url: 'https://b.example/', title: '', visit_count: 0, last_visit_time: 0 },
    { url: 'https://c.example/', title: null, visit_count: 0, last_visit_time: '13361673600000000' },
  ]);
  assert.deepEqual(pages, [
    { url: 'https://a.example/', title: 'A', visits: 3, lastVisit: JAN_1_2024 },
    { url: 'https://c.example/', title: 'https://c.example/', visits: 1, lastVisit: JUN_1_2024 },
  ]);
});

// ───────────────────────────── Firefox ─────────────────────────────
test('Firefox bookmarks: roots named, tags subtree skipped, place: and javascript: skipped', () => {
  const dir = tmpDir();
  try {
    const db = new DatabaseSync(sqliteFrom('firefox/places.sql', path.join(dir, 'places.sqlite')));
    const rows = db.prepare('SELECT b.id AS id, b.type AS type, b.parent AS parent, b.title AS title, b.guid AS guid, b.dateAdded AS dateAdded, p.url AS url FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = b.fk').all() as unknown as FirefoxBookmarkRow[];
    db.close();
    const list = parseFirefoxBookmarks(rows);
    assert.deepEqual(list.map(b => [b.url, b.title, b.folder]), [
      ['https://www.mozilla.org/en-US/', 'Mozilla', 'Bookmarks toolbar'],
      ['https://developer.mozilla.org/en-US/docs/Web', 'MDN', 'Bookmarks toolbar / Research'],
      ['https://bookmarked-only.example.com/', 'https://bookmarked-only.example.com/', 'Other bookmarks'],
    ]);
    assert.equal(list[0]!.added, JUN_1_2024);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Firefox bookmarks: a parent loop does not hang', () => {
  const rows: FirefoxBookmarkRow[] = [
    { id: 20, type: 2, parent: 21, title: 'A' }, { id: 21, type: 2, parent: 20, title: 'B' },
    { id: 22, type: 1, parent: 20, title: 'x', url: 'https://x.example/' },
  ];
  assert.doesNotThrow(() => parseFirefoxBookmarks(rows));
});

test('Firefox history rows: visited, non-hidden web pages only (the SQL filters hidden; rows filter the rest)', () => {
  const pages = firefoxHistoryRows([
    { url: 'https://www.mozilla.org/en-US/', title: 'Mozilla', visit_count: 4, last_visit_date: 1717200000000000 },
    { url: 'place:sort=8', title: 'q', visit_count: 1, last_visit_date: 1717200000000000 },
    { url: 'https://x.example/', title: 'never', visit_count: 0, last_visit_date: null },
  ]);
  assert.deepEqual(pages, [{ url: 'https://www.mozilla.org/en-US/', title: 'Mozilla', visits: 4, lastVisit: JUN_1_2024 }]);
});

test('profiles.ini: the install default wins over Default=1; older files use Default=1', () => {
  assert.deepEqual(firefoxDefaultProfile(read('firefox/profiles.ini')), { path: 'Profiles/abcd1234.default-release', relative: true });
  assert.deepEqual(firefoxDefaultProfile(read('firefox/profiles-legacy.ini')), { path: 'Profiles/main.default', relative: true });
  assert.deepEqual(firefoxDefaultProfile('[Profile0]\nName=only\nIsRelative=0\nPath=/opt/ff/only\n'), { path: '/opt/ff/only', relative: false });
  assert.equal(firefoxDefaultProfile('[General]\nVersion=2\n'), null);
  assert.equal(firefoxDefaultProfile(''), null);
});

// ───────────────────────────── profile paths per platform ─────────────────────────────
test('profile paths on Linux use XDG config (or ~/.config) plus Flatpak/Snap fallbacks', () => {
  const d = baseDirs('linux', '/home/ana', {});
  const r = browserRoots('linux', d);
  assert.equal(r.chrome[0], '/home/ana/.config/google-chrome');
  assert.equal(r.chromium[0], '/home/ana/.config/chromium');
  assert.equal(r.brave[0], '/home/ana/.config/BraveSoftware/Brave-Browser');
  assert.equal(r.edge[0], '/home/ana/.config/microsoft-edge');
  assert.equal(r.vivaldi[0], '/home/ana/.config/vivaldi');
  assert.equal(r.firefox[0], '/home/ana/.mozilla/firefox');
  assert.ok(r.firefox.includes('/home/ana/snap/firefox/common/.mozilla/firefox'));
  assert.ok(r.chrome.includes('/home/ana/.var/app/com.google.Chrome/config/google-chrome'));
  assert.equal(chromiumDefaultProfile('linux', r.chrome[0]!), '/home/ana/.config/google-chrome/Default');
  const x = browserRoots('linux', baseDirs('linux', '/home/ana', { XDG_CONFIG_HOME: '/data/cfg' }));
  assert.equal(x.chrome[0], '/data/cfg/google-chrome');
  const rel = browserRoots('linux', baseDirs('linux', '/home/ana', { XDG_CONFIG_HOME: 'relative/cfg' }));
  assert.equal(rel.chrome[0], '/home/ana/.config/google-chrome', 'a relative XDG_CONFIG_HOME is ignored, as the spec says');
});

test('profile paths on macOS live in ~/Library/Application Support', () => {
  const r = browserRoots('darwin', baseDirs('darwin', '/Users/ana'));
  assert.equal(r.chrome[0], '/Users/ana/Library/Application Support/Google/Chrome');
  assert.equal(r.chromium[0], '/Users/ana/Library/Application Support/Chromium');
  assert.equal(r.brave[0], '/Users/ana/Library/Application Support/BraveSoftware/Brave-Browser');
  assert.equal(r.edge[0], '/Users/ana/Library/Application Support/Microsoft Edge');
  assert.equal(r.vivaldi[0], '/Users/ana/Library/Application Support/Vivaldi');
  assert.equal(r.firefox[0], '/Users/ana/Library/Application Support/Firefox');
});

test('profile paths on Windows use %LOCALAPPDATA% (Chromium family) and %APPDATA% (Firefox)', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\Ana\\AppData\\Local', APPDATA: 'C:\\Users\\Ana\\AppData\\Roaming' };
  const r = browserRoots('win32', baseDirs('win32', 'C:\\Users\\Ana', env));
  assert.equal(r.chrome[0], 'C:\\Users\\Ana\\AppData\\Local\\Google\\Chrome\\User Data');
  assert.equal(r.chromium[0], 'C:\\Users\\Ana\\AppData\\Local\\Chromium\\User Data');
  assert.equal(r.brave[0], 'C:\\Users\\Ana\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data');
  assert.equal(r.edge[0], 'C:\\Users\\Ana\\AppData\\Local\\Microsoft\\Edge\\User Data');
  assert.equal(r.vivaldi[0], 'C:\\Users\\Ana\\AppData\\Local\\Vivaldi\\User Data');
  assert.equal(r.firefox[0], 'C:\\Users\\Ana\\AppData\\Roaming\\Mozilla\\Firefox');
  assert.equal(chromiumDefaultProfile('win32', r.edge[0]!), 'C:\\Users\\Ana\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default');
  // Without the variables, the standard folders under the home directory are used.
  const bare = browserRoots('win32', baseDirs('win32', 'C:\\Users\\Ana', {}));
  assert.equal(bare.chrome[0], 'C:\\Users\\Ana\\AppData\\Local\\Google\\Chrome\\User Data');
  assert.equal(bare.firefox[0], 'C:\\Users\\Ana\\AppData\\Roaming\\Mozilla\\Firefox');
});

test('Firefox profile directory resolves relative paths with the platform separator', () => {
  const ini = read('firefox/profiles.ini');
  assert.equal(firefoxProfileDir('linux', '/home/ana/.mozilla/firefox', ini), '/home/ana/.mozilla/firefox/Profiles/abcd1234.default-release');
  assert.equal(firefoxProfileDir('win32', 'C:\\Users\\Ana\\AppData\\Roaming\\Mozilla\\Firefox', ini), 'C:\\Users\\Ana\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\abcd1234.default-release');
  assert.equal(firefoxProfileDir('darwin', '/Users/ana/Library/Application Support/Firefox', ini), '/Users/ana/Library/Application Support/Firefox/Profiles/abcd1234.default-release');
  assert.equal(firefoxProfileDir('linux', '/x', '[General]\n'), null);
});

// ───────────────────────────── idempotent merge ─────────────────────────────
test('history merge adds pages once; importing again changes nothing', () => {
  const nodes: Record<string, MergeNode> = {};
  const pages = [
    { url: 'https://a.example/page#frag', title: 'A', visits: 3, lastVisit: JAN_1_2024 },
    { url: 'https://a.example/page/', title: 'A again', visits: 5, lastVisit: JUN_1_2024 },
    { url: 'https://b.example/', title: 'B', visits: 1, lastVisit: JUN_1_2024 },
  ];
  const first = mergeHistory(nodes, pages, 'personal', nodeId);
  assert.deepEqual(first.added, ['https://a.example/page', 'https://b.example/']);
  assert.equal(first.existing, 0, 'a duplicate inside one import is not "already in Arbor"');
  const snapshot = JSON.stringify(nodes);
  const second = mergeHistory(nodes, pages, 'personal', nodeId);
  assert.deepEqual(second.added, []);
  assert.equal(second.existing, 3);
  assert.equal(JSON.stringify(nodes), snapshot);
  assert.equal(nodes['https://a.example/page']!.visits, 5);
  assert.equal(nodes['https://a.example/page']!.first, JAN_1_2024);
  assert.equal(nodes['https://a.example/page']!.last, JUN_1_2024);
  assert.equal(nodes['https://a.example/page']!.host, 'a.example');
});

test('history merge keeps a page the user already visited, only widening its times', () => {
  const now = Date.UTC(2025, 0, 1);
  const nodes: Record<string, MergeNode> = {
    'https://b.example/': { id: 'https://b.example/', url: 'https://b.example/', title: 'Mine', host: 'b.example', spaceId: 'work', visits: 9, first: now, last: now },
  };
  const r = mergeHistory(nodes, [{ url: 'https://b.example/', title: 'Theirs', visits: 2, lastVisit: JAN_1_2024 }], 'personal', nodeId);
  assert.deepEqual(r, { added: [], existing: 1 });
  assert.deepEqual(nodes['https://b.example/'], { id: 'https://b.example/', url: 'https://b.example/', title: 'Mine', host: 'b.example', spaceId: 'work', visits: 9, first: JAN_1_2024, last: now });
});

test('bookmark merge skips URLs already bookmarked, so a second import adds nothing', () => {
  const list: Bookmark[] = [];
  const incoming = parseChromiumBookmarks(JSON.parse(read('chromium/Bookmarks')));
  assert.deepEqual(mergeBookmarks(list, incoming, 'chrome', nodeId, 1), { added: 4, existing: 0 });
  assert.deepEqual(mergeBookmarks(list, incoming, 'chrome', nodeId, 2), { added: 0, existing: 4 });
  assert.equal(list.length, 4);
  assert.equal(new Set(list.map(b => b.id)).size, 4, 'ids are unique');
  // The same page from another browser, written slightly differently, is still a duplicate.
  assert.deepEqual(mergeBookmarks(list, [{ url: 'https://example.org/trees', title: 'T', folder: '' }], 'firefox', nodeId, 3), { added: 0, existing: 1 });
});

test('import summary reads like a sentence', () => {
  assert.equal(importSummary({ id: 'chrome', name: 'Google Chrome', bookmarks: { added: 412, existing: 0 }, history: { added: 1850, existing: 0 }, errors: [] }),
    'Imported 412 bookmarks and 1,850 history entries from Chrome.');
  assert.equal(importSummary({ id: 'firefox', name: 'Firefox', bookmarks: { added: 1, existing: 3 }, errors: [] }),
    'Imported 1 bookmark from Firefox (3 already in Arbor).');
  assert.equal(importSummary({ id: 'edge', name: 'Microsoft Edge', errors: ['History: locked'] }), 'Nothing was imported from Edge.');
});

test('first run: only a fresh profile or an unfinished setup shows onboarding', () => {
  assert.equal(needsFirstRun({}, false), true, 'fresh profile');
  assert.equal(needsFirstRun({}, true), false, 'profile from an older Arbor');
  assert.equal(needsFirstRun({ firstRunDone: false }, true), true, 'quit halfway through');
  assert.equal(needsFirstRun({ firstRunDone: true }, false), false);
});

// ───────────────────────────── end to end on synthetic profiles ─────────────────────────────
test('import job reads a Chromium profile from a temp copy and never changes the source', async () => {
  const profile = tmpDir();
  try {
    fs.copyFileSync(path.join(FIX, 'chromium/Bookmarks'), path.join(profile, 'Bookmarks'));
    const history = sqliteFrom('chromium/history.sql', path.join(profile, 'History'));
    const before = sha(history);
    const mtime = fs.statSync(history).mtimeMs;
    const phases: string[] = [];
    const r = await runImportJob({ family: 'chromium', profile, name: 'Chromium', bookmarks: true, history: true, historyLimit: 100 }, p => phases.push(p));
    assert.deepEqual(r.errors, []);
    assert.equal(r.bookmarks!.length, 4);
    assert.deepEqual(r.pages!.map(p => p.url), ['https://en.wikipedia.org/wiki/Graph_theory', 'https://news.example.org/item?id=42', 'https://docs.example.com/']);
    assert.equal(r.pages![0]!.lastVisit, JUN_1_2024);
    assert.equal(r.pages![0]!.visits, 7);
    assert.deepEqual(phases, ['bookmarks', 'copying', 'history']);
    assert.equal(sha(history), before, 'source database unchanged');
    assert.equal(fs.statSync(history).mtimeMs, mtime);
    assert.deepEqual(fs.readdirSync(profile).sort(), ['Bookmarks', 'History'], 'nothing written next to the source');
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('import job honours the history limit (most recent first)', async () => {
  const profile = tmpDir();
  try {
    sqliteFrom('chromium/history.sql', path.join(profile, 'History'));
    const r = await runImportJob({ family: 'chromium', profile, name: 'Chromium', bookmarks: false, history: true, historyLimit: 1 });
    assert.deepEqual(r.pages!.map(p => p.url), ['https://en.wikipedia.org/wiki/Graph_theory']);
    assert.equal(r.bookmarks, undefined);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('import job reads a Firefox places.sqlite (with a WAL file present) and cleans up its temp copy', async () => {
  const profile = tmpDir();
  const tmpBefore = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('arbor-import-') && !n.startsWith('arbor-import-test-'));
  try {
    const places = sqliteFrom('firefox/places.sql', path.join(profile, 'places.sqlite'));
    // Leave the database in WAL mode with an uncheckpointed write, like a running Firefox.
    const live = new DatabaseSync(places);
    live.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO moz_places (id, url, title, visit_count, hidden, last_visit_date) VALUES (7, 'https://wal.example.com/', 'Only in the WAL', 2, 0, 1717300000000000);");
    const r = await runImportJob({ family: 'firefox', profile, name: 'Firefox', bookmarks: true, history: true, historyLimit: 100 });
    live.close();
    assert.deepEqual(r.errors, []);
    assert.equal(r.bookmarks!.length, 3);
    assert.deepEqual(r.pages!.map(p => p.url), ['https://wal.example.com/', 'https://www.mozilla.org/en-US/', 'https://developer.mozilla.org/en-US/docs/Web']);
    const tmpAfter = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('arbor-import-') && !n.startsWith('arbor-import-test-'));
    assert.deepEqual(tmpAfter.sort(), tmpBefore.sort(), 'temp copy removed');
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('missing and damaged files are reported per kind, not thrown', async () => {
  const profile = tmpDir();
  try {
    fs.writeFileSync(path.join(profile, 'Bookmarks'), '{ not json');
    fs.writeFileSync(path.join(profile, 'History'), 'this is not a sqlite database at all, just text padding '.repeat(20));
    const r = await runImportJob({ family: 'chromium', profile, name: 'Vivaldi', bookmarks: true, history: true, historyLimit: 10 });
    assert.equal(r.bookmarks, undefined);
    assert.equal(r.pages, undefined);
    assert.equal(r.errors.length, 2);
    assert.match(r.errors[0]!, /^Bookmarks: the file could not be read/);
    assert.match(r.errors[1]!, /^History: the file could not be read/);
    const empty = tmpDir();
    const m = await runImportJob({ family: 'firefox', profile: empty, name: 'Firefox', bookmarks: true, history: true, historyLimit: 10 });
    assert.deepEqual(m.errors.map(e => e.split(':')[0]), ['Bookmarks', 'History']);
    assert.match(m.errors[0]!, /nothing to import/);
    fs.rmSync(empty, { recursive: true, force: true });
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('the importer only knows bookmark and history files, never credential stores', () => {
  const names: string[] = Object.values(IMPORT_FILES).flatMap(f => Object.values(f));
  for (const forbidden of ['Login Data', 'Cookies', 'Web Data', 'logins.json', 'key4.db', 'cookies.sqlite', 'formhistory.sqlite', 'Local State'])
    assert.ok(!names.includes(forbidden), forbidden);
});

test('detection finds browsers in a synthetic home and reports what each can give', async () => {
  const home = tmpDir();
  try {
    const chrome = path.join(home, '.config', 'google-chrome', 'Default');
    fs.mkdirSync(chrome, { recursive: true });
    fs.copyFileSync(path.join(FIX, 'chromium/Bookmarks'), path.join(chrome, 'Bookmarks'));
    sqliteFrom('chromium/history.sql', path.join(chrome, 'History'));
    fs.mkdirSync(path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'), { recursive: true });   // installed, never opened
    const ff = path.join(home, '.mozilla', 'firefox');
    fs.mkdirSync(path.join(ff, 'Profiles', 'abcd1234.default-release'), { recursive: true });
    fs.copyFileSync(path.join(FIX, 'firefox/profiles.ini'), path.join(ff, 'profiles.ini'));
    sqliteFrom('firefox/places.sql', path.join(ff, 'Profiles', 'abcd1234.default-release', 'places.sqlite'));
    const found = await detectBrowsers('linux', baseDirs('linux', home));
    assert.deepEqual(found.map(f => [f.id, f.bookmarks, f.history, f.note ?? '']), [
      ['chrome', true, true, ''],
      ['brave', false, false, 'No default profile found.'],
      ['firefox', true, true, ''],
    ]);
    assert.equal(found[2]!.profile, path.posix.join(home, '.mozilla', 'firefox', 'Profiles', 'abcd1234.default-release'));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
