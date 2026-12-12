import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';
import { fathomMessageRegistry } from './scripts/message-registry.mjs';

export default defineConfig({
  resolve: { alias: { $lib: fileURLToPath(new URL('./src/lib', import.meta.url)) } },
  // Compiles the `.svelte.ts` modules (runes) that the tests import, such as the log editor's state.
  plugins: [fathomMessageRegistry(), svelte()],
  test: {
    environment: 'node',
    // Real-crypto fixtures are slow and shared machines/CI vary in load; the 5 s default timed out healthy tests.
    testTimeout: 30_000,
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Browser e2e specs belong to Playwright (M2 Task 21), not to vitest.
    exclude: ['test/e2e/**', 'test/manual/**', 'node_modules/**'],
  },
});
