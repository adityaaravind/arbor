import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_ENGINES, PICKER_ENGINE_IDS, pickerEngines, scriptJson, validateEngine, resolveSearch, looksLikeUrl, urlFromInput, rankSuggestions, type SearchEngine, type SuggestItem } from '../src/shared/search';

const engines: SearchEngine[] = [
  ...BUILTIN_ENGINES,
  { id: 'custom-1', name: 'SearXNG', url: 'https://searx.example.org/search?q=%s', keyword: 'sx' },
];

test('builtin engines carry their keywords and are all marked builtin', () => {
  const kw = Object.fromEntries(BUILTIN_ENGINES.map(e => [e.id, e.keyword]));
  assert.equal(kw.duckduckgo, 'd');
  assert.equal(kw.wikipedia, 'w');
  assert.equal(kw.github, 'gh');
  assert.equal(kw.youtube, 'yt');
  assert.ok(BUILTIN_ENGINES.every(e => e.builtin === true));
});

test('keyword routing: w, !gh and yt use their engine with the rest as the query', () => {
  const w = resolveSearch('w mycelium', engines, 'duckduckgo');
  assert.equal(w.engine.id, 'wikipedia');
  assert.equal(w.url, 'https://en.wikipedia.org/wiki/Special:Search?search=mycelium');
  const gh = resolveSearch('!gh arbor', engines, 'duckduckgo');
  assert.equal(gh.engine.id, 'github');
  assert.equal(gh.url, 'https://github.com/search?q=arbor');
  assert.equal(resolveSearch('yt lofi beats', engines, 'google').engine.id, 'youtube');
});

test('keyword routing is case-insensitive and works for custom engines', () => {
  assert.equal(resolveSearch('W Mycelium', engines, 'duckduckgo').engine.id, 'wikipedia');
  assert.equal(resolveSearch('sx hello', engines, 'duckduckgo').engine.id, 'custom-1');
});

test('an unknown keyword searches the default engine with the full text', () => {
  const r = resolveSearch('zz foo', engines, 'brave');
  assert.equal(r.engine.id, 'brave');
  assert.equal(r.query, 'zz foo');
  assert.equal(r.url, 'https://search.brave.com/search?q=zz%20foo');
});

test('a bare keyword without a query is not routed', () => {
  assert.equal(resolveSearch('w', engines, 'bing').engine.id, 'bing');
});

test('query encoding: spaces, ampersands and unicode', () => {
  assert.equal(resolveSearch('a & b', engines, 'google').url, 'https://www.google.com/search?q=a%20%26%20b');
  assert.equal(resolveSearch('café 50%', engines, 'google').url, 'https://www.google.com/search?q=caf%C3%A9%2050%25');
  assert.equal(resolveSearch('$1 $&', engines, 'google').url, 'https://www.google.com/search?q=%241%20%24%26');
});

test('falls back to DuckDuckGo when the default id is unknown', () => {
  const r = resolveSearch('cats', engines, 'no-such-engine');
  assert.equal(r.engine.id, 'duckduckgo');
  assert.equal(r.url, 'https://duckduckgo.com/?q=cats');
  assert.equal(resolveSearch('cats', [], 'x').engine.id, 'duckduckgo');
});

test('validateEngine rejects a missing or doubled %s, a javascript: url and a bad protocol', () => {
  assert.match(validateEngine({ name: 'A', url: 'https://a.test/search' }, engines) ?? '', /%s/);
  assert.match(validateEngine({ name: 'A', url: 'https://a.test/?q=%s&r=%s' }, engines) ?? '', /only one %s/);
  assert.notEqual(validateEngine({ name: 'A', url: 'javascript:alert(%s)' }, engines), null);
  assert.notEqual(validateEngine({ name: 'A', url: 'ftp://a.test/?q=%s' }, engines), null);
  assert.notEqual(validateEngine({ name: 'A', url: 'http://[bad/?q=%s' }, engines), null);
});

test('validateEngine rejects a missing name and a duplicate or malformed keyword', () => {
  assert.match(validateEngine({ name: '  ', url: 'https://a.test/?q=%s' }, engines) ?? '', /name/);
  assert.match(validateEngine({ name: 'x'.repeat(41), url: 'https://a.test/?q=%s' }, engines) ?? '', /name/);
  assert.match(validateEngine({ name: 'A', url: 'https://a.test/?q=%s', keyword: 'W' }, engines) ?? '', /keyword/i);
  assert.match(validateEngine({ name: 'A', url: 'https://a.test/?q=%s', keyword: 'has space' }, engines) ?? '', /keyword/i);
  assert.match(validateEngine({ name: 'A', url: 'https://a.test/?q=%s', keyword: 'way-too-long-keyword' }, engines) ?? '', /keyword/i);
});

test('validateEngine accepts a good engine, and lets an engine keep its own keyword when editing', () => {
  assert.equal(validateEngine({ name: 'Mine', url: 'https://search.example.com/?q=%s', keyword: 'mine' }, engines), null);
  assert.equal(validateEngine({ name: 'Mine', url: 'https://search.example.com/?q=%s' }, engines), null);
  assert.equal(validateEngine({ name: 'SearXNG', url: 'https://searx.example.org/search?q=%s', keyword: 'sx' }, engines, 'custom-1'), null);
});

test('looksLikeUrl separates addresses from searches', () => {
  assert.equal(looksLikeUrl('example.com'), true);
  assert.equal(looksLikeUrl('https://example.com/a?b=1'), true);
  assert.equal(looksLikeUrl('localhost:3000'), true);
  assert.equal(looksLikeUrl('192.168.1.1'), true);
  assert.equal(looksLikeUrl('hello world'), false);
  assert.equal(looksLikeUrl('node.js tutorial'), false);
  assert.equal(looksLikeUrl('hello'), false);
  assert.equal(looksLikeUrl(''), false);
});

test('urlFromInput picks the scheme: as-is, http for local hosts, https otherwise', () => {
  assert.equal(urlFromInput('example.com'), 'https://example.com');
  assert.equal(urlFromInput('localhost:3000'), 'http://localhost:3000');
  assert.equal(urlFromInput('192.168.1.1/admin'), 'http://192.168.1.1/admin');
  assert.equal(urlFromInput('arbor://pages/newtab.html'), 'arbor://pages/newtab.html');
});

test('rankSuggestions: tabs beat trail pages beat history, and prefix matches beat substrings', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const items: SuggestItem[] = [
    { kind: 'history', title: 'Notes on gravity', url: 'https://example.org/gravity', visits: 3, lastVisit: now },
    { kind: 'history', title: 'Graph theory - Wikipedia', url: 'https://en.wikipedia.org/wiki/Graph_theory', visits: 2, lastVisit: now },
    { kind: 'trail', title: 'Graph theory', url: 'https://en.wikipedia.org/wiki/Tree_(graph_theory)', visits: 1, lastVisit: now },
    { kind: 'tab', title: 'Graph theory', url: 'https://en.wikipedia.org/wiki/Graph_theory', tabId: 7, visits: 2, lastVisit: now },
    { kind: 'history', title: 'Unrelated', url: 'https://news.example.com/', visits: 50, lastVisit: now },
  ];
  const out = rankSuggestions('gra', items, 6, now);
  assert.deepEqual(out.map(s => s.url), [
    'https://en.wikipedia.org/wiki/Graph_theory',
    'https://en.wikipedia.org/wiki/Tree_(graph_theory)',
    'https://example.org/gravity',
  ]);
  assert.equal(out[0]!.kind, 'tab');
  assert.equal(out[0]!.tabId, 7);
});

test('rankSuggestions dedupes by URL keeping the best kind, and respects the limit', () => {
  const items: SuggestItem[] = [
    { kind: 'history', title: 'Cats', url: 'https://cats.example/', visits: 9 },
    { kind: 'tab', title: 'Cats', url: 'https://cats.example' },
    { kind: 'history', title: 'Cats 2', url: 'https://cats.example/2' },
    { kind: 'history', title: 'Cats 3', url: 'https://cats.example/3' },
  ];
  const out = rankSuggestions('cats', items, 2);
  assert.equal(out.length, 2);
  assert.equal(out[0]!.kind, 'tab');
  assert.equal(out.filter(s => s.url.startsWith('https://cats.example')).length, 2);
  assert.equal(rankSuggestions('cats', items, 0).length, 0);
  assert.equal(rankSuggestions('   ', items).length, 0);
});

test('rankSuggestions matches the URL without scheme or www, and ignores non-matches', () => {
  const items: SuggestItem[] = [
    { kind: 'history', title: 'Home', url: 'https://www.arboretum.org/' },
    { kind: 'history', title: 'Other', url: 'https://example.com/' },
  ];
  assert.deepEqual(rankSuggestions('arbor', items).map(s => s.url), ['https://www.arboretum.org/']);
  assert.deepEqual(rankSuggestions('zzz', items), []);
});

test('new tab picker: the web engines in order, plus a default that is not one of them', () => {
  assert.deepEqual(pickerEngines(engines, 'duckduckgo').map(e => e.id), [...PICKER_ENGINE_IDS]);
  const withCustom = pickerEngines(engines, 'custom-1').map(e => e.id);
  assert.equal(withCustom.length, PICKER_ENGINE_IDS.length + 1);
  assert.equal(withCustom.at(-1), 'custom-1');
  assert.ok(PICKER_ENGINE_IDS.every(id => BUILTIN_ENGINES.some(e => e.id === id)));
});

test('scriptJson cannot break out of a <script> element and round-trips', () => {
  const v = { name: '</script><script>alert(1)</script><!--', s: 'a\u2028b' };
  const out = scriptJson(v);
  assert.ok(!out.includes('<'));
  assert.ok(!out.includes('\u2028'));
  assert.deepEqual(JSON.parse(out), v);
});
