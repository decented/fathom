import { defineConfig } from '@playwright/test';

// The Android app's mode 2 trial on a USB phone (test/android-device/mode2.spec.ts; steps in docs/android-trial.md). No web server: the browser device is
// served the test-signer web build from FATHOM_TRIAL_WEB over TLS by the spec itself.
export default defineConfig({
  testDir: '.',
  timeout: 900_000,
  expect: { timeout: 20_000 },
  retries: 0,
  workers: 1,
  reporter: 'list',
  use: { viewport: { width: 1100, height: 900 }, launchOptions: { args: ['--ignore-certificate-errors'] }, ignoreHTTPSErrors: true },
  projects: [{ name: 'chromium', use: { channel: 'chromium-headless-shell' } }],
});
