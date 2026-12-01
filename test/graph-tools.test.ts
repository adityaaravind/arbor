import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortestPath, neighbourhood, toLayout, sanitizeLayout, mergeLayout, type Link } from '../src/shared/graph-tools';

const L = (s: string): Link[] => s.split(' ').map(p => { const [from, to] = p.split('>'); return { from: from!, to: to! }; });

test('shortestPath finds the fewest links and ignores link direction', () => {
  // A>B>C>D, and a shortcut D>A pointing "backwards"
  const links = L('A>B B>C C>D D>A');
  assert.deepEqual(shortestPath('A', 'D', links), ['A', 'D']);
  // B to D is two links either way round the cycle; the backwards D>A link counts as much as a forward one
  assert.deepEqual(shortestPath('B', 'D', links), ['B', 'A', 'D']);
  assert.deepEqual(shortestPath('C', 'A', links)?.length, 3);
});

test('shortestPath respects the hop cap', () => {
  const chain = L('A>B B>C C>D D>E E>F F>G G>H');
  assert.deepEqual(shortestPath('A', 'G', chain, 6), ['A', 'B', 'C', 'D', 'E', 'F', 'G']);
  assert.equal(shortestPath('A', 'H', chain, 6), null);
  assert.equal(shortestPath('A', 'H', chain, 7)?.length, 8);
  assert.equal(shortestPath('A', 'B', chain, 0), null);
});

test('shortestPath: same node, unknown nodes, disconnected parts, cycles', () => {
  const links = L('A>B B>A B>C X>Y');
  assert.deepEqual(shortestPath('A', 'A', links), ['A']);
  assert.equal(shortestPath('A', 'Z', links), null);
  assert.equal(shortestPath('A', 'Y', links), null);
  assert.deepEqual(shortestPath('C', 'A', links), ['C', 'B', 'A']);
});

test('shortestPath is stable: ties go to the neighbour linked first', () => {
  const links = L('S>P S>Q P>T Q>T');
  assert.deepEqual(shortestPath('S', 'T', links), ['S', 'P', 'T']);
});

test('neighbourhood collects nodes within N hops, undirected', () => {
  const links = L('A>B B>C C>D Z>A E>F');
  assert.deepEqual([...neighbourhood('A', links, 1)].sort(), ['A', 'B', 'Z']);
  assert.deepEqual([...neighbourhood('A', links, 2)].sort(), ['A', 'B', 'C', 'Z']);
  assert.deepEqual([...neighbourhood('A', links, 3)].sort(), ['A', 'B', 'C', 'D', 'Z']);
  assert.deepEqual([...neighbourhood('A', links, 0)], ['A']);
  assert.deepEqual([...neighbourhood('lonely', links, 2)], ['lonely']);
});

test('layout round-trips through JSON with rounding and pins', () => {
  const saved = toLayout([
    { id: 'https://a.test/x', x: 12.345, y: -7.06, pinned: true },
    { id: 'hub:a.test', x: 0, y: 1 },
    { id: 'nan', x: NaN, y: 3 },
  ]);
  assert.deepEqual(saved, { 'https://a.test/x': { x: 12.3, y: -7.1, pinned: true }, 'hub:a.test': { x: 0, y: 1 } });
  assert.deepEqual(sanitizeLayout(JSON.parse(JSON.stringify(saved))), saved);
});

test('sanitizeLayout drops malformed entries and clamps', () => {
  const raw = { ok: { x: 1, y: 2, pinned: 'yes' }, big: { x: 1e12, y: -1e12 }, str: { x: '1', y: 2 }, nul: null, arr: [1, 2], '': { x: 0, y: 0 } };
  assert.deepEqual(sanitizeLayout(raw), { ok: { x: 1, y: 2 }, big: { x: 1e6, y: -1e6 } });
  assert.deepEqual(sanitizeLayout(null), {});
  assert.deepEqual(sanitizeLayout([{ x: 1, y: 1 }]), {});
  assert.deepEqual(sanitizeLayout('nope'), {});
  assert.equal(Object.keys(sanitizeLayout({ a: { x: 0, y: 0 }, b: { x: 0, y: 0 }, c: { x: 0, y: 0 } }, 2)).length, 2);
});

test('mergeLayout: the patch wins, untouched nodes keep their place, oldest go first over the cap', () => {
  const base = { a: { x: 1, y: 1 }, b: { x: 2, y: 2, pinned: true }, c: { x: 3, y: 3 } };
  assert.deepEqual(mergeLayout(base, { b: { x: 9, y: 9 } }), { a: { x: 1, y: 1 }, c: { x: 3, y: 3 }, b: { x: 9, y: 9 } });
  assert.deepEqual(Object.keys(mergeLayout(base, { d: { x: 0, y: 0 } }, 3)), ['b', 'c', 'd']);
});
