// Size budget (spec 16 §9, spec 14 §9, M2 plan Task 21): the initial JavaScript of a normal build is at most 250 KB gzipped, and the build holds no fake-signer code.
//   node scripts/size.mjs        run after `npm run build` (a normal build, not a VITE_FATHOM_TEST_SIGNER=1 one)
// "Initial JavaScript" is what the shell page loads before any route is shown: the files build/index.html names, which are the two entry modules
// (<script> `import()` calls), the root layout node and every chunk they import statically (the <link rel="modulepreload"> list SvelteKit writes). Route
// nodes and the chunks only they use are loaded on navigation and are not counted. Each file is gzipped on its own (level 9), as a server sends it, and the
// sizes are added. 1 KB = 1000 bytes, so the figure is not flattered by the larger unit.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { checkBundle } from './check-bundle.mjs';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const BUILD_DIR = 'build';
export const BUDGET_BYTES = 250_000;

/**
 * The scripts a page loads first, as paths below the build directory.
 * @param {string} html the text of build/index.html
 * @returns {string[]}
 */
export function initialScripts(html) {
  /** @type {Set<string>} */
  const found = new Set();
  for (const tag of html.matchAll(/<link\b[^>]*>/g)) {
    if (!/\brel="modulepreload"/.test(tag[0])) continue;
    const href = /\bhref="([^"]+\.js)"/.exec(tag[0])?.[1];
    if (href) found.add(href);
  }
  for (const m of html.matchAll(/\bimport\(\s*"([^"]+\.js)"\s*\)/g)) found.add(m[1] ?? '');
  return [...found].filter(Boolean).map((p) => p.replace(/^\//, ''));
}

/**
 * The static imports of a module (`import x from "./a.js"`, `export * from "./a.js"`, `import "./a.js"`), as paths below the build directory. A dynamic
 * `import("./a.js")` is a lazy chunk and is not followed.
 * @param {string} file path below the build directory
 * @param {string} code
 * @returns {string[]}
 */
export function staticImports(file, code) {
  const here = file.split('/').slice(0, -1);
  return [...code.matchAll(/(?:\bfrom|\bimport)\s*["'](\.{1,2}\/[^"']+\.js)["']/g)].map((m) => {
    const parts = [...here];
    for (const seg of (m[1] ?? '').split('/')) {
      if (seg === '..') parts.pop();
      else if (seg !== '.') parts.push(seg);
    }
    return parts.join('/');
  });
}

/**
 * @param {string} dir the build output directory
 * @returns {{ files: { file: string; bytes: number; gzip: number }[]; gzip: number }}
 */
export function measure(dir) {
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  // The preload list is SvelteKit's own closure; following the static imports as well means a chunk it missed cannot hide from the budget.
  const todo = initialScripts(html);
  /** @type {{ file: string; bytes: number; gzip: number }[]} */
  const files = [];
  const seen = new Set(todo);
  for (let file = todo.shift(); file !== undefined; file = todo.shift()) {
    const bytes = readFileSync(join(dir, file));
    files.push({ file, bytes: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length });
    for (const dep of staticImports(file, bytes.toString('utf8'))) if (!seen.has(dep)) (seen.add(dep), todo.push(dep));
  }
  return { files, gzip: files.reduce((n, f) => n + f.gzip, 0) };
}

/**
 * @param {string} dir
 * @param {number} [budget]
 * @returns {{ ok: boolean; message: string }}
 */
export function checkSize(dir, budget = BUDGET_BYTES) {
  if (!existsSync(join(dir, 'index.html'))) return { ok: false, message: `size: ${dir}/index.html does not exist (run npm run build first)` };
  const { files, gzip } = measure(dir);
  if (files.length === 0) return { ok: false, message: 'size: build/index.html names no scripts, so nothing was measured' };
  const kb = (gzip / 1000).toFixed(1);
  if (gzip > budget) return { ok: false, message: `size: initial JavaScript is ${kb} KB gzipped (${files.length} files), over the ${budget / 1000} KB budget` };
  const bundle = checkBundle(dir, false);
  if (!bundle.ok) return { ok: false, message: `size: ${bundle.message}` };
  return { ok: true, message: `size: initial JavaScript is ${kb} KB gzipped (${files.length} files), within the ${budget / 1000} KB budget; no test signer in the build` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = checkSize(join(REPO_ROOT, BUILD_DIR));
  console.log(r.message);
  if (!r.ok) process.exitCode = 1;
}
