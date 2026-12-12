import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { MARKERS } from '../scripts/check-bundle.mjs';
import { checkSize, initialScripts, measure, staticImports } from '../scripts/size.mjs';

// The size budget (spec 16 §9, plan Task 21): the initial JavaScript is what build/index.html names, plus whatever those files import statically.
const dirs: string[] = [];
function build(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'fathom-size-'));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const HTML = `<html><head>
<link href="/_app/immutable/entry/start.js" rel="modulepreload">
<link rel="modulepreload" href="/_app/immutable/chunks/a.js">
<link href="/_app/immutable/assets/x.css" rel="stylesheet">
</head><body><script>Promise.all([import("/_app/immutable/entry/start.js"), import("/_app/immutable/entry/app.js")])</script></body></html>`;

/** Bytes that do not compress, so a budget in the tests means what it says. */
const noise = (n: number): Buffer => randomBytes(n);

describe('initialScripts', () => {
  it('takes the preload links (either attribute order) and the entry imports, once each, and no stylesheet', () => {
    expect(initialScripts(HTML).sort()).toEqual(['_app/immutable/chunks/a.js', '_app/immutable/entry/app.js', '_app/immutable/entry/start.js']);
  });
});

describe('staticImports', () => {
  it('follows static imports and re-exports, not dynamic import()', () => {
    const code = 'import{a as b}from"./x.js";import"../y.js";export*from"./z.js";const l=()=>import("./lazy.js");';
    expect(staticImports('_app/immutable/chunks/m.js', code).sort()).toEqual(['_app/immutable/chunks/x.js', '_app/immutable/chunks/z.js', '_app/immutable/y.js']);
  });
});

describe('measure and checkSize', () => {
  const files = {
    'index.html': HTML,
    '_app/immutable/entry/start.js': 'import{x}from"../chunks/b.js";export{x};',
    '_app/immutable/entry/app.js': 'export const app=1;',
    '_app/immutable/chunks/a.js': 'export const a=1;',
    '_app/immutable/chunks/b.js': 'export const x=2;',
    '_app/immutable/chunks/lazy.js': 'import("./never.js")',
  };

  it('counts the entry files, the preloads and a static import the preload list missed, and not lazy chunks', () => {
    const r = measure(build({ ...files }));
    expect(r.files.map((f) => f.file).sort()).toEqual(['_app/immutable/chunks/a.js', '_app/immutable/chunks/b.js', '_app/immutable/entry/app.js', '_app/immutable/entry/start.js']);
    expect(r.gzip).toBe(r.files.reduce((n, f) => n + f.gzip, 0));
    expect(r.files.find((f) => f.file.endsWith('a.js'))?.gzip).toBe(gzipSync(Buffer.from(files['_app/immutable/chunks/a.js']), { level: 9 }).length);
  });

  it('passes inside the budget and fails over it, naming the figure', () => {
    const dir = build({ ...files, '_app/immutable/chunks/a.js': noise(5_000) });
    expect(checkSize(dir, 250_000).ok).toBe(true);
    const over = checkSize(dir, 1_000);
    expect(over.ok).toBe(false);
    expect(over.message).toContain('over the 1 KB budget');
  });

  it('fails a build that holds the fake signer, even inside the budget', () => {
    const r = checkSize(build({ ...files, '_app/immutable/chunks/b.js': `export const x="${MARKERS[0]}";` }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('FAKE SIGNER');
  });

  it('fails when there is no build or no scripts to measure', () => {
    expect(checkSize(join(tmpdir(), 'fathom-no-such-build')).ok).toBe(false);
    expect(checkSize(build({ 'index.html': '<html></html>' })).ok).toBe(false);
  });
});
