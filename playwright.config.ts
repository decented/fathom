import { defineConfig } from '@playwright/test';

// End-to-end runs (spec 16 §1 and §9, M2 plan Task 21): Chromium headless shell (full Chromium for native notification consent), against `vite preview` of a build made with
// VITE_FATHOM_TEST_SIGNER=1, the one flag value that swaps in the fake My Signet (plan decision 14). `vite dev` cannot serve test/fake-signer/*.
// The build writes build/ and .svelte-kit/output, so `npm run check:build` (a normal build) must run before this, not beside it.
const PORT = Number(process.env['PW_PORT'] ?? 4183);

export default defineConfig({
  testDir: './test/e2e',
  // Real crypto, real IndexedDB and a real service worker: generous per-test time, no retries (a flaky test is a bug to fix, not to hide).
  timeout: 120_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: process.env['CI'] ? 2 : 3,
  fullyParallel: true,
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1100, height: 900 },
    trace: 'retain-on-failure',
    // Recording tests: a fake camera and microphone, with the permission prompt answered (spec 14 §3 Capture).
    launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
    permissions: ['camera', 'microphone'],
  },
  // Two projects over the one build. `chromium` is every flow; `perf` is only the tests tagged `@perf` (the 5,000-fact open timing, test/e2e/perf.spec.ts), which makes its fixture in Node for a couple
  // of minutes and runs alone, so CI runs it as a job of its own (`npm run e2e:flows` and `npm run e2e:perf`) and the flows stay quick. `npm run e2e` runs both sequentially so fixture generation cannot delay flow timers.
  projects: [
    { name: 'chromium', grepInvert: /@perf/, use: { channel: 'chromium-headless-shell' } },
    { name: 'perf', grep: /@perf/, fullyParallel: false, use: { channel: 'chromium-headless-shell' } },
  ],
  webServer: {
    command: `VITE_FATHOM_TEST_SIGNER=1 npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/`,
    timeout: 240_000,
    // Always a fresh test-signer build; PW_REUSE_SERVER=1 reuses a preview already running on the port, for quick local iteration.
    reuseExistingServer: process.env['PW_REUSE_SERVER'] === '1',
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
