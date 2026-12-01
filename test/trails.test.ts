import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subtree, trailToMarkdown, trailToJSON, type TNode, type TEdge, type SavedTrail } from '../src/shared/trails';

const node = (id: string, title = id, first = 0): TNode =>
  ({ id, url: `https://x.test/${id}`, title, host: 'x.test', spaceId: 's', visits: 1, first, last: first });
const edge = (from: string, to: string): TEdge => ({ from, to, kind: 'nav', count: 1, last: 0 });

test('subtree collects descendants only, not ancestors or siblings', () => {
  // root R -> A -> B, R -> C, P -> R (ancestor), S -> C (sibling path)
  const nodes = ['R', 'A', 'B', 'C', 'P', 'S'].map(id => node(id));
  const edges = [edge('R', 'A'), edge('A', 'B'), edge('R', 'C'), edge('P', 'R'), edge('S', 'C')];
  const s = subtree('R', nodes, edges);
  assert.deepEqual(s.nodes.map(n => n.id), ['R', 'A', 'C', 'B']);
  assert.deepEqual(s.edges.map(e => `${e.from}>${e.to}`).sort(), ['A>B', 'R>A', 'R>C']);
});

test('subtree terminates on a cycle and visits each node once', () => {
  const nodes = [node('A'), node('B')];
  const s = subtree('A', nodes, [edge('A', 'B'), edge('B', 'A')]);
  assert.deepEqual(s.nodes.map(n => n.id), ['A', 'B']);
  assert.equal(s.edges.length, 2);
});

test('subtree respects the limit', () => {
  const nodes = ['R', 'A', 'B', 'C'].map(id => node(id));
  const edges = [edge('R', 'A'), edge('R', 'B'), edge('A', 'C')];
  const s = subtree('R', nodes, edges, 2);
  assert.deepEqual(s.nodes.map(n => n.id), ['R', 'A']);
  assert.deepEqual(s.edges.map(e => `${e.from}>${e.to}`), ['R>A']);
});

test('subtree returns empty arrays for an unknown root', () => {
  const s = subtree('nope', [node('A')], [edge('A', 'A')]);
  assert.deepEqual(s, { nodes: [], edges: [] });
});

const trail = (nodes: TNode[], edges: TEdge[], rootId = 'R'): SavedTrail =>
  ({ id: 't', name: 'My trail', createdAt: Date.UTC(2026, 0, 2, 12), rootId, nodes, edges });

test('trailToMarkdown writes the header and counts pages', () => {
  const md = trailToMarkdown(trail([node('R', 'Root')], []));
  assert.equal(md, '# My trail\n\n> Saved from Arbor on 2026-01-02 · 1 pages\n\n- [Root](https://x.test/R)\n');
});

test('trailToMarkdown nests a 3-level tree with 2-space indents, children by first-seen', () => {
  const nodes = [node('R', 'Root', 0), node('B', 'Bee', 2), node('A', 'Ay', 1), node('A1', 'Ay child', 3)];
  const edges = [edge('R', 'B'), edge('R', 'A'), edge('A', 'A1')];
  const lines = trailToMarkdown(trail(nodes, edges)).trimEnd().split('\n');
  assert.deepEqual(lines.slice(4), [
    '- [Root](https://x.test/R)',
    '  - [Ay](https://x.test/A)',
    '    - [Ay child](https://x.test/A1)',
    '  - [Bee](https://x.test/B)',
  ]);
});

test('trailToMarkdown prints each node once even with a cycle', () => {
  const nodes = [node('R', 'Root', 0), node('A', 'A', 1)];
  const md = trailToMarkdown(trail(nodes, [edge('R', 'A'), edge('A', 'R')]));
  const items = md.split('\n').filter(l => l.startsWith('  ') || l.startsWith('- '));
  assert.deepEqual(items, ['- [Root](https://x.test/R)', '  - [A](https://x.test/A)']);
});

test('trailToMarkdown appends unreached nodes at depth 0', () => {
  const md = trailToMarkdown(trail([node('R', 'Root'), node('Z', 'Loose')], []));
  assert.match(md, /- \[Root\]\(https:\/\/x\.test\/R\)\n- \[Loose\]\(https:\/\/x\.test\/Z\)\n$/);
});

test('trailToMarkdown escapes square brackets in titles', () => {
  const md = trailToMarkdown(trail([node('R', 'Tree [graph] theory')], []));
  assert.ok(md.includes('- [Tree \\[graph\\] theory](https://x.test/R)'), md);
});

test('trailToJSON round-trips a trail through JSON.parse', () => {
  const nodes = [node('R', 'Root', 1000), node('A', 'Ay', 2000)];
  const edges = [edge('R', 'A')];
  const parsed = JSON.parse(trailToJSON(trail(nodes, edges)));
  assert.equal(parsed.name, 'My trail');
  assert.equal(parsed.createdAt, '2026-01-02T12:00:00.000Z');
  assert.equal(parsed.rootId, 'R');
  assert.deepEqual(parsed.nodes, nodes);
  assert.deepEqual(parsed.edges, edges);
});

test('trailToJSON is pretty-printed with 2-space indent and ends with a newline', () => {
  const json = trailToJSON(trail([node('R', 'Root')], []));
  assert.ok(json.includes('\n  "name": "My trail",\n'), json);
  assert.ok(json.endsWith('}\n'), json);
});
