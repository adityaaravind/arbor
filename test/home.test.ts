import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeData, iconUrl, type HomeNode } from '../src/shared/home';

const n = (url: string, visits: number, last: number, favicon?: string): HomeNode =>
  ({ url, title: url, host: new URL(url).host, visits, last, favicon });

test('top sites group pages by site, rank by total visits and open the most-visited page', () => {
  const nodes = [n('https://www.a.com/x', 3, 1), n('https://a.com/y', 4, 2, 'https://a.com/f.ico'), n('https://b.org/', 5, 3), n('arbor://pages/newtab.html', 99, 9)];
  const r = homeData(nodes, [], iconUrl);
  assert.deepEqual(r.top.map(t => [t.host, t.url]), [['a.com', 'https://a.com/y'], ['b.org', 'https://b.org/']]);
  assert.equal(r.top[0]!.icon, 'arbor://pages/favicon?u=https%3A%2F%2Fa.com%2Ff.ico');
});

test('recent skips top-site pages; bookmarks are newest first and borrow a site favicon', () => {
  const nodes = [n('https://a.com/', 9, 1, 'https://a.com/f.ico'), n('https://a.com/old', 1, 2), n('https://a.com/new', 1, 5)];
  const r = homeData(nodes, [{ url: 'https://a.com/doc', title: 'Doc', added: 1 }, { url: 'https://c.net/', title: 'C', added: 2 }, { url: 'javascript:alert(1)', title: 'x', added: 3 }], iconUrl, { top: 1, recent: 5, bookmarks: 5 });
  assert.deepEqual(r.recent.map(x => x.url), ['https://a.com/new', 'https://a.com/old']);
  assert.deepEqual(r.bookmarks.map(b => b.title), ['C', 'Doc']);
  assert.ok(r.bookmarks[1]!.icon?.startsWith('arbor://pages/favicon?'));
});

test('empty data gives empty lists, and only image data URLs or http(s) icons are kept', () => {
  assert.deepEqual(homeData([], [], iconUrl), { top: [], recent: [], bookmarks: [] });
  assert.equal(iconUrl('data:image/png;base64,AA'), 'data:image/png;base64,AA');
  assert.equal(iconUrl('data:text/html,<b>'), undefined);
  assert.equal(iconUrl('file:///etc/passwd'), undefined);
});
