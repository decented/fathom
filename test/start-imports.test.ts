import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';

// The code that every start of the app loads (spec 16 §9). A module in it that takes one function from the index of the views brings all of them with it, those only a later page shows too,
// and the bundler can't leave them out. So a start module imports the view it needs by its own file.

const ROOT = 'src/routes/+layout.svelte', INDEX = 'src/lib/views/index.ts';
const IMPORT = /^[ \t]*(?:import|export)\s+(?!type\b)(?:([^;'"]*?)\s*from\s*)?['"]([^'"]+)['"]/gm;
const typesOnly = (names: string | undefined): boolean => names !== undefined && /^\{\s*(?:type\s[^,}]+,?\s*)+\}$/.test(names.trim());

function fileOf(from: string, spec: string): string | null {
  const path = spec.startsWith('$lib') ? join('src/lib', spec.slice(4)) : spec.startsWith('.') ? normalize(join(dirname(from), spec)) : null;
  if (path === null) return null;
  return ['', '.ts', '.js', '.svelte.ts', '/index.ts'].map((end) => path + end).find((file) => existsSync(file) && statSync(file).isFile()) ?? null;
}

/** Each file reached from `root` by imports that aren't `import()`, with the one that brought it. The core is left out: the bundler drops what nobody uses there (vite.config.ts). */
function reached(root: string): Map<string, string> {
  const from = new Map([[root, '']]), todo = [root];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    for (const [, names, spec] of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const next = typesOnly(names) ? null : fileOf(file, spec!);
      if (next !== null && !from.has(next) && !next.startsWith('src/lib/core/') && !next.includes('/paraglide')) { from.set(next, file); todo.push(next); }
    }
  }
  return from;
}

describe('what every start of the app loads', () => {
  it('follows the imports far enough to say anything', () => {
    const files = reached(ROOT);
    for (const file of ['src/lib/app/runtime.ts', 'src/lib/app/sync-status.ts', 'src/lib/views/sync-queue.ts', 'src/lib/ui/shell/AppFrame.svelte']) expect([...files.keys()]).toContain(file);
  });
  it('doesn\'t bring the index of the views', () => {
    expect(reached(ROOT).get(INDEX)).toBeUndefined();
  });
});
