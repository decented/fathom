import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { createAppOrigin } from '../e2e/fixtures/app-origin';
import { tempDir } from '../e2e/fixtures/exports';
import { pairingUriFromQr } from '../e2e/fixtures/pairing-uri';
import { createRelay } from '../e2e/fixtures/relay';
import { makeSyncFamilyFixture } from '../e2e/fixtures/sync-family';
import { expectNoDeviceKeyOnSignerRelay } from '../e2e/fixtures/signer-wire';
import { cameraShowing, deviceKeys, emulateSigner, relaySigner } from '../e2e/fixtures/two-device';
import { nav, writeEntry } from '../e2e/helpers';
import { Phone, adb } from './phone';

// Add-a-device by camera with the Android app on a USB phone (M5 task 4b, spec 02 §3): (a) a laptop browser as the source and the phone as the target,
// (b) the phone, just added, as the source and a second laptop browser as the target, with no page restart on the way to its offer to list the new device, (c) entries both
// ways after each. The family's relays are TLS fixtures on the laptop, reached by the phone over `adb reverse` (as test/android-device/mode2.spec.ts).
//
// Two test-only stand-ins, both outside the app:
//  - the phone's camera: a start-up script (added over the debug WebView's DevTools) answers getUserMedia with a canvas stream of the source's code;
//  - the person's My Signet for the phone's sign-in: the page's signer sockets are pointed at a fixture relay on the laptop, where this spec answers
//    NIP-46 as the test person (emulateSigner does the same for a laptop browser through Playwright). The page's own policy allows only the real signer
//    relays, so this run bypasses the page policy over DevTools; the sync Worker's policy check is unchanged.
// Test identities only. Evidence (screenshots, JSON) goes to FATHOM_TRIAL_OUT.
const OUT = process.env['FATHOM_TRIAL_OUT'] ?? 'test-results/android-device-setup';
const TLS = process.env['FATHOM_TRIAL_TLS'] ?? '';
const WEB = process.env['FATHOM_TRIAL_WEB'] ?? 'build';
const SLOW = { timeout: 180_000 };
const signerRelays = JSON.parse(readFileSync('src/lib/app/signer-relays.json', 'utf8')) as string[];

/** The phone's start-up script: signer sockets to the fixture relay, and a camera that shows `window.__fathomTrialCode` (a PNG, base64) once it is set. */
function phoneShim(signerEndpoint: string): string {
  return `(() => {
    const signer = ${JSON.stringify(signerRelays.map((url) => url.replace(/\/$/, '')))}, target = ${JSON.stringify(signerEndpoint)};
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, { construct(T, args) { const url = String(args[0]).replace(/\\/$/, ''); return signer.includes(url) ? new T(target, ...args.slice(1)) : new T(...args); } });
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async () => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 640;
      const drawing = canvas.getContext('2d'); drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 640, 640);
      let shown = false;
      const draw = async () => {
        if (!shown && window.__fathomTrialCode) {
          const bytes = Uint8Array.from(atob(window.__fathomTrialCode), (c) => c.charCodeAt(0));
          const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          canvas.width = image.width * 2; canvas.height = image.height * 2;
          drawing.imageSmoothingEnabled = false; drawing.fillStyle = 'white'; drawing.fillRect(0, 0, canvas.width, canvas.height);
          drawing.drawImage(image, 0, 0, canvas.width, canvas.height); shown = true;
        }
        drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 1, 1);
      };
      const stream = canvas.captureStream(30); setInterval(() => { void draw(); }, 50); return stream;
    } });
  })();`;
}

async function sourceShowsCode(a: Page): Promise<Buffer> {
  await a.goto('/settings/device-setup');
  await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  return a.locator('svg.qr').screenshot({ timeout: 60_000 });
}

/** The laptop source's side of the ceremony after the target shows its words: confirm, prepare, send; then list the device. */
async function laptopSourceFinishes(a: Page, words: string): Promise<void> {
  await expect(a.locator('#source-words')).toHaveText(words, { timeout: 90_000 });
  await a.getByRole('button', { name: 'The words match — link this device', exact: true }).click();
  // It prepares and sends by itself from here (02 §3).
  await expect(a.locator('#device-setup-source-delivery')).toHaveText('Sending finished. Check the other device to finish setup.', { timeout: 180_000 });
}

test('add a device by camera with the Android app as target and as source; entries both ways', async ({ browser }) => {
  if (!TLS) throw new Error('Set FATHOM_TRIAL_TLS to the folder holding key.pem and cert.pem the debug app trusts');
  mkdirSync(OUT, { recursive: true });
  const tls = { key: readFileSync(join(TLS, 'key.pem')), cert: readFileSync(join(TLS, 'cert.pem')) };
  const origin = await createAppOrigin({ tls, root: WEB });
  const relays = [await createRelay({ tls }), await createRelay({ tls })];
  const signerRelay = await createRelay({ tls, recordFrames: true });
  const ports = [...relays, signerRelay].map((r) => new URL(r.endpoint).port);
  for (const port of ports) adb('reverse', `tcp:${port}`, `tcp:${port}`);
  const phone = new Phone(OUT);
  const problems: string[] = [];
  const signer = relaySigner(signerRelay, problems);
  const signerClients: string[] = [];
  const evidence: Record<string, unknown> = { relays: relays.map((r) => r.endpoint) };
  const shots: string[] = [];
  const started = Date.now(), timeline: [string, number][] = [];
  const mark = (step: string): void => { timeline.push([step, Math.round((Date.now() - started) / 1000)]); };
  evidence['timelineSeconds'] = timeline;
  const contexts: BrowserContext[] = [];
  const context = (page: Page): BrowserContext => page.context();
  const laptop = async (name: string): Promise<{ context: BrowserContext; page: Page }> => {
    const context = await browser.newContext({ baseURL: origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
    contexts.push(context);
    const page = await context.newPage();
    page.on('pageerror', (error) => problems.push(`${name} pageerror: ${error.message}`));
    return { context, page };
  };
  try {
    // The phone starts with no data; the stand-ins are in place before its page loads again.
    const freshPhone = async (): Promise<void> => {
      await phone.start(true);
      await phone.cdp('Page.enable');
      await phone.cdp('Page.setBypassCSP', { enabled: true });
      await phone.cdp('Page.addScriptToEvaluateOnNewDocument', { source: phoneShim(signerRelay.endpoint) });
      await phone.cdp('Page.reload', { ignoreCache: true });
      await phone.run(`await desk.until(() => document.readyState === 'complete' && desk.find('a', /Set up Fathom/), 'the welcome page', 60000); return true;`);
    };
    await freshPhone();

    // (a) The laptop browser A, a signed-in adult in mode 2, is the source.
    const { page: a } = await laptop('A');
    await a.goto('/');
    await a.getByRole('link', { name: 'Set up Fathom' }).click();
    await a.getByRole('button', { name: 'Yes, I have' }).click();
    await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
    const dir = tempDir('android-device-setup');
    mkdirSync(dir, { recursive: true });
    const { path: seed, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((r) => r.endpoint), facts: 1 });
    const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
    await chooser.setFiles(seed);
    await a.getByRole('button', { name: 'Restore', exact: true }).click();
    await a.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
    await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
    await expect(a.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
    await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[0] === 'v' && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
    const aDevice = (await deviceKeys(a))[0]!;
    mark('a: laptop code shown');
    const code = await sourceShowsCode(a);
    await a.screenshot({ path: join(OUT, '01-laptop-source-code.png') }); shots.push('01-laptop-source-code.png');

    // The phone scans A's code and signs in as the same person.
    await phone.run(`window.__fathomTrialCode = ${JSON.stringify(code.toString('base64'))};
      await desk.click('a', /Set up Fathom/); await desk.click('a', /^\\s*Set up this device\\s*$/);
      await desk.click('button', /Scan the other device’s code/); return true;`);
    const uri = await phone.run<string>(`const link = await desk.until(() => document.querySelector('a[href*="nostrconnect"]'), 'the sign-in link', 90000);
      return new URL(link.href).searchParams.get('nostrconnect') ?? link.href;`, 120_000);
    signerClients.push(await signer.authorize(uri.startsWith('nostrconnect:') ? uri : new URL(uri).searchParams.get('nostrconnect')!));
    const phoneWords = await phone.run<string>(`const words = await desk.until(() => document.querySelector('p.words[aria-label="Device check words"]'), 'the check words', 120000);
      return words.textContent.trim();`, 150_000);
    expect(phoneWords.split(' ')).toHaveLength(4);
    shots.push('02-phone-target-words.png'); phone.screenshot('02-phone-target-words');
    const phoneDevice = (await phone.run<string[]>(`return await desk.deviceKeys();`))[0]!;
    await expect.poll(() => relays.every((relay) => relay.events().some((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === aDevice))), { timeout: 60_000 }).toBe(true);
    mark('a: phone words shown');
    await laptopSourceFinishes(a, phoneWords);
    await a.screenshot({ path: join(OUT, '03-laptop-source-sent.png') }); shots.push('03-laptop-source-sent.png');

    mark('a: laptop sent');
    // The phone receives, installs and opens the family.
    await phone.run(`await desk.click('button', /^\\s*Receive setup data\\s*$/);
      await desk.until(() => /Setup data is saved on this device/.test(desk.text()), 'the saved setup data', 180000);
      await desk.click('button', /^\\s*Continue\\s*$/); return true;`, 400_000);
    await phone.run(`await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent)), 'Today', 240000); return true;`, 300_000);
    mark('a: phone on Today');
    phone.screenshot('04-phone-target-today'); shots.push('04-phone-target-today.png');
    await a.getByRole('button', { name: 'Back', exact: true }).click();
    await a.getByRole('dialog').getByRole('button', { name: 'List the device' }).click({ timeout: 90_000 });
    await expect(a.getByRole('dialog')).toHaveCount(0);
    // The phone declines its own offer to list itself: A has listed it.
    await phone.run(`const offer = await desk.until(() => document.querySelector('dialog[open], [role="dialog"]'), 'the offer', 30000).catch(() => null);
      if (offer) { const cancel = [...offer.querySelectorAll('button')].find((b) => /^\\s*Cancel\\s*$/.test(b.textContent)); cancel?.click(); }
      return true;`, 60_000);
    evidence['a'] = { source: 'laptop', target: 'phone', aDevice, phoneDevice, words: phoneWords };

    // (c) Entries both ways between A and the phone.
    await writeEntry(a, { title: 'Laptop entry after set-up', text: 'Written on the laptop after the phone was added.' });
    await phone.run(`await desk.nav('/log'); await desk.until(() => /Laptop entry after set-up/.test(desk.text()), 'the laptop entry', 150000); return true;`, 200_000);
    phone.screenshot('05-phone-shows-laptop-entry'); shots.push('05-phone-shows-laptop-entry.png');
    await phone.run(`await desk.nav('/log');
      (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
      desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), 'Phone entry after set-up');
      desk.fill(document.querySelector('#entry-text'), 'Written in the Android app after set-up by camera.');
      await desk.click('button', /^\\s*Done\\s*$/);
      (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
      await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`);
    await nav(a, '/log');
    await expect(a.getByRole('link', { name: /Phone entry after set-up/ })).toBeVisible(SLOW);
    await a.screenshot({ path: join(OUT, '06-laptop-shows-phone-entry.png') }); shots.push('06-laptop-shows-phone-entry.png');
    evidence['entriesAPhone'] = true;

    mark('c: entries A and phone both ways');
    // (b) The phone, added by camera a moment ago, is the source; a new laptop browser C is the target.
    const sourceDevice = (await phone.run<string[]>(`return await desk.deviceKeys();`))[0]!;
    await phone.run(`await desk.nav('/settings');
      (await desk.until(() => document.querySelector('a[href="/settings/device-setup"]'), 'the add-a-device link', 30000)).click();
      await desk.until(() => location.pathname === '/settings/device-setup', 'the source page', 30000);
      await desk.click('button', /^\\s*Show the setup code\\s*$/);
      await desk.until(() => document.querySelector('svg.qr'), 'the code', 90000); return true;`, 120_000);
    mark('b: phone code shown');
    // The phone's code as it draws it (the same SVG markup), rendered on the laptop for C's camera.
    const svg = await phone.run<string>(`return document.querySelector('svg.qr').outerHTML;`);
    const render = await browser.newPage();
    await render.setContent(`<!doctype html><body style="margin:0;background:#fff">${svg.replace(/<svg /, '<svg style="display:block;width:480px;height:480px" ')}</body>`);
    const phoneCode = await render.locator('svg').screenshot(); await render.close();
    writeFileSync(join(OUT, '08-phone-source-code.png'), phoneCode); shots.push('08-phone-source-code.png');
    phone.screenshot('08-phone-source-screen'); shots.push('08-phone-source-screen.png');
    const { context: cContext, page: c } = await laptop('C');
    const cSigner = await emulateSigner(cContext, problems);
    await cameraShowing(cContext, phoneCode);
    await c.goto('/setup/device');
    await c.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
    // C is a laptop browser (the web build), which has no same-phone link: the URI is read from its code, as a phone camera would.
    cSigner.authorize(await pairingUriFromQr(c, 90_000));
    const cWords = c.locator('p.words[aria-label="Device check words"]');
    await expect(cWords).toBeVisible({ timeout: 90_000 });
    const targetWords = (await cWords.textContent())!.trim();
    const cDevice = (await deviceKeys(c))[0]!;
    await phone.run(`await desk.until(() => document.querySelector('#source-words')?.textContent.trim() === ${JSON.stringify(targetWords)}, 'the same words', 120000); return true;`, 150_000);
    mark('b: words match');
    phone.screenshot('09-phone-source-words'); shots.push('09-phone-source-words.png');
    await phone.run(`await desk.click('button', /The words match/);
      return true;`, 90_000);
    // The phone's delivery screen, read every 10 s until it has sent (its text goes to the evidence).
    const delivery: string[] = [];
    evidence['phoneDelivery'] = delivery;
    for (let i = 0; ; i++) {
      const text = await phone.run<string>(`return document.querySelector('main')?.innerText ?? document.body.innerText;`);
      if (delivery.at(-1) !== text) delivery.push(text);
      if (/Sending finished/.test(text)) break;
      if (i > 30) throw new Error('the phone did not finish sending: ' + text);
      await new Promise((done) => setTimeout(done, 10_000));
    }
    mark('b: phone sent');
    phone.screenshot('10-phone-source-sent'); shots.push('10-phone-source-sent.png');
    await c.getByRole('button', { name: 'Receive setup data', exact: true }).click();
    await expect(c.locator('#device-setup-target-input')).toHaveText('Setup data is saved on this device. Continue to finish setup.', { timeout: 180_000 });
    await c.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(c.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 240_000 });
    mark('b: laptop C on Today');
    await c.screenshot({ path: join(OUT, '11-laptop-target-today.png') }); shots.push('11-laptop-target-today.png');
    // The new device is listed in the next record version by the phone (the source, as A does in the browser e2e), with no restart of the page: C's own offer to list itself is declined.
    await phone.run(`await desk.click('button', /^\\s*Back\\s*$/); return true;`);
    await phone.run(`const button = await desk.until(() => { const dialog = document.querySelector('dialog[open], [role="dialog"]'); return dialog && [...dialog.querySelectorAll('button')].find((x) => /List the device/.test(x.textContent)); }, 'the offer to list the device', 90000);
      button.click(); return true;`, 100_000);
    mark('b: phone listed C');
    evidence['listedBy'] = 'phone';
    const offer = c.getByRole('dialog');
    if (await offer.waitFor({ timeout: 20_000 }).then(() => true, () => false)) await offer.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(c.getByRole('dialog')).toHaveCount(0, { timeout: 60_000 });
    evidence['b'] = { source: 'phone', target: 'laptop', phoneDevice: sourceDevice, cDevice, words: targetWords };

    // (c) Entries both ways between the phone and C.
    await writeEntry(c, { title: 'Second laptop entry', text: 'Written on the device the phone added.' });
    await phone.run(`await desk.nav('/log'); await desk.until(() => /Second laptop entry/.test(desk.text()), 'the second laptop entry', 150000); return true;`, 200_000);
    phone.screenshot('12-phone-shows-second-laptop-entry'); shots.push('12-phone-shows-second-laptop-entry.png');
    await phone.run(`await desk.nav('/log');
      (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
      desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), 'Phone entry for the second laptop');
      desk.fill(document.querySelector('#entry-text'), 'Written in the Android app after it added a device.');
      await desk.click('button', /^\\s*Done\\s*$/);
      (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
      await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`);
    await nav(c, '/log');
    await expect(c.getByRole('link', { name: /Phone entry for the second laptop/ })).toBeVisible(SLOW);
    await c.screenshot({ path: join(OUT, '13-second-laptop-shows-phone-entry.png') }); shots.push('13-second-laptop-shows-phone-entry.png');
    mark('c: entries phone and C both ways');
    evidence['entriesPhoneC'] = true;
    // Spec 16 §27: every frame on the signer's fixture relay in this trial. A fixture relay and a stand-in signer, on a real phone's app; a real My Signet is a separate trial.
    expectNoDeviceKeyOnSignerRelay(signerRelay.frames, { client: signerClients[0]!, deviceKeys: [phoneDevice, sourceDevice], label: 'the phone' });
    evidence['problems'] = problems;
  } finally {
    evidence['screenshots'] = shots;
    evidence['phoneConsole'] = phone.console.slice(-60);
    evidence['problems'] = problems;
    writeFileSync(join(OUT, 'device-setup-evidence.json'), JSON.stringify(evidence, null, 2));
    signer.stop();
    for (const context of contexts) await context.close().catch(() => {});
    await phone.stop();
    for (const port of ports) { try { adb('reverse', '--remove', `tcp:${port}`); } catch { /* gone */ } }
    for (const relay of [...relays, signerRelay]) await relay.close().catch(() => {});
    await origin.close();
  }
});
