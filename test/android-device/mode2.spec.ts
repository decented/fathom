import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { type Page, expect, test } from '@playwright/test';
import { createAppOrigin } from '../e2e/fixtures/app-origin';
import { createBlossomServer } from '../e2e/fixtures/blossom-server';
import { tempDir } from '../e2e/fixtures/exports';
import { deviceKeys } from '../e2e/fixtures/two-device';
import { createRelay } from '../e2e/fixtures/relay';
import { makeSyncFamilyFixture } from '../e2e/fixtures/sync-family';
import { exportToFile, nav, png, writeEntry } from '../e2e/helpers';
import { Phone, adb } from './phone';

// Mode 2 between the Android app on a USB phone and a browser device (M5 task 4): the shape of test/desktop-spike/mode2.spec.ts. Both devices stop at
// "Restore from a file"; a file made in Node binds the phone's device key; the browser restores it, lists the phone and exports; the export is pushed to
// the phone's Download folder and restored there through Android's document picker. Then an entry and a photo go each way through two TLS relays and a
// Blossom server on the laptop, reached by the phone over `adb reverse`. The phone runs the debug app built with the test signer and with
// -PfathomDebugCa=<FATHOM_TRIAL_TLS>/cert.pem, so its WebView trusts the fixtures' certificate. Evidence (screenshots, JSON) goes to FATHOM_TRIAL_OUT.
const OUT = process.env['FATHOM_TRIAL_OUT'] ?? 'test-results/android-device';
const TLS = process.env['FATHOM_TRIAL_TLS'] ?? '';
const WEB = process.env['FATHOM_TRIAL_WEB'] ?? 'build';
const SLOW = { timeout: 120_000 };

function recordOrigins(): { seen: string[]; stop(): void } {
  const seen: string[] = [];
  const original = EventEmitter.prototype.emit;
  EventEmitter.prototype.emit = function (this: EventEmitter, event: string | symbol, ...args: unknown[]): boolean {
    const request = args[0] as { headers?: Record<string, string | undefined>; method?: string; url?: string } | undefined;
    if ((event === 'request' || event === 'upgrade') && request?.headers && typeof request.method === 'string') {
      seen.push(`${String(event)} ${request.method} ${request.headers['host'] ?? ''} Origin: ${request.headers['origin'] ?? '(none)'}`);
    }
    return original.call(this, event, ...args);
  };
  return { seen, stop: () => { EventEmitter.prototype.emit = original; } };
}

async function photoEntry(page: Page, title: string, picture: Buffer): Promise<void> {
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill(title);
  await page.locator('#entry-text').fill('A picture for the other device.');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: picture });
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
}

test('mode 2 on the Android app: entries and photos both ways with a browser device', async ({ browser }) => {
  if (!TLS) throw new Error('Set FATHOM_TRIAL_TLS to the folder holding key.pem and cert.pem the debug app trusts');
  mkdirSync(OUT, { recursive: true });
  const tls = { key: readFileSync(join(TLS, 'key.pem')), cert: readFileSync(join(TLS, 'cert.pem')) };
  const origin = await createAppOrigin({ tls, root: WEB });
  const relays = [await createRelay({ tls }), await createRelay({ tls })];
  const blossom = await createBlossomServer({ tls });
  const ports = [...relays.map((r) => new URL(r.endpoint).port), new URL(blossom.origin).port];
  for (const port of ports) adb('reverse', `tcp:${port}`, `tcp:${port}`);
  const phone = new Phone(OUT);
  const origins = recordOrigins();
  const evidence: Record<string, unknown> = { relays: relays.map((r) => r.endpoint), media: blossom.origin };
  const shots: string[] = [];
  let pushed = '';
  try {
    await phone.start(true);
    evidence['phonePage'] = await phone.run(`return { origin: location.origin, secure: isSecureContext, agent: navigator.userAgent }`);
    const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
    const a = await context.newPage();

    await a.goto('/');
    await a.getByRole('link', { name: 'Set up Fathom' }).click();
    await a.getByRole('button', { name: 'Yes, I have' }).click();
    await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
    await phone.run(`await desk.click('a', /Set up Fathom/); await desk.click('button', /Yes, I have/);
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /Restore from a file/.test(h.textContent)), 'the restore page', 90000); return true;`);
    const keys = await phone.run<string[]>(`return await desk.deviceKeys();`);
    expect(keys).toHaveLength(1);

    const dir = tempDir('android-device');
    mkdirSync(dir, { recursive: true });
    const { path: seed } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((r) => r.endpoint), media: [blossom.origin], listed: [{ device: (await deviceKeys(a))[0]!, label: 'Laptop' }, { device: keys[0]!, label: 'Phone' }], facts: 2 });
    const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
    await chooser.setFiles(seed);
    await a.getByRole('button', { name: 'Restore', exact: true }).click();
    await a.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
    await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
    const fromA = await exportToFile(a, dir);

    // The phone restores A's export through Android's document picker.
    // A real tap: the WebView opens a file chooser only on a user gesture, which a script click is not.
    pushed = `/sdcard/Download/${basename(fromA)}`;
    adb('push', fromA, pushed);
    await phone.tap(/^Choose your file$/, 'the choose button');
    shots.push(phone.screenshot('01-phone-document-picker'));
    await phone.pick(basename(fromA));
    await phone.run(`await desk.until(() => /\\.fathom \\(/.test(desk.text()), 'the chosen file', 30000); return true;`);
    shots.push(phone.screenshot('02-phone-restore-chosen'));
    await phone.run(`await desk.click('button', /^\\s*Restore\\s*$/); await desk.click('button', /^\\s*Restore it\\s*$/);
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent)), 'Today', 180000);
      await desk.until(() => !/Finishing your restore|could not be finished/.test(desk.text()), 'the restore recovery', 90000); return true;`, 300_000);

    await phone.run(`await desk.nav('/log'); await desk.until(() => /Seed entry 2/.test(desk.text()), 'the seeded entry', 90000); return true;`);
    shots.push(phone.screenshot('03-phone-log-after-restore'));

    // Laptop to phone.
    await writeEntry(a, { title: 'Entry from the laptop', text: 'Written in the laptop browser.' });
    await phone.run(`await desk.nav('/log'); await desk.until(() => /Entry from the laptop/.test(desk.text()), 'the laptop entry', 120000); return true;`, 150_000);
    evidence['laptopToPhone'] = true;
    shots.push(phone.screenshot('04-phone-shows-laptop-entry'));

    // Phone to laptop.
    await phone.run(`await desk.nav('/log');
      (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
      desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), 'Entry from the Pixel');
      desk.fill(document.querySelector('#entry-text'), 'Written in the Android app.');
      await desk.click('button', /^\\s*Done\\s*$/);
      (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
      await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`);
    await nav(a, '/log');
    await expect(a.getByRole('link', { name: /Entry from the Pixel/ })).toBeVisible(SLOW);
    evidence['phoneToLaptop'] = true;
    await a.screenshot({ path: join(OUT, '05-laptop-shows-phone-entry.png') });
    shots.push(join(OUT, '05-laptop-shows-phone-entry.png'));

    // A photo from the laptop: uploaded to the media server, fetched and shown by the phone.
    await photoEntry(a, 'Photo from the laptop', png(64, 48));
    await expect.poll(() => blossom.blobs().length, SLOW).toBe(1);
    await phone.run(`await desk.nav('/log'); (await desk.until(() => desk.find('a', /Photo from the laptop/), 'the photo entry', 120000)).click();
      const img = await desk.until(() => document.querySelector('img[alt="Attached photo"]'), 'the photo', 120000);
      await desk.until(() => img.naturalWidth > 0, 'the photo decoded', 30000); return true;`, 200_000);
    evidence['photoLaptopToPhone'] = blossom.requests.filter((r) => r.startsWith('GET'));
    shots.push(phone.screenshot('06-phone-shows-laptop-photo'));

    // A photo from the phone: staged into the file input (the camera is not under test here), uploaded, fetched and shown by the laptop.
    await phone.run(`desk.stageFile('pixel.png', '${png(48, 64).toString('base64')}', 'image/png');
      await desk.nav('/log'); (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
      desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), 'Photo from the Pixel');
      desk.fill(document.querySelector('#entry-text'), 'A picture written on the phone.');
      await desk.click('button', /Add a photo/);
      await desk.until(() => document.querySelectorAll('ul.attached li').length === 1, 'the attached photo');
      await desk.click('button', /^\\s*Done\\s*$/);
      (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
      await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`);
    shots.push(phone.screenshot('07-phone-photo-saved'));
    await expect.poll(() => blossom.blobs().length, SLOW).toBe(2);
    await nav(a, '/log');
    await a.getByRole('link', { name: /Photo from the Pixel/ }).click(SLOW);
    const photo = a.getByAltText('Attached photo');
    await expect(photo).toBeVisible(SLOW);
    await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth), SLOW).toBe(48);
    evidence['photoPhoneToLaptop'] = blossom.requests;
    await a.screenshot({ path: join(OUT, '08-laptop-shows-phone-photo.png') });
    shots.push(join(OUT, '08-laptop-shows-phone-photo.png'));

    evidence['phoneSyncPanel'] = await phone.run<string>(`await desk.nav('/settings'); document.querySelector('a[href="/settings/sync"]').click();
      await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Sync$/.test(h.textContent.trim())), 'the sync panel'); await desk.sleep(1500); return document.querySelector('main').innerText;`);
    shots.push(phone.screenshot('09-phone-sync-panel'));
    evidence['blobs'] = blossom.blobs().map((b) => ({ size: b.size, owner: b.owner.slice(0, 8) }));
    evidence['relayEventKinds'] = relays.map((r) => [...new Set(r.events().map((e) => e.kind))].sort());
    await context.close();
  } finally {
    evidence['originsSeen'] = [...new Set(origins.seen)];
    evidence['screenshots'] = shots;
    evidence['phoneConsole'] = phone.console.slice(-40);
    writeFileSync(join(OUT, 'mode2-evidence.json'), JSON.stringify(evidence, null, 2));
    origins.stop();
    if (pushed) { try { adb('shell', 'rm', '-f', pushed); } catch { /* gone */ } }
    await phone.stop();
    for (const port of ports) { try { adb('reverse', '--remove', `tcp:${port}`); } catch { /* gone */ } }
    for (const relay of relays) await relay.close().catch(() => {});
    await blossom.close();
    await origin.close();
  }
});
