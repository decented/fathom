import { defineConfig } from '@playwright/test';

// The opt-in public-relays run (M4 task 12b, docs/m4-public-relays.md): test/manual/public-relays.spec.ts against real public relays and Blossom servers. Never part of `npm run e2e`
// (that config's testDir is test/e2e). Run it with `npm run e2e:public-relays`; the spec skips itself unless FATHOM_PUBLIC_RELAYS=1.
const PORT = Number(process.env['PW_PORT'] ?? 4183);

export default defineConfig({
  testDir: './test/manual',
  // Public relays are slow and unpredictable: very generous time, one worker, no retries (a retry would publish a second family's test data).
  timeout: 1_200_000,
  expect: { timeout: 120_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1100, height: 900 },
    trace: 'retain-on-failure',
    launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
    permissions: ['camera', 'microphone'],
  },
  projects: [{ name: 'public-relays', use: { channel: 'chromium-headless-shell' } }],
  webServer: {
    command: `VITE_FATHOM_TEST_SIGNER=1 npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    timeout: 240_000,
    reuseExistingServer: process.env['PW_REUSE_SERVER'] === '1',
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
