import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect, type Page } from '@playwright/test';

// Shared steps for the end-to-end flows (M2 plan Task 21). Every flow runs in a fresh browser context, so a flow starts with no profile on the device.
// The wording is the journal style's (the style the helpers choose at first run) except where a helper says otherwise.

/** The test PIN (global rule: test locks are always 123456). */
export const PIN = '123456';

/** The page the first-run helper leaves you on once the profile exists. */
export async function firstRun(page: Page, opts: { name: string; family?: boolean; style?: 'captain' | 'journal' | 'worklog' }): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await firstRunAnswers(page, opts);
}

/** First run after sign-in: the questions, up to Today. */
export async function firstRunAnswers(page: Page, opts: { name: string; family?: boolean; style?: 'captain' | 'journal' | 'worklog' }): Promise<void> {
  await page.getByRole('button', { name: 'No, this is new' }).click();
  await page.locator(`input[name=style][value=${opts.style ?? 'journal'}]`).check();
  await page.locator('#person-name').fill(opts.name);
  await page.locator('input[name=colour][value=blue]').check();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: opts.family === true ? 'A family' : 'Just me' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 45_000 });
}

/** Opens a main-navigation destination the way a person does, by its link, so the app never reloads. */
export async function nav(page: Page, href: '/' | '/log' | '/plan' | '/timeline' | '/settings' | '/calendar'): Promise<void> {
  const link = page.locator(`nav[aria-label="Main navigation"] a[href="${href}"]`).first();
  // On a phone the bottom bar has no Settings: it is in the person menu.
  if (href === '/settings' && !(await link.isVisible())) {
    await page.getByRole('button', { name: /Choose whose space to show$/ }).click();
    await page.locator('#person-menu').getByRole('link', { name: 'Settings', exact: true }).click();
  } else await link.click();
  await expect(page).toHaveURL(new RegExp(`${href === '/' ? '/$' : href}(\\?.*)?$`));
}

/** Writes and saves an entry from the Log (journal or captain wording both work: the buttons are found by place, not by name). */
export async function writeEntry(page: Page, entry: { title: string; text: string }): Promise<string> {
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill(entry.title);
  await page.locator('#entry-text').fill(entry.text);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  return /\/log\/([0-9a-f]+)/.exec(page.url())?.[1] ?? '';
}

/** Moves the page clock past the 24-hour batch cadence (spec 03 §3) so the device asks for a batch at the next tick. Needs `page.clock.install()` first. */
export async function runBatch(page: Page): Promise<void> {
  await page.clock.fastForward('25:00:00');
}

/** A small valid PNG (solid grey), built here so the repository carries no binary fixture. */
export function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const b of buf) c = (crcTable[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** The fake My Signet's page handle (test/fake-signer/browser.ts `TestSignerHandle`); present only in a VITE_FATHOM_TEST_SIGNER=1 build. */
export async function signerRequests(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const h = (globalThis as unknown as { __fathomTestSigner?: { fake: { requests: { method: string; kind?: number }[] } } }).__fathomTestSigner;
    return (h?.fake.requests ?? []).map((r) => (r.kind === undefined ? r.method : `${r.method}:${r.kind}`));
  });
}

/** Settings > Family > Add a child, with a profile on this device now; sets the guardian's lock first if there is none (spec 01 §5). Leaves the signed-in guardian on the Family page. */
export async function addChildWithProfile(page: Page, child: { name: string; birth: string; colour?: string }): Promise<void> {
  await nav(page, '/settings');
  // A restored profile finishes its restore after Today is up, and until then Add child is refused ("on hold") and the form stays as it was, so a press made too early is lost.
  // A person waits for the banner to go (spec 01 §4 "Resuming, in detail"); so does this.
  // Most profiles here were never restored, so this can't ask for more than "no banner now": a flow that restored the profile calls `restoreOver` first.
  await expect(page.getByRole('status').filter({ hasText: /Finishing your restore/ })).toHaveCount(0, { timeout: 60_000 });
  await page.locator('a[href="/settings/family"]').first().click();
  await page.evaluate(() => {
    (globalThis as unknown as { __fathomTestSigner: { approveAfterMs: number } }).__fathomTestSigner.approveAfterMs = 300;
  });
  await page.locator('#child-name').fill(child.name);
  await page.locator('#child-birth').fill(child.birth);
  if (child.colour) await page.getByRole('radio', { name: child.colour, exact: true }).check();
  await page.getByRole('button', { name: 'Add child' }).click();
  // The notice's own heading: the words also sit in the profile checkbox's help text, which is on the form from the start.
  await expect(page.getByRole('heading', { name: 'Set your own lock first' })).toBeVisible();
  await page.locator('#lockfirst-new').fill(PIN);
  await page.locator('#lockfirst-again').fill(PIN);
  await page.getByRole('button', { name: 'Set the lock and continue' }).click();
  await page.getByRole('button', { name: `Add ${child.name}`, exact: true }).click();
  // The pairing, the guardian link and the child's device each end in a confirmation of their own (spec 01 §5): the device one is answered here.
  const listDevice = page.getByRole('button', { name: 'List the device' });
  const profileMade = page.getByRole('button', { name: `Remove ${child.name}'s profile from this device` });
  await expect(async () => {
    if (await listDevice.isVisible()) await listDevice.click();
    await expect(profileMade).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 60_000, intervals: [250, 500, 1000] });
}

/** A browser never says what became of a download, so the person says that the file is there; only then does it count as an export (spec 05 §9). */
export async function confirmDownload(page: Page): Promise<void> {
  await expect(page.getByText(/^The download of fathom-.*\.fathom .* has started/)).toBeVisible();
  await page.getByRole('button', { name: 'The file is there' }).click();
  await expect(page.getByText(/^Saved fathom-.*\.fathom/)).toBeVisible();
}

/** Settings > Backup > Export now: waits for the download, saves the file under `dir` and returns its path. The export is built and read back before the download starts (spec 05 §9). */
export async function exportToFile(page: Page, dir: string): Promise<string> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/backup"]').first().click();
  await expect(page).toHaveURL(/\/settings\/backup$/);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export now' }).click()]);
  const path = join(dir, download.suggestedFilename());
  await download.saveAs(path);
  await confirmDownload(page);
  return path;
}

/** What `watchRestore` has seen of the recovery behind a restore: the profiles whose recovery was noted, and those whose note has gone since. */
type RestoreSeen = { began: string[]; over: string[] };
type SeenHolder = { __fathomRestoreSeen?: RestoreSeen };

/**
 * Watches this document for the recovery behind a restore (spec 01 §4 "Resuming, in detail"). Call it before the press that restores; `pressRestoreIt` does.
 * The banner can't say when a restore is over: its code is loaded only once it is needed, so "no banner" is also true before it has shown, and a short recovery never shows it.
 * What the app itself goes by is its recovery note in the device database (`restore-recover:<profile>`): written before the profile is set up, deleted when the recovery is done.
 */
export async function watchRestore(page: Page): Promise<void> {
  await page.evaluate(() => {
    const holder = globalThis as unknown as SeenHolder;
    if (holder.__fathomRestoreSeen !== undefined) return;
    const seen: RestoreSeen = (holder.__fathomRestoreSeen = { began: [], over: [] });
    const note = (store: IDBObjectStore, key: unknown, into: string[]): void => {
      if (store.name !== 'settings' || store.transaction.db.name !== 'fathom-device' || typeof key !== 'string' || !key.startsWith('restore-recover:')) return;
      store.transaction.addEventListener('complete', () => { if (!into.includes(key)) into.push(key); });
    };
    const put = IDBObjectStore.prototype.put, remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      note(this, key, seen.began);
      return put.call(this, value, key);
    };
    IDBObjectStore.prototype.delete = function (this: IDBObjectStore, query: IDBValidKey | IDBKeyRange) {
      note(this, query, seen.over);
      return remove.call(this, query);
    };
  });
}

/** "Restore it", the last press of a restore from a file (05 §9: how old the backup is), watched so that `restoreOver` can tell when the restore has ended. */
export async function pressRestoreIt(page: Page): Promise<void> {
  await watchRestore(page);
  await page.getByRole('button', { name: 'Restore it', exact: true }).click();
}

/** Without sync and with another adult in the file, a restore first says whose entries no longer show, and goes on after a yes (spec 02 §2). */
export async function goOnApart(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'You won’t see what each other writes' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Go on all the same' }).click();
}

/**
 * Waits until the restore pressed with `pressRestoreIt` is over: its recovery was seen to be noted, the note has gone, and the page says nothing more about it.
 * It fails if no restore began in this document, so it can't be used after a reload.
 */
export async function restoreOver(page: Page, opts: { timeout?: number } = {}): Promise<void> {
  const timeout = opts.timeout ?? 60_000;
  const banner = page.getByText(/Finishing your restore|could not be finished|Your family still lists/);
  try {
    await page.waitForFunction(() => {
      const seen = (globalThis as unknown as SeenHolder).__fathomRestoreSeen;
      return seen !== undefined && seen.began.length > 0 && seen.began.every((key) => seen.over.includes(key));
    }, undefined, { timeout });
  } catch (cause) {
    const seen = await page.evaluate(() => (globalThis as unknown as SeenHolder).__fathomRestoreSeen ?? null);
    const shown = await page.getByRole('status').filter({ hasText: /\S/ }).allInnerTexts();
    throw new Error(`The restore was not seen to end within ${timeout} ms. Seen: ${JSON.stringify(seen)}. The page says: ${JSON.stringify(shown)}`, { cause });
  }
  await expect(banner).toHaveCount(0, { timeout });
}

/**
 * The "I have used Fathom before" path on a device with no profile: sign in, say yes, choose the file and press Restore. Stops there, so a flow can answer the
 * anchor question (or not) and then wait for Today itself. `beforeRestore` runs once the file is chosen, just before the press.
 */
export async function startRestore(page: Page, file: string, beforeRestore?: () => Promise<void>): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(file);
  await expect(page.getByText(/\.fathom \(/)).toBeVisible();
  await beforeRestore?.();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(page);
}

/** Restores `file` into a device with no profile and waits for Today (the profile opens once the restore is done). */
export async function restoreFile(page: Page, file: string): Promise<void> {
  await startRestore(page, file);
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
}

/** Settings > This device > App lock: sets the PIN (always 123456 in tests). */
/**
 * Writes rows straight into a profile's database: `count` blobs whose bytes don't match their names. `into: 'new'` picks the database with no events, a re-key's new profile while its import hasn't begun (spec 15 §4).
 */
export async function plantRotted(page: Page, count: number, opts: { into?: 'first' | 'new'; seed?: string } = {}): Promise<void> {
  await page.evaluate(async ({ n, into, seed }) => {
    const open = (name: string): Promise<IDBDatabase> => new Promise((done, fail) => {
      const q = indexedDB.open(name);
      q.onsuccess = () => done(q.result);
      q.onerror = () => fail(q.error);
    });
    const names = (await indexedDB.databases()).map((d) => d.name).filter((x): x is string => x !== undefined && /^fathom-[0-9a-f]{16}$/.test(x));
    let db: IDBDatabase | null = null;
    for (const name of names) {
      const candidate = await open(name);
      const events = into === 'first' ? 0 : await new Promise<number>((done, fail) => {
        const q = candidate.transaction('events').objectStore('events').count();
        q.onsuccess = () => done(q.result);
        q.onerror = () => fail(q.error);
      });
      if (events === 0) {
        db = candidate;
        break;
      }
      candidate.close();
    }
    if (db === null) throw new Error('no such database');
    const rows: { sha256: string; bytes: Uint8Array }[] = [];
    for (let i = 0; i < n; i++) {
      const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${seed} ${i}`)))].map((x) => x.toString(16).padStart(2, '0')).join('');
      rows.push({ sha256, bytes: new TextEncoder().encode('rotted') });
    }
    const tx = db.transaction(['blobs', 'blob-meta'], 'readwrite');
    for (const { sha256, bytes } of rows) {
      tx.objectStore('blobs').put({ sha256, bytes, servers: {} });
      tx.objectStore('blob-meta').put({ sha256, size: bytes.byteLength, servers: {} });
    }
    await new Promise<void>((done, fail) => {
      tx.oncomplete = () => done();
      tx.onerror = () => fail(tx.error);
    });
    db.close();
  }, { n: count, into: opts.into ?? 'first', seed: opts.seed ?? 'what photo' });
}

/** The names of the profile databases on this device. */
export async function profileDatabases(page: Page): Promise<string[]> {
  return page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).filter((n): n is string => n !== undefined && /^fathom-[0-9a-f]{16}$/.test(n)).sort());
}

/** The profile database with the most events: the guardian's, when a child's profile stands beside it. */
export async function fullestDatabase(page: Page, names: string[]): Promise<string> {
  return page.evaluate(async (list) => {
    let best = list[0]!;
    let most = -1;
    for (const name of list) {
      const db = await new Promise<IDBDatabase>((done, fail) => {
        const q = indexedDB.open(name);
        q.onsuccess = () => done(q.result);
        q.onerror = () => fail(q.error);
      });
      const n = await new Promise<number>((done, fail) => {
        const q = db.transaction('events').objectStore('events').count();
        q.onsuccess = () => done(q.result);
        q.onerror = () => fail(q.error);
      });
      db.close();
      if (n > most) {
        most = n;
        best = name;
      }
    }
    return best;
  }, names);
}

/** Writes blobs straight into the named profile database: `count` whose bytes don't match their names, or (`whole`) one whose bytes do, a stray change. */
export async function plantBlobsIn(page: Page, name: string, opts: { count: number; seed: string; whole?: boolean }): Promise<void> {
  await page.evaluate(async ({ dbName, n, seed, whole }) => {
    const db = await new Promise<IDBDatabase>((done, fail) => {
      const q = indexedDB.open(dbName);
      q.onsuccess = () => done(q.result);
      q.onerror = () => fail(q.error);
    });
    const rows: { sha256: string; bytes: Uint8Array }[] = [];
    for (let i = 0; i < n; i++) {
      const text = `${seed} ${i}`;
      const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((x) => x.toString(16).padStart(2, '0')).join('');
      rows.push({ sha256, bytes: new TextEncoder().encode(whole ? text : 'rotted') });
    }
    const tx = db.transaction(['blobs', 'blob-meta'], 'readwrite');
    for (const { sha256, bytes } of rows) {
      tx.objectStore('blobs').put({ sha256, bytes, servers: {} });
      tx.objectStore('blob-meta').put({ sha256, size: bytes.byteLength, servers: {} });
    }
    await new Promise<void>((done, fail) => {
      tx.oncomplete = () => done();
      tx.onerror = () => fail(tx.error);
    });
    db.close();
  }, { dbName: name, n: opts.count, seed: opts.seed, whole: opts.whole === true });
}

export async function setPin(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/this-device"]').first().click();
  await page.getByRole('button', { name: 'Set an app lock' }).click();
  await page.locator('#lock-set-new').fill(PIN);
  await page.locator('#lock-set-again').fill(PIN);
  await page.locator('form').getByRole('button', { name: 'Set an app lock' }).click();
  await expect(page.getByText('The lock is on.')).toBeVisible();
}

/** Close the current profile through the handover dialog and its neutral cover. */
export async function handOver(page: Page, message?: string): Promise<void> {
  await page.getByRole('button', { name: 'Hand over', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand over this device?' });
  await expect(dialog).not.toContainText(/only you|private/i);
  if (message) await expect(dialog).toContainText(message);
  await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Pass the device over.' })).toBeVisible();
  await expect(page.locator('.frame')).toHaveCount(0);
  await page.getByRole('button', { name: "Choose who's using Fathom", exact: true }).click();
}
