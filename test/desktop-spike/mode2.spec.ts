import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Page, expect, test } from '@playwright/test';
import { createAppOrigin } from '../e2e/fixtures/app-origin';
import { tempDir } from '../e2e/fixtures/exports';
import { deviceKeys } from '../e2e/fixtures/two-device';
import { createRelay } from '../e2e/fixtures/relay';
import { makeSyncFamilyFixture } from '../e2e/fixtures/sync-family';
import { selfSignedTls } from '../e2e/fixtures/tls';
import { exportToFile, nav, writeEntry } from '../e2e/helpers';
import { Desktop, recordOrigins, ROOT } from './shell';

// Mode 2 between two devices of one family, the second being the desktop shell (docs/m5-desktop-webview-spike.md). The shape is test/e2e/sync-live.spec.ts with the shell as the device that restores
// second: both devices stop at "Restore from a file", a file is made in Node with the shell's device key already bound, the browser restores it, lists the shell and exports, the shell restores that
// export, and then an entry written on either device must show on the other, through two fixture relays, with the shell's Worker started by the real startSyncWorker (exact CSP header and all).
const OUT = process.env['SPIKE_OUT'] ?? join(ROOT, 'src-tauri/target/probe-out/mode2');
const SLOW = { timeout: 90_000 };

async function browserRestore(page: Page, file: string): Promise<void> {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(file);
  await expect(page.getByText(/\.fathom \(/)).toBeVisible();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await page.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
}

test('mode 2: an entry written on the desktop shell reaches a browser device and back', async ({ browser }) => {
  const tls = selfSignedTls();
  const origin = await createAppOrigin({ tls, root: process.env['FATHOM_DEVICE_SETUP_WEB'] ?? 'build-device-setup-web' }); // the browser device is a web build; the shell runs the desktop build it was compiled with
  const relays = [await createRelay({ tls }), await createRelay({ tls })];
  const desktop = new Desktop(OUT);
  const origins = recordOrigins();
  const evidence: Record<string, unknown> = {};
  try {
    await desktop.start();
    evidence['shellOrigin'] = await desktop.run(`return { origin: location.origin, secure: isSecureContext }`);
    const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
    const a = await context.newPage();
    const problems: string[] = [];
    a.on('pageerror', (e) => problems.push(`A pageerror: ${e.message}`));

    // Both devices stop at "Restore from a file".
    await a.goto('/');
    await a.getByRole('link', { name: 'Set up Fathom' }).click();
    await a.getByRole('button', { name: 'Yes, I have' }).click();
    await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
    await desktop.run(`await desk.click('a', /Set up Fathom/); await desk.click('button', /Yes, I have/);
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /Restore from a file/.test(h.textContent)), 'the restore page', 90000); return true;`);
    const keys = await desktop.run<string[]>(`return await desk.deviceKeys();`);
    expect(keys).toHaveLength(1);

    const dir = tempDir('desktop-spike');
    mkdirSync(dir, { recursive: true });
    const { path: seed } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((r) => r.endpoint), listed: [{ device: (await deviceKeys(a))[0]!, label: 'Browser' }, { device: keys[0]!, label: 'Desktop' }], facts: 2 });
    await browserRestore(a, seed);
    const fromA = await exportToFile(a, dir);

    // The shell restores A's export (the native file dialog is answered with the file's path; the dialog itself is checked apart).
    // The app opens its own native file dialog here, which the probe build answers from this file (an input's click, which stageFile intercepts, is not what it presses).
    desktop.answer(fromA);
    await desktop.run(`await desk.click('button', /Choose your file/);
      await desk.until(() => /\\.fathom \\(/.test(desk.text()), 'the chosen file', 30000);
      await desk.click('button', /^\\s*Restore\\s*$/); await desk.click('button', /^\\s*Restore it\\s*$/);
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent)), 'Today', 120000);
      await desk.until(() => !/Finishing your restore|could not be finished/.test(desk.text()), 'the restore recovery', 60000); return true;`, 240_000);
    evidence['shellRestored'] = true;

    await nav(a, '/log');
    await desktop.run(`await desk.nav('/log'); await desk.until(() => /Seed entry 2/.test(desk.text()), 'the seeded entry on the shell', 90000); return true;`);
    evidence['seedReachedShell'] = true;

    // A writes; the shell shows it with no reload and no button.
    await writeEntry(a, { title: 'Live entry from A', text: 'Written in the browser.' });
    await desktop.run(`await desk.nav('/log'); await desk.until(() => /Live entry from A/.test(desk.text()), 'the browser entry on the shell', 90000); return true;`);
    evidence['browserToShell'] = true;

    // The shell writes; A shows it.
    await desktop.run(`await desk.nav('/log');
      (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
      desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), 'Entry from the desktop shell');
      desk.fill(document.querySelector('#entry-text'), 'Written in the desktop app.');
      await desk.click('button', /^\\s*Done\\s*$/);
      (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
      await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`);
    await nav(a, '/log');
    await expect(a.getByRole('link', { name: /Entry from the desktop shell/ })).toBeVisible(SLOW);
    evidence['shellToBrowser'] = true;

    // What the shell says about its sync.
    evidence['shellSyncPanel'] = await desktop.run<string>(`await desk.nav('/settings'); document.querySelector('a[href="/settings/sync"]').click();
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Sync$/.test(h.textContent.trim())), 'the sync panel'); await desk.sleep(1500); return document.querySelector('main').innerText;`);
    evidence['relayEventKinds'] = relays.map((r) => [...new Set(r.events().map((e) => e.kind))].sort());
    evidence['pageProblemsOnA'] = problems;
    evidence['originsSeen'] = [...new Set(origins.seen.map((r) => `${r.event} ${r.origin}`))];
    await context.close();
  } finally {
    writeFileSync(join(OUT, 'mode2-evidence.json'), JSON.stringify({ evidence, shellStderr: desktop.log.join('').split('\n').filter((l) => !/^\s*$/.test(l)).slice(-30) }, null, 2));
    origins.stop();
    await desktop.stop();
    for (const relay of relays) await relay.close().catch(() => {});
    await origin.close();
  }
});
