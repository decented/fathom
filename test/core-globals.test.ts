import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PURE_DIRS, scanCore } from '../scripts/core-globals.mjs';

describe('core-globals gate (M5)', () => {
  it('flags browser globals with their line, and passes a local named like one', () => {
    expect(scanCore('a.ts', 'const requestWindow = 300;\nconst window_ = 1;\n')).toEqual([]);
    const text = ['const a = 1;', 'window.addEventListener("x", f);', 'document.title = "x";', 'localStorage.getItem("k");', 'navigator.onLine;'].join('\n');
    expect(scanCore('b.ts', text).map((p) => [p.line, p.rule])).toEqual([
      [2, 'window'],
      [3, 'document'],
      [4, 'storage'],
      [5, 'navigator'],
    ]);
  });

  it('flags Node and runtime globals and window?., and passes members or longer names', () => {
    const text = [
      'process.env.X;',
      'const b = Buffer.from(x);',
      'globalThis.crypto;',
      'self.postMessage(1);',
      'await fetch("/x");',
      'const c = structuredClone(o);',
      'window?.location;',
    ].join('\n');
    expect(scanCore('c.ts', text).map((p) => [p.line, p.rule])).toEqual([
      [1, 'process'],
      [2, 'Buffer'],
      [3, 'globalThis'],
      [4, 'self'],
      [5, 'fetch'],
      [6, 'structuredClone'],
      [7, 'window'],
    ]);
    expect(scanCore('d.ts', 'ports.fetch(u);\nprefetch(u);\nmyself.x;\nconst processed = 1;\nconst $self = 2;\nisBuffer(x);\n')).toEqual([]);
  });

  it('flags timers and schedulers (they come in through a port), and passes members, longer names and the app\'s own `timers.schedule`', () => {
    const text = ['setTimeout(f, 1);', 'const t = setInterval(f, 1);', 'clearTimeout(t);', 'clearInterval(t);', 'queueMicrotask(f);', 'requestAnimationFrame(f);', 'await new Promise((r) => setTimeout(r, 5));'].join('\n');
    expect(scanCore('t.ts', text).map((p) => [p.line, p.rule])).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => [n, 'timer']));
    expect(scanCore('u.ts', 'timers.schedule(5, f);\nports.setTimeout(f);\nmysetTimeout(f);\nconst delayed = 1;\nwithTimeout(f);\n')).toEqual([]);
  });

  it('passes the core as it stands', () => {
    const r = spawnSync(process.execPath, ['scripts/core-globals.mjs'], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  });

  it('covers core, views and app (M2 plan decision 1, spec 14 §2), skipping layers that do not exist yet', () => {
    expect(PURE_DIRS).toEqual(['src/lib/core', 'src/lib/views', 'src/lib/app']);
    const script = resolve('scripts/core-globals.mjs');
    const root = mkdtempSync(join(tmpdir(), 'fathom-globals-'));
    try {
      for (const layer of ['views', 'app']) {
        const dir = join(root, 'src/lib', layer);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'ok.ts'), 'export const a = 1;\n');
        writeFileSync(join(dir, 'ok.test.ts'), 'window.x = 1;\n'); // tests are exempt
      }
      const clean = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
      expect(clean.status, clean.stderr).toBe(0);
      for (const layer of ['views', 'app']) {
        const file = join(root, 'src/lib', layer, 'bad.ts');
        writeFileSync(file, 'export const t = () => document.title;\n');
        const bad = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
        expect(bad.status, layer).toBe(1);
        expect(bad.stderr).toContain(`src/lib/${layer}/bad.ts:1 [document]`);
        rmSync(file);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when it finds no pure-layer file at all, so a run from the wrong folder cannot pass by checking nothing (review R10)', () => {
    const root = mkdtempSync(join(tmpdir(), 'fathom-globals-empty-'));
    try {
      const run = spawnSync(process.execPath, [resolve('scripts/core-globals.mjs')], { cwd: root, encoding: 'utf8' });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('no pure-layer file');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
