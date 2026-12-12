import { defineConfig } from 'vitest/config';

// Makes the files the desktop smoke restores (scripts/desktop-files-smoke.mjs runs this): not a test of anything itself.
export default defineConfig({
  test: { environment: 'node', include: ['test/desktop-files/*.spec.ts'], testTimeout: 120_000 },
});
