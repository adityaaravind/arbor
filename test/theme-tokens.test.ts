import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The neumorphic tokens live once in src/renderer/style.css. The new tab is a separate document, so
// src/pages/newtab.css mirrors them; these tests keep the copies equal and the text colours readable.
const chrome = readFileSync('src/renderer/style.css', 'utf8');
const newtab = readFileSync('src/pages/newtab.css', 'utf8');
const onboarding = readFileSync('src/renderer/onboarding.css', 'utf8');

/** Custom properties declared directly in the first block that starts at `selector`. */
function block(css: string, selector: string): Map<string, string> {
  const at = css.indexOf(selector);
  assert.ok(at >= 0, `missing ${selector}`);
  const open = css.indexOf('{', at + selector.length - 1);
  let depth = 0, end = open;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) { end = i; break; }
  }
  const body = css.slice(open + 1, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const out = new Map<string, string>();
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1]!, m[2]!.trim().replace(/\s+/g, ' '));
  return out;
}

const SHARED = ['--nm-bg', '--nm-bg-hover', '--nm-shadow-light', '--nm-shadow-dark', '--nm-shadow', '--nm-shadow-sm', '--nm-shadow-float',
  '--nm-shadow-inset', '--nm-shadow-inset-lg', '--nm-radius', '--nm-radius-control', '--fg', '--fg2', '--fg3', '--fg-disabled', '--accent', '--accent-ink'];
const darkChrome = block(chrome, ':root {'), lightChrome = block(chrome, ':root[data-theme="light"] {');
const darkPage = block(newtab, ':root {'), lightPage = block(newtab.slice(newtab.indexOf('@media (prefers-color-scheme: light)')), ':root {');
const resolve = (dark: Map<string, string>, light: Map<string, string>, k: string, isLight: boolean) => (isLight ? light.get(k) : undefined) ?? dark.get(k);

for (const isLight of [false, true]) {
  test(`new tab mirrors the chrome's ${isLight ? 'light' : 'dark'} neumorphic and text tokens`, () => {
    for (const k of SHARED) assert.equal(resolve(darkPage, lightPage, k, isLight), resolve(darkChrome, lightChrome, k, isLight), k);
  });
}

const lin = (c: number) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (hex: string) => { const v = parseInt(hex.slice(1), 16); return 0.2126 * lin(v >> 16) + 0.7152 * lin((v >> 8) & 255) + 0.0722 * lin(v & 255); };
const contrast = (a: string, b: string) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

for (const isLight of [false, true]) {
  test(`${isLight ? 'light' : 'dark'} text colours pass WCAG AA on the neumorphic background`, () => {
    const get = (k: string) => resolve(darkChrome, lightChrome, k, isLight)!;
    const bg = get('--nm-bg');
    for (const [k, min] of [['--fg', 4.5], ['--fg2', 4.5], ['--fg3', 4.5], ['--accent-ink', 4.5], ['--danger-ink', 4.5], ['--warn-ink', 4.5], ['--ok-ink', 4.5], ['--fg-disabled', 3]] as const) {
      const r = contrast(get(k), bg);
      assert.ok(r >= min, `${k} ${get(k)} on ${bg} is ${r.toFixed(2)}:1, needs ${min}:1`);
    }
  });
}

test('box-shadow values come only from the --nm-* tokens', () => {
  for (const [name, css] of [['style.css', chrome], ['newtab.css', newtab], ['onboarding.css', onboarding]] as const) {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of rules.matchAll(/(?<![-\w])box-shadow\s*:\s*([^;}]+)/g)) {
      const v = m[1]!.trim().replace(/\s*!important$/, '');
      assert.match(v, /^var\(--nm-[\w-]+\)$/, `${name}: raw box-shadow "${v}"`);
    }
  }
});
