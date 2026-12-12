import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeBuildMarker } from './build-marker.mjs';
import { writeSyncWorkerHosting } from './sync-worker-build.mjs';

// The static adapter writes one SPA fallback (`200.html`). Some hosts answer `/` with the directory index instead, so the build also carries
// the same page as `index.html` (M2 plan decision 13). adapter-static takes a single `fallback`, so this wraps it: after its `adapt` runs, the
// fallback is copied to `index.html`, and the build fails if either file is missing or the two differ.

/**
 * Copies `<dir>/<fallback>` to `<dir>/index.html` and checks they are identical.
 * @param {string} dir the adapter's output directory
 * @param {string} fallback the fallback file name
 */
export function mirrorFallbackAsIndex(dir, fallback) {
  const from = path.join(dir, fallback);
  const to = path.join(dir, 'index.html');
  if (!existsSync(from)) throw new Error(`spa-adapter: ${from} was not written`);
  copyFileSync(from, to);
  if (!existsSync(to) || !readFileSync(from).equals(readFileSync(to))) throw new Error(`spa-adapter: ${to} does not match ${from}`);
}

/**
 * @param {import('@sveltejs/kit').Adapter} inner the adapter to wrap (adapter-static, configured with a `fallback`)
 * @param {{ pages: string; fallback: string }} output where `inner` writes its pages and the fallback name
 * @param {{ notices?: (dir: string) => void }} [steps] work for the finished output, before the marker: the third-party notices (scripts/notices-collect.mjs)
 * @returns {import('@sveltejs/kit').Adapter}
 */
export function withIndexHtml(inner, output, steps = {}) {
  return {
    ...inner,
    name: `${inner.name}+index.html`,
    async adapt(builder) {
      await inner.adapt(builder);
      mirrorFallbackAsIndex(output.pages, output.fallback);
      writeSyncWorkerHosting(output.pages);
      steps.notices?.(output.pages);
      // Last, so a build that failed earlier leaves no marker for the desktop shell to trust.
      writeBuildMarker(output.pages);
    },
  };
}
