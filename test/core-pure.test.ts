import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { scanPurity } from '../scripts/core-pure.mjs';

// The side-effect gate for src/lib/core (builder call 6 of the M2 Task 20 review): vite.config.ts marks the whole layer side-effect free, so a top-level effect would be dropped silently.
const why = (text: string, path = 'src/lib/core/x.ts'): string[] => scanPurity(path, text).map((p) => `${p.line}: ${p.why}`);

describe('core-pure gate', () => {
  it('passes declarations, re-exports and pure initialisers', () => {
    const text = [
      "import { a } from './a';",
      "import { utf8 } from './bytes';",
      "import type { B } from './b';",
      "export { c } from './c';",
      "export * from './d';",
      'export interface I { x: number }',
      'export type T = I | null;',
      'export function f(x: number): number { return x + side(); }',
      'export class K { static n = 1; m(): void { side(); } }',
      'export const ONE = 1;',
      'const TABLE = Object.freeze({ a: [1, 2], b: new Map<string, number>(), c: new Set([1]), d: Symbol("d") });',
      'const ENC = new TextEncoder();',
      'const BYTES = new Uint8Array(32);',
      "const KEYS = Object.keys({ x: 1 });",
      'const FN = (x: number): number => x * 2;',
      'const PATTERN = /^[0-9a-f]{64}$/;',
      'const LABEL = `a${ONE}b` as const;',
      "const INFO = utf8('fathom-fact-v1');",
      'const ref = a.b.c;',
      'let later: number;',
      'declare const g: number;',
      'enum E { A = 1, B = A << 1 }',
      'export default 1;',
    ].join('\n');
    expect(why(text)).toEqual([]);
  });

  it('flags a top-level call, new, assignment, control flow, an IIFE and a bare import, with the line', () => {
    const text = [
      "import 'polyfill';",
      'register();',
      'const now = Date.now();',
      'const d = new Date();',
      'counter = 1;',
      'if (x) { y(); }',
      'for (const k of z) { w(k); }',
      'try { q(); } catch { r(); }',
      '(() => { s(); })();',
      'await t();',
      'export default setup();',
      'const o = { k: compute() };',
      'const arr = [1].map((n) => n);',
      'counter++;',
    ].join('\n');
    expect(why(text).map((x) => x.split(':')[0])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14']);
  });

  it('flags a class whose static block, static initialiser or heritage runs code', () => {
    expect(why('class A { static { init(); } }')).toHaveLength(1);
    expect(why('class A { static x = make(); }')).toHaveLength(1);
    expect(why('class A extends mixin(B) {}')).toHaveLength(1);
    expect(why('class A extends B { x = make(); static y = 1; }')).toEqual([]);
    expect(why('class A { [key()]() {} }')).toHaveLength(1);
  });

  it('allows a core helper only where it is bound to the helper\'s own declaration', () => {
    // bytes.ts defines utf8 itself; fields.ts defines req and opt itself; others import them from those files (by their own name or an alias).
    expect(why('export function utf8(s: string): Uint8Array { return new Uint8Array(0); }\nconst A = utf8("x");', 'src/lib/core/bytes.ts')).toEqual([]);
    expect(why('const req = (ok: (v: unknown) => boolean) => ({ ok });\nconst F = req(() => true);', 'src/lib/core/facts/fields.ts')).toEqual([]);
    expect(why("import { utf8 } from '../bytes';\nconst A = utf8('x');", 'src/lib/core/keys/k.ts')).toEqual([]);
    expect(why("import { utf8 as enc } from '../bytes.js';\nconst A = enc('x');", 'src/lib/core/keys/k.ts')).toEqual([]);
    expect(why("import { req, opt } from './fields';\nconst A = { a: req(() => true), b: opt(() => true) };", 'src/lib/core/facts/other.ts')).toEqual([]);
  });

  it('fails a same-named impure helper declared or imported anywhere else', () => {
    // Declared in another file under the same name.
    expect(why('function utf8(s: string) { sideEffect(); return s; }\nconst A = utf8("x");', 'src/lib/core/other.ts')).toHaveLength(1);
    expect(why('const req = () => { sideEffect(); };\nconst A = req();', 'src/lib/core/facts/other.ts')).toHaveLength(1);
    expect(why('const opt = () => {};\nconst A = opt();', 'src/lib/core/bytes.ts')).toHaveLength(1); // fields.ts's helper, not bytes.ts's
    expect(why('export function req() { return 1; }\nconst A = req();', 'src/lib/core/bytes.ts')).toHaveLength(1);
    // Imported from a module that is not the helper's declaration.
    expect(why("import { utf8 } from '../evil';\nconst A = utf8('x');", 'src/lib/core/keys/k.ts')).toHaveLength(1);
    expect(why("import { utf8 } from '../bytes';\nconst A = utf8('x');", 'src/lib/core/keys/k.ts')).toEqual([]);
    expect(why("import { req } from '../bytes';\nconst A = req(() => true);", 'src/lib/core/facts/other.ts')).toHaveLength(1); // bytes.ts has no req
    expect(why("import { utf8 } from '../bytes';\nconst A = utf8('x');", 'src/lib/core/keys/k.ts')).toEqual([]);
    // Not bound at all (no import), or bound to a namespace.
    expect(why("const A = utf8('x');", 'src/lib/core/keys/k.ts')).toHaveLength(1);
    expect(why("import * as b from '../bytes';\nconst A = b.utf8('x');", 'src/lib/core/keys/k.ts')).toHaveLength(1);
    // A const that is not a function in the helper's own file is not the helper.
    expect(why('export const utf8 = sideEffect();', 'src/lib/core/bytes.ts')).toHaveLength(1);
    expect(why('export const utf8 = sideEffect();\nconst A = utf8("x");', 'src/lib/core/bytes.ts').length).toBeGreaterThan(0);
  });

  it('a builtin name the file declares itself is not the builtin', () => {
    expect(why('const S = Symbol("x");')).toEqual([]);
    expect(why('function Symbol(x: string) { sideEffect(); }\nconst S = Symbol("x");')).toHaveLength(1);
    expect(why("import { Map } from './fake';\nconst M = new Map();")).toHaveLength(1);
  });

  it('passes src/lib/core as it stands', () => {
    const r = spawnSync(process.execPath, ['scripts/core-pure.mjs'], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  });
});
