// Purity gate (M1b final review M5; M2 plan decision 1, spec 14 §2): pure code under src/lib/core, src/lib/views and src/lib/app
// must not reach for browser or Node globals. The tsconfig keeps the DOM lib for TextEncoder, TextDecoder, atob and btoa, so the
// compiler cannot catch these; this can. Browser code lives only in src/lib/platform/browser, src/lib/ui and src/routes.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `(?<![\w$.])` lets a member or a longer name through (`x.fetch(`, `prefetch(`, `myself.`); the globals themselves never pass.
const RULES = [
  { rule: 'window', re: /\bwindow\s*\??\./ },
  { rule: 'document', re: /\bdocument\s*\./ },
  { rule: 'storage', re: /\b(?:localStorage|sessionStorage)\b/ },
  { rule: 'navigator', re: /\bnavigator\s*\./ },
  { rule: 'process', re: /(?<![\w$.])process\s*\./ },
  { rule: 'Buffer', re: /(?<![\w$.])Buffer\b/ },
  { rule: 'globalThis', re: /(?<![\w$.])globalThis\b/ },
  { rule: 'self', re: /(?<![\w$.])self\s*\./ },
  { rule: 'fetch', re: /(?<![\w$.])fetch\s*\(/ },
  { rule: 'structuredClone', re: /(?<![\w$.])structuredClone\b/ },
  // Timers and schedulers come in through a port (the app's `Timers`), never from the runtime.
  { rule: 'timer', re: /(?<![\w$.])(?:setTimeout|setInterval|clearTimeout|clearInterval|queueMicrotask|requestAnimationFrame)\b/ },
];

/** @returns {import('./core-globals.d.mts').GlobalsProblem[]} */
export function scanCore(path, text) {
  const problems = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const { rule, re } of RULES) if (re.test(lines[i])) problems.push({ path, line: i + 1, rule, excerpt: lines[i].slice(0, 120) });
  }
  return problems;
}

/** The pure layers (spec 14 §2). A layer that does not exist yet is skipped. */
export const PURE_DIRS = ['src/lib/core', 'src/lib/views', 'src/lib/app'];

function coreFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return coreFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });
}

function main() {
  const files = PURE_DIRS.flatMap((d) => coreFiles(d));
  if (files.length === 0) {
    console.error(`core-globals: found no pure-layer file under ${PURE_DIRS.join(', ')}; run it from the repository root`);
    process.exit(1);
  }
  const problems = files.flatMap((f) => scanCore(f, readFileSync(f, 'utf8')));
  for (const p of problems) console.error(`${p.path}:${p.line} [${p.rule}] ${p.excerpt}`);
  if (problems.length > 0) {
    console.error(`core-globals: ${problems.length} browser or Node global(s) in a pure layer (core, views, app). Pass them in through a port instead.`);
    process.exit(1);
  }
  console.log(`core-globals: ${files.length} pure-layer files clean (${PURE_DIRS.join(', ')})`);
}

const entry = process.argv[1];
if (entry && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)) main();
