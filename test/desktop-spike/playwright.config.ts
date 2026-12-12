import { defineConfig } from '@playwright/test';

// The desktop spike's mode 2 check (docs/m5-desktop-webview-spike.md): a browser device against the desktop app, one test file, no web server (the build is made by hand with
// VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=desktop npm run build, then the shell is built with `cargo build --features probe`).
export default defineConfig({
  testDir: '.',
  timeout: 360_000,
  expect: { timeout: 20_000 },
  retries: 0,
  workers: 1,
  reporter: 'list',
  use: { viewport: { width: 1100, height: 900 }, launchOptions: { args: ['--ignore-certificate-errors'] }, ignoreHTTPSErrors: true },
  projects: [{ name: 'chromium', use: { channel: 'chromium-headless-shell' } }],
});
