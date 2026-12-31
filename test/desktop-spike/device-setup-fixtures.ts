import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import jsQR from 'jsqr';
import { openFact, parseFamilyRecord, tierKey, verifySignedEvent } from '../../src/lib/core';
import { createAppOrigin } from '../e2e/fixtures/app-origin';
import { tempDir } from '../e2e/fixtures/exports';
import { type RelayFixture, createRelay } from '../e2e/fixtures/relay';
import { makeSyncFamilyFixture } from '../e2e/fixtures/sync-family';
import { selfSignedTls } from '../e2e/fixtures/tls';
import { type EmulatedSigner, deviceKeys, emulateSigner, relaySigner } from '../e2e/fixtures/two-device';
import { nav, writeEntry } from '../e2e/helpers';
import { Desktop, ROOT } from './shell';

// What the desktop device set-up spec shares between its cases (docs/m5-desktop-device-setup.md). The shells are the probe build of the desktop app, with a stand-in camera (a page-level shim over getUserMedia: no real
// camera is touched), a private Secret Service (scripts/desktop-device-setup.sh), fixture relays on this machine and, for the shell's sign-in, a fixture signer relay at the one address the shell's build was made with.

/** The signer relay the shell's build names (VITE_FATHOM_SIGNER_RELAYS=wss://127.0.0.1:14261). */
export const SIGNER_PORT = 14261;
/** The browser devices' build (VITE_FATHOM_TEST_SIGNER=1, web target): its signer relays are the shipped ones, answered by `emulateSigner` through Playwright. */
export const WEB_BUILD = process.env['FATHOM_DEVICE_SETUP_WEB'] ?? 'build-device-setup-web';
export const OUT = process.env['FATHOM_DEVICE_SETUP_OUT'] ?? join(ROOT, 'test-results/desktop-device-setup');
export const SLOW = { timeout: 180_000 };
export const WORDS = 'p.words[aria-label="Device check words"]';

// --- The private Secret Service (started by scripts/desktop-device-setup.sh) ---------------------------------------------------------------------------------------------------------------------------------------
const gdbus = (...args: string[]): string => execFileSync('gdbus', ['call', '--session', ...args], { encoding: 'utf8' });
const LOGIN = '/org/freedesktop/secrets/collection/login';
export const keyring = {
  /** The keychain items of one service name (a shell's FATHOM_VAULT_SERVICE). */
  items(service: string): string[] {
    const out = gdbus('--dest', 'org.freedesktop.secrets', '--object-path', '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.SearchItems', `{'service': '${service}'}`);
    return [...out.matchAll(/'(\/org\/freedesktop\/secrets\/[^']+)'/g)].map((m) => m[1]!);
  },
  /** Whether the login collection is locked, or not there at all (a service started without the password lists no login collection until it is unlocked). */
  locked(): boolean {
    try { return gdbus('--dest', 'org.freedesktop.secrets', '--object-path', LOGIN, '--method', 'org.freedesktop.DBus.Properties.Get', 'org.freedesktop.Secret.Collection', 'Locked').includes('true'); }
    catch { return true; }
  },
  /** The keychain is locked, as after a timeout or a log-out (the service locks its login collection). A locked collection is unlocked by the service's own prompt, which a person answers and this private session has no
   * one to answer: `start` does it by starting the service afresh, which opens its login collection (as a login does). */
  lock(): void { gdbus('--dest', 'org.freedesktop.secrets', '--object-path', '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.Lock', `['${LOGIN}']`); },
  /** The person unlocks it (with the password this session's keyring was made with, as the login does). */
  unlock(): void { execFileSync('gnome-keyring-daemon', ['--unlock'], { input: process.env['FATHOM_KEYRING_PASSWORD'] ?? '' }); },
  /** The service's own process: asked of the private bus, and one of this session's (its runtime folder is this session's) or nothing. */
  pid(): number | null {
    try {
      const out = gdbus('--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.GetConnectionUnixProcessID', 'org.freedesktop.secrets');
      const pid = Number(/uint32 (\d+)/.exec(out)?.[1]);
      const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      return pid > 0 && env.includes(`XDG_RUNTIME_DIR=${process.env['FATHOM_KEYRING_RUNTIME'] ?? '\u0000'}`) ? pid : null;
    } catch { return null; }
  },
  /** The service stops (its process, this session's, killed by id). Its items stay in its file. */
  stop(): void { const pid = keyring.pid(); if (pid === null) throw new Error('the private Secret Service is not running here'); process.kill(pid); },
  /** The service is running and unlocked: asked first as it is; if it is locked, stopped and started afresh (the bus starts it on the next call), which opens its login collection. */
  async start(): Promise<void> {
    const running = (): boolean => { try { gdbus('--dest', 'org.freedesktop.secrets', '--object-path', '/org/freedesktop/secrets', '--method', 'org.freedesktop.DBus.Properties.Get', 'org.freedesktop.Secret.Service', 'Collections'); return true; } catch { return false; } };
    await expect.poll(running, { timeout: 20_000 }).toBe(true);
    try { keyring.unlock(); } catch { /* it may not take the password */ }
    await new Promise((done) => setTimeout(done, 500));
    if (keyring.locked()) { keyring.stop(); await expect.poll(running, { timeout: 20_000 }).toBe(true); keyring.unlock(); }
    await expect.poll(() => !keyring.locked(), { timeout: 20_000 }).toBe(true);
  },
};
/** A service name of this test's own, so its items can be told from any other run's. */
export const serviceName = (): string => `org.fathom.test.devicesetup.${Math.random().toString(16).slice(2, 10)}`;

// --- Stand-ins in the shell's page ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
/** A camera for the page: getUserMedia answers with a canvas stream that shows `window.__cam.code` (a PNG, base64) once it is set. `__cam.refuse` is how many calls are refused first with NotAllowedError;
 * `__cam.calls` how many were made. Installed over the page's own navigator, and lost with a reload (the page is a single-page app, so it holds across the routes). */
export const CAMERA_SHIM = `(() => {
  const cam = window.__cam = window.__cam || { code: null, calls: 0, refuse: 0, error: null };
  Object.defineProperty(MediaDevices.prototype, 'getUserMedia', { configurable: true, writable: true, value: async function () {
    cam.calls++;
    if (cam.error) throw new DOMException('no device', cam.error);
    if (cam.refuse > 0) { cam.refuse--; throw new DOMException('Permission denied', 'NotAllowedError'); }
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 640;
    const drawing = canvas.getContext('2d'); drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 640, 640);
    let shown = false;
    const draw = async () => {
      if (!shown && cam.code) {
        const bytes = Uint8Array.from(atob(cam.code), (c) => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        canvas.width = image.width * 2; canvas.height = image.height * 2;
        drawing.imageSmoothingEnabled = false; drawing.fillStyle = 'white'; drawing.fillRect(0, 0, canvas.width, canvas.height);
        drawing.drawImage(image, 0, 0, canvas.width, canvas.height); shown = true;
      }
      drawing.fillStyle = 'white'; drawing.fillRect(0, 0, 1, 1);
    };
    const stream = canvas.captureStream(30); const timer = setInterval(() => { void draw(); }, 50);
    stream.getTracks().forEach((t) => t.addEventListener('ended', () => clearInterval(timer)));
    return stream;
  } });
  return true;
})()`;

/** The shell restores a family's seed file into a fresh profile: the native file dialog is answered with the file's path. */
export async function shellRestores(shell: Desktop, seed: string): Promise<void> {
  shell.answer(seed);
  await shell.run(`
    await desk.click('a', /Set up Fathom/); await desk.click('button', /Yes, I have/);
    await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /Restore from a file/.test(h.textContent)), 'the restore page', 90000);
    await desk.click('button', /Choose your file/);
    await desk.until(() => /\\.fathom \\(/.test(desk.text()), 'the chosen file', 30000);
    await desk.click('button', /^\\s*Restore\\s*$/);
    await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent)), 'Today', 150000);
    await desk.until(() => !/Finishing your restore|could not be finished/.test(desk.text()), 'the restore recovery', 60000); return true;`, 300_000);
  shell.answer('');
}
export const TODAY = `await desk.until(() => [...document.querySelectorAll('h1')].some((h) => /^Today/.test(h.textContent)), 'Today', 240000);`;
export const WRITE_ENTRY = (title: string, text: string): string => `
  await desk.nav('/log');
  (await desk.until(() => document.querySelector('a[href="/log/new"]'), 'new entry')).click();
  desk.fill(await desk.until(() => document.querySelector('#entry-title'), 'title'), ${JSON.stringify(title)});
  desk.fill(document.querySelector('#entry-text'), ${JSON.stringify(text)});
  await desk.click('button', /^\\s*Done\\s*$/);
  (await desk.until(() => document.querySelector('.actions button.primary'), 'save')).click();
  await desk.until(() => /^\\/log\\/[0-9a-f]+$/.test(location.pathname) && location.search.includes('saved=1'), 'saved', 60000); return true;`;
export const SHOWS_ENTRY = (title: string): string => `await desk.nav('/log'); await desk.until(() => desk.text().includes(${JSON.stringify(title)}), 'the entry ${title.replace(/'/g, '')}', 150000); return true;`;

/** Runs in every document before the page's scripts: every error the page's own code makes with `new Error(...)`, `new TypeError(...)` is kept in `window.__errors` (name, message, the first stack lines), so a screen
 * that only says "paused" can be told apart from the cause. The page's behaviour is not changed. */
export const ERROR_LOG = `(() => {
  if (window.__errors) return;
  const log = window.__errors = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () { const done = play.apply(this, arguments); Promise.resolve(done).then(() => log.push({ name: 'play', message: 'resolved', stack: '' }), (e) => log.push({ name: 'play', message: 'rejected ' + (e && e.name) + ': ' + (e && e.message), stack: '' })); return done; };
  for (const name of ['Error', 'TypeError']) {
    const Native = window[name];
    window[name] = new Proxy(Native, { construct(target, args, newTarget) {
      const made = Reflect.construct(target, args, newTarget === window[name] ? target : newTarget);
      try { log.push({ name: made.name || name, message: String(made.message).slice(0, 200), stack: String(made.stack || '').split('\\n').slice(0, 4).join(' <- ') }); if (log.length > 400) log.shift(); } catch { /* keep going */ }
      return made;
    } });
  }
})();`;

// --- A rig: the fixture servers and devices of one case -------------------------------------------------------------------------------------------------------------------------------------------------------------
export interface Source { page: Page; context: BrowserContext; device: string }

export class Rig {
  readonly problems: string[] = [];
  readonly shells: Desktop[] = [];
  readonly contexts: BrowserContext[] = [];
  readonly notes: string[] = [];
  readonly signer: ReturnType<typeof relaySigner>;
  private constructor(readonly name: string, readonly tls: ReturnType<typeof selfSignedTls>, readonly origin: Awaited<ReturnType<typeof createAppOrigin>>, readonly relays: RelayFixture[], readonly signerRelay: RelayFixture, readonly dir: string, readonly browser: Browser) {
    this.signer = relaySigner(signerRelay, this.problems);
  }
  static async make(base: string, browser: Browser): Promise<Rig> {
    const repeat = test.info().repeatEachIndex;
    const name = repeat > 0 ? `${base}-repeat${repeat}` : base; // --repeat-each keeps each run's evidence
    if (!existsSync(join(ROOT, WEB_BUILD, '200.html'))) throw new Error(`no web build in ${WEB_BUILD}: VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=web FATHOM_BUILD_DIR=${WEB_BUILD} npx vite build`);
    const tls = selfSignedTls();
    const origin = await createAppOrigin({ tls, root: WEB_BUILD });
    const relays = [await createRelay({ tls }), await createRelay({ tls })];
    const signerRelay = await createRelay({ tls, port: SIGNER_PORT, recordFrames: true });
    const dir = tempDir(`device-setup-${name}`);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(OUT, name), { recursive: true });
    return new Rig(name, tls, origin, relays, signerRelay, dir, browser);
  }
  out(file: string): string { return join(OUT, this.name, file); }
  /** A shell: its data folder, probe port and keychain service are its own. */
  shell(label: string, port: number, env: Record<string, string> = {}, extraInit = ''): Desktop {
    const shell = new Desktop(this.out(label), { port, env: { FATHOM_PROBE_VAULT_LOG: this.out(`${label}-vault.log`), ...env }, init: `${CAMERA_SHIM};\n${ERROR_LOG}${extraInit ? `;\n${extraInit}` : ''}` });
    this.shells.push(shell);
    return shell;
  }
  async browserDevice(label: string, withSigner = false): Promise<{ page: Page; context: BrowserContext; signer: EmulatedSigner | null }> {
    const context = await this.browser.newContext({ baseURL: this.origin.origin, ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
    this.contexts.push(context);
    const signer = withSigner ? await emulateSigner(context, this.problems) : null;
    const page = await context.newPage();
    page.on('pageerror', (error) => this.problems.push(`${label} pageerror: ${error.message}`));
    return { page, context, signer };
  }
  /** A browser device that restores a family's seed file: a signed-in adult in mode 2 on Today, with `facts` entries. */
  async browserFamily(label: string, facts = 1): Promise<Source> {
    const { page, context } = await this.browserDevice(label);
    await page.goto('/');
    await page.getByRole('link', { name: 'Set up Fathom' }).click();
    await page.getByRole('button', { name: 'Yes, I have' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
    const { path: seed, privateTier } = await makeSyncFamilyFixture(this.dir, `${label}.fathom`, { relays: this.relays.map((r) => r.endpoint), facts });
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
    await chooser.setFiles(seed);
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    await page.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
    await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
    await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
    // Every fact the device holds is on every relay, not just one of them: a device whose set-up screen opens with entries still queued stops sending them until it leaves that screen (docs/m5-desktop-device-setup.md, 7b).
    await expect.poll(async () => {
      if (!this.relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[0] === 'v' && event.tags[0]?.[1] === privateTier))) return false;
      const held = await browserFactIds(page);
      return held.length > 0 && this.relays.every((relay) => { const there = new Set(relay.events().map((event) => event.id)); return held.every((id) => there.has(id)); });
    }, { timeout: 90_000, intervals: [250] }).toBe(true);
    return { page, context, device: (await deviceKeys(page))[0]! };
  }
  /** The seed file of a family, for a shell to restore. */
  async seedFile(label: string, facts = 1): Promise<string> {
    const { path, privateTier, familyRoot, factIds, familyId, recordVersion } = await makeSyncFamilyFixture(this.dir, `${label}.fathom`, { relays: this.relays.map((r) => r.endpoint), facts });
    this.seedTier = privateTier;
    this.seedRoot = familyRoot;
    this.seedFacts = factIds;
    this.seedFamily = familyId;
    this.seedVersion = recordVersion;
    return path;
  }
  private seedTier: string | null = null;
  private seedRoot: string | null = null;
  private seedFacts: string[] = [];
  private seedFamily: string | null = null;
  private seedVersion = 0;
  /** Exact family-record facts seen on the relays, decoded with this test family's root. Batches, device bindings and session facts cannot satisfy this witness. */
  listedRecordFacts(person: string, device: string): { id: string; version: number }[] {
    const root = this.seedRoot;
    if (root === null) throw new Error('no seed file was made');
    const found = new Map<string, { id: string; version: number }>();
    for (const relay of this.relays) for (const raw of relay.events()) {
      if (raw.kind !== 4460 || found.has(raw.id)) continue;
      const event = verifySignedEvent(raw);
      if (!event) continue;
      const opened = openFact(event, (tier, epoch) => tierKey(root, epoch, tier));
      if (!opened.ok || opened.fact.content.type !== 'family') continue;
      const embedded = verifySignedEvent(opened.fact.content.set?.['record']);
      const record = embedded ? parseFamilyRecord(embedded) : null;
      if (record && record.familyId === this.seedFamily && record.version > this.seedVersion && record.devices[person]?.includes(device)) found.set(event.id, { id: event.id, version: record.version });
    }
    return [...found.values()];
  }
  /** After a shell restored the seed file: its facts are on every relay. A device whose set-up screen opens with entries still queued stops sending them until it leaves that screen (docs/m5-desktop-device-setup.md, 7b),
   * so a set-up that is to deliver the seed's entries without a Back must start after this (as `browserFamily` does for a browser). */
  async seedOnEveryRelay(): Promise<void> {
    const tier = this.seedTier;
    if (tier === null) throw new Error('no seed file was made');
    await expect.poll(() => this.seedFacts.length > 0 && this.relays.every((relay) => { const ids = new Set(relay.events().map((event) => event.id)); return this.seedFacts.every((id) => ids.has(id)); }), { timeout: 90_000, intervals: [250], message: 'the seed\'s facts are on every relay' }).toBe(true);
  }
  async close(): Promise<void> {
    this.seedRoot = null;
    this.signer.stop();
    for (const shell of this.shells) await shell.stop().catch(() => {});
    for (const context of this.contexts) await context.close().catch(() => {});
    for (const relay of [...this.relays, this.signerRelay]) await relay.close().catch(() => {});
    await this.origin.close();
  }
}

/** The ids of the facts (kind 4460) a browser device holds, from its profile's database. */
export function browserFactIds(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).map((d) => d.name!).filter((n) => n !== 'fathom-device' && n !== 'fathom-keys')[0]!;
    const db = await new Promise<IDBDatabase>((done, fail) => { const q = indexedDB.open(name); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
    try {
      const rows = await new Promise<{ wire?: string; id?: string; kind?: number }[]>((done, fail) => { const q = db.transaction('events').objectStore('events').getAll(); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
      return rows.map((r) => (typeof r.wire === 'string' ? JSON.parse(r.wire) : r) as { id: string; kind: number }).filter((w) => w.kind === 4460).map((w) => w.id);
    } finally { db.close(); }
  });
}
/** The ids of the facts (kind 4460) a shell's page holds, from the database that has an events store (the profile's). */
export function shellFactIds(shell: Desktop): Promise<string[]> {
  return shell.run(`const ids = [];
    for (const info of await indexedDB.databases()) {
      if (info.name === 'fathom-device' || info.name === 'fathom-keys') continue;
      const db = await new Promise((done, fail) => { const q = indexedDB.open(info.name); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
      try {
        if (!db.objectStoreNames.contains('events')) continue;
        const rows = await new Promise((done, fail) => { const q = db.transaction('events').objectStore('events').getAll(); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
        for (const r of rows) { const w = typeof r.wire === 'string' ? JSON.parse(r.wire) : r; if (w.kind === 4460) ids.push(w.id); }
      } finally { db.close(); }
    }
    return ids;`);
}

/** A browser device showing its add-a-device code: the picture of it. */
export async function browserShowsCode(page: Page): Promise<Buffer> {
  await page.goto('/settings/device-setup');
  await page.getByRole('button', { name: 'Show the setup code', exact: true }).click();
  return page.locator('svg.qr').screenshot({ timeout: 60_000 });
}

/** The code a shell shows as the existing device, rendered as a picture (the SVG markup as the page draws it, on a white page in a browser of the test's), for a camera. */
export async function shellShowsCode(rig: Rig, shell: Desktop): Promise<Buffer> {
  await shell.run(`await desk.nav('/settings');
    (await desk.until(() => document.querySelector('a[href="/settings/device-setup"]'), 'the add-a-device link', 30000)).click();
    await desk.until(() => location.pathname === '/settings/device-setup', 'the source page', 30000);
    await desk.click('button', /^\\s*Show the setup code\\s*$/);
    await desk.until(() => document.querySelector('svg.qr'), 'the code', 90000); return true;`, 150_000);
  const svg = await shell.run<string>(`return document.querySelector('svg.qr').outerHTML;`);
  const render = await rig.browser.newPage();
  try {
    await render.setContent(`<!doctype html><body style="margin:0;background:#fff">${svg.replace(/<svg /, '<svg style="display:block;width:480px;height:480px" ')}</body>`);
    return await render.locator('svg').screenshot();
  } finally { await render.close(); }
}

/** The `nostrconnect://` link a shell's sign-in screen shows as a code, read as a camera would read it (the SVG drawn to a canvas in the shell's page, decoded here). */
export async function shellSignInUri(shell: Desktop): Promise<string> {
  const image = await shell.run<{ side: number; data: string }>(`
    const svg = await desk.until(() => document.querySelector('svg.qr'), 'the sign-in code', 120000);
    const scale = 6, side = svg.viewBox.baseVal.width * scale, copy = svg.cloneNode(true);
    copy.removeAttribute('class'); copy.setAttribute('width', String(side)); copy.setAttribute('height', String(side));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)], { type: 'image/svg+xml' }));
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('the code did not draw')); img.src = url; });
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = side;
    const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, side, side); URL.revokeObjectURL(url);
    const bytes = ctx.getImageData(0, 0, side, side).data; let bin = ''; for (let i = 0; i < bytes.length; i += 4096) bin += String.fromCharCode(...bytes.subarray(i, i + 4096));
    return { side, data: btoa(bin) };`, 150_000);
  const found = jsQR(Uint8ClampedArray.from(Buffer.from(image.data, 'base64')), image.side, image.side);
  if (!found) throw new Error('the shell\'s sign-in code could not be read');
  return found.data;
}

/** The shell is a new device: it opens the new-device screen, scans `code` with its stand-in camera and signs in as the test person. Returns its four check words. */
export async function shellScans(rig: Rig, shell: Desktop, code: Buffer): Promise<string> {
  await shell.run(`window.__cam.code = ${JSON.stringify(code.toString('base64'))};
    await desk.click('a', /Set up Fathom/); await desk.click('a', /^\\s*Set up this device\\s*$/);
    await desk.click('button', /Scan the other device’s code/); return true;`);
  const uri = await shellSignInUri(shell);
  await rig.signer.authorize(uri);
  const words = await shell.run<string>(`const w = await desk.until(() => document.querySelector('${WORDS}'), 'the check words', 150000); return w.textContent.trim();`, 180_000);
  expect(words.split(' ')).toHaveLength(4);
  return words;
}

/** A browser existing device confirms the words and sends. */
export async function browserSends(a: Page, words: string): Promise<void> {
  await expect(a.locator('#source-words')).toHaveText(words, { timeout: 120_000 });
  await a.getByRole('button', { name: 'The words match — link this device', exact: true }).click();
  await expect(a.locator('#device-setup-source-delivery')).toHaveText('Sending finished. Check the other device to finish setup.', { timeout: 180_000 });
  await expect(a.locator('#device-setup-source-send-the-rest')).toHaveText("Press Back when you're done, so this device can send anything still waiting.");
}

/** A shell existing device confirms the words and sends. */
export async function shellSends(shell: Desktop, words: string): Promise<void> {
  await shell.run(`await desk.until(() => document.querySelector('#source-words')?.textContent.trim() === ${JSON.stringify(words)}, 'the same words', 150000);
    await desk.click('button', /The words match/); return true;`, 180_000);
  await shell.run(`await desk.until(() => /Sending finished/.test(document.querySelector('#device-setup-source-delivery')?.textContent ?? ''), 'the sending to finish', 240000);
    await desk.until(() => document.querySelector('#device-setup-source-send-the-rest')?.textContent.trim() === "Press Back when you're done, so this device can send anything still waiting.", 'the sentence about pressing Back', 30000); return true;`, 260_000);
}

/** A shell new device receives what was sent, and continues to its Today. Returns the screen's text at the moment the setup data was saved, before Continue. */
export async function shellReceives(shell: Desktop): Promise<string> {
  // The button is disabled while the hello is being sent (DeviceSetupPending.svelte, `helloBusy`), and a press on a disabled button does nothing: wait for it to be enabled.
  const saved = await shell.run<string>(`const receive = await desk.until(() => { const b = desk.find('button', /^\\s*Receive setup data\\s*$/); return b && !b.disabled ? b : null; }, 'an enabled Receive setup data', 120000);
    receive.click();
    await desk.until(() => /Setup data (from your other device )?is saved on this device/.test(desk.text()), 'the saved setup data', 240000);
    const saved = desk.text();
    await desk.click('button', /^\\s*Continue\\s*$/); return saved;`, 300_000);
  await shell.run(`${TODAY} return true;`, 300_000);
  return saved;
}

/** A browser new device receives and continues to Today. */
export async function browserReceives(c: Page): Promise<void> {
  await c.getByRole('button', { name: 'Receive setup data', exact: true }).click();
  await expect(c.locator('#device-setup-target-input')).toHaveText('Setup data is saved on this device. Continue to finish setup.', SLOW);
  await c.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(c.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 240_000 });
}

/** The offer to list the new device, pressed on a browser existing device; the new device's own offer to list itself is declined. */
export async function browserListsNewDevice(a: Page): Promise<void> {
  await a.getByRole('button', { name: 'Back', exact: true }).click();
  const list = a.getByRole('dialog').getByRole('button', { name: 'List the device' });
  await list.waitFor({ timeout: 90_000 });
  await expect(async () => {
    if (await list.isVisible()) await list.click();
    await expect(a.getByRole('dialog')).toHaveCount(0, { timeout: 2_000 });
  }).toPass({ timeout: 90_000 });
}
export async function shellListsNewDevice(shell: Desktop): Promise<void> {
  await shell.run(`await desk.click('button', /^\\s*Back\\s*$/);
    const button = await desk.until(() => { const d = document.querySelector('dialog[open], [role="dialog"]'); return d && [...d.querySelectorAll('button')].find((x) => /List the device/.test(x.textContent)); }, 'the offer to list the device', 120000);
    button.click();
    await desk.until(() => !document.querySelector('dialog[open], [role="dialog"]'), 'the offer to close', 60000); return true;`, 240_000);
}
/** A new device declines its own offer to list itself, when it makes one. */
export async function browserDeclinesOffer(c: Page): Promise<void> {
  const offer = c.getByRole('dialog');
  if (await offer.waitFor({ timeout: 20_000 }).then(() => true, () => false)) await offer.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(c.getByRole('dialog')).toHaveCount(0, { timeout: 60_000 });
}
export async function shellDeclinesOffer(shell: Desktop): Promise<void> {
  await shell.run(`const offer = await desk.until(() => document.querySelector('dialog[open], [role="dialog"]'), 'the offer', 25000).catch(() => null);
    if (offer) { [...offer.querySelectorAll('button')].find((b) => /^\\s*Cancel\\s*$/.test(b.textContent))?.click(); await desk.until(() => !document.querySelector('dialog[open], [role="dialog"]'), 'the offer to close', 60000); }
    return true;`, 120_000);
}

/** Entries both ways between a browser device and a shell, each read on the other. */
export async function entriesBothWays(rig: Rig, browser: Page, shell: Desktop, tag: string): Promise<void> {
  await writeEntry(browser, { title: `Browser entry ${tag}`, text: 'Written in a browser.' });
  await shell.run(SHOWS_ENTRY(`Browser entry ${tag}`), 200_000);
  await shell.run(WRITE_ENTRY(`Desktop entry ${tag}`, 'Written in the desktop app.'));
  await nav(browser, '/log');
  await expect(browser.getByRole('link', { name: new RegExp(`Desktop entry ${tag}`) })).toBeVisible({ timeout: 180_000 });
}

// --- The data underneath -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
/** The profile ids that have a vault file in a shell's data folder. */
export const vaultProfiles = (shell: Desktop): string[] => (existsSync(join(shell.data, 'vault')) ? readdirSync(join(shell.data, 'vault')).filter((f) => f.endsWith('.vault')).map((f) => f.replace(/\.vault$/, '')) : []);
export const tombstoned = (shell: Desktop, profile: string): boolean => readFileSync(join(shell.data, 'vault', `${profile}.vault`)).toString('latin1') === 'FATHOMX1';
/** The sealed image of a keychain profile as the shell's own commands read it (opened through the keychain). */
export async function vaultImage(shell: Desktop, profile: string): Promise<{ revision: string; slots: Record<string, string>; grace: unknown }> {
  return shell.run(`return await window.__TAURI_INTERNALS__.invoke('vault_load', { profile: ${JSON.stringify(profile)} });`);
}
/** The device set-up stamp of a profile: the image's slot for a keychain profile, the page's localStorage for a no-keychain one. */
export async function stampOf(shell: Desktop, profile: string, keychain: boolean): Promise<string | null> {
  if (keychain) return (await vaultImage(shell, profile)).slots[`fathom-${profile}.deviceSetupIncarnation`] ?? null;
  return shell.run<string | null>(`return localStorage.getItem(${JSON.stringify(`fathom-${profile}.deviceSetupIncarnation`)});`);
}
/** Every localStorage key of a shell's page that holds one of a profile's wrapping slots. */
export async function wrappingKeys(shell: Desktop, profile: string): Promise<string[]> {
  return shell.run<string[]>(`return Object.keys(localStorage).filter((k) => k.startsWith(${JSON.stringify(`fathom-${profile}.`)})).sort();`);
}
/** The device-database rows (profiles) a shell's page holds: id, device key and whether a set-up is pending. */
export async function profileRows(shell: Desktop): Promise<{ id: string; device: string; pending: boolean }[]> {
  return shell.run(`const db = await new Promise((done, fail) => { const q = indexedDB.open('fathom-device'); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
    try { return await new Promise((done, fail) => { const q = db.transaction('profiles').objectStore('profiles').getAll(); q.onsuccess = () => done(q.result.map((r) => ({ id: r.id, device: r.device, pending: Object.hasOwn(r, 'deviceSetup'), keys: Object.keys(r) }))); q.onerror = () => fail(q.error); }); } finally { db.close(); }`);
}

/** After a restart: the picker offers the unfinished set-up; its words are what the person sees. */
export async function shellPickerOffersSetup(shell: Desktop): Promise<string> {
  return shell.run<string>(`await desk.until(() => /Finish setting up this device/.test(desk.text()), 'the unfinished set-up on the picker', 120000); return desk.text();`, 150_000);
}
export async function shellPressesOnPicker(shell: Desktop, label: RegExp): Promise<void> {
  await shell.run(`const row = await desk.until(() => document.querySelector('.pending-setup'), 'the pending row', 30000);
    const button = [...row.querySelectorAll('button')].find((b) => ${label}.test(b.textContent)); if (!button) throw new Error('no such button on the pending row: ' + row.innerText); button.click(); return true;`);
}
/** Remove on the picker asks to confirm ("Remove this set-up? ... Remove set-up / Keep it"); this presses the confirming button. */
export async function shellConfirmsRemove(shell: Desktop): Promise<void> {
  await shell.run(`await desk.until(() => /Remove this set-up\\?/.test(desk.text()), 'the confirmation', 30000);
    const buttons = [...document.querySelectorAll('button')].filter((b) => /^\\s*Remove set-up\\s*$/.test(b.textContent)); buttons.at(-1).click(); return true;`);
}

/** The vault commands a shell has been asked (its probe log, in order): `<command> <profile> <slot names>`; a line `STALLED <command> <n>` is a command the shell was told to wait in for good. */
export function vaultLog(shell: Desktop): string[] {
  const file = shell.env['FATHOM_PROBE_VAULT_LOG']!;
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l !== '') : [];
}

/** Row counts of every object store of every IndexedDB database the shell's page holds: db -> store -> rows. */
export async function idbCounts(shell: Desktop): Promise<Record<string, Record<string, number>>> {
  return shell.run(`const out = {};
    for (const info of await indexedDB.databases()) {
      const db = await new Promise((done, fail) => { const q = indexedDB.open(info.name); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
      try {
        out[info.name] = {};
        for (const name of db.objectStoreNames) out[info.name][name] = await new Promise((done, fail) => { const q = db.transaction(name).objectStore(name).count(); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
      } finally { db.close(); }
    }
    return out;`);
}
