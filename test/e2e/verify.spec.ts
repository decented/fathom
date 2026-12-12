import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Page } from '@playwright/test';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { firstRun, nav, runBatch, signerRequests, writeEntry } from './helpers';

// Spec 10 §4-5 (M7): an entry is saved and batched, an evidence file is made from the timeline, and the file is checked on /verify in a fresh browser context: no profile,
// no sign-in, and nothing fetched from anywhere but the app's own files. A tampered file shows "This evidence file has problems". And on a device whose one profile has no
// lock, visiting /verify starts nothing: no database, worker, websocket or lock, and no other origin.

async function freshVerify(browser: Browser, file: string | null, colorScheme: 'light' | 'dark' = 'light'): Promise<{ page: Page; requests: string[]; sockets: string[]; close(): Promise<void> }> {
  const context = await browser.newContext({ colorScheme });
  const violations: string[] = [];
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP-VIOLATION ${e.violatedDirective} ${e.blockedURI}`));
  });
  context.on('console', (m) => {
    if (m.text().startsWith('CSP-VIOLATION')) violations.push(m.text());
  });
  const page = await context.newPage();
  await page.goto('/verify');
  await expect(page.getByRole('heading', { level: 1, name: 'Check evidence' })).toBeVisible();
  // A device with no profile stays on /verify: it is not sent to first run.
  await expect(page).toHaveURL(/\/verify$/);
  const requests: string[] = [];
  const sockets: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('websocket', (w) => sockets.push(w.url()));
  if (file !== null) await page.locator('#verify-file').setInputFiles(file);
  return {
    page,
    requests,
    sockets,
    close: async () => {
      expect(violations, 'the content security policy blocked something').toEqual([]);
      await context.close();
    },
  };
}

test('an evidence file made on the timeline checks on /verify in a fresh browser, and a tampered one does not', async ({ page, browser }, info) => {
  await page.clock.install();
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'Evidence entry', text: 'Something to prove.' });
  const batches = async (): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4461').length;
  const before = await batches();
  await nav(page, '/');
  await runBatch(page);
  await expect.poll(batches, { message: 'the device asked its signer for a batch' }).toBeGreaterThan(before);
  await expect(page.getByText('No changes from this device are waiting for confirmation.')).toBeVisible();

  await nav(page, '/timeline');
  await page.getByRole('link', { name: 'Make an evidence file' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Evidence file' })).toBeVisible();
  await page.getByRole('checkbox', { name: /Evidence entry/ }).check();
  await expect(page.getByRole('checkbox', { name: 'Show its text' })).toBeChecked();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Make the file' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^fathom-evidence-\d{4}-\d{2}-\d{2}\.fathom-proof$/);
  const file = join(info.outputDir, 'evidence.fathom-proof');
  await download.saveAs(file);
  await expect(page.getByText('Items: 1')).toBeVisible();
  await expect(page.getByText('With text shown: 1')).toBeVisible();

  // A fresh context: no profile on this "device", no sign-in.
  const fresh = await freshVerify(browser, file);
  await expect(fresh.page.getByRole('heading', { level: 2, name: '0 of 1 items have a Bitcoin timestamp, not checked against Bitcoin' })).toBeVisible();
  await expect(fresh.page.getByText('Something to prove.')).toBeVisible();
  await expect(fresh.page.getByText('Text matches what was signed')).toBeVisible();
  await expect(fresh.page.getByText(/^Confirmed in batch \d+, signed by Mum$/)).toBeVisible();
  await expect(fresh.page.getByText('No timestamp')).toBeVisible();
  await expect(fresh.page.getByRole('heading', { name: 'What this proves' })).toBeVisible();
  // No network beyond the app's own files: no other origin, no relay connection.
  const origin = new URL(fresh.page.url()).origin;
  expect(fresh.requests.filter((u) => !u.startsWith(`${origin}/`) && !u.startsWith('blob:') && !u.startsWith('data:'))).toEqual([]);
  expect(fresh.sockets).toEqual([]);
  await expectNoSeriousViolations(fresh.page, 'verify, a file checked');
  await fresh.close();

  // A timestamp proof for the batch, put into the file by hand (nothing in the app writes one yet): an OpenTimestamps file over each batch id that names Bitcoin block 100.
  // It reads offline, shows the block as not checked against Bitcoin, and the headline never says the file checks out.
  const stamped = JSON.parse(readFileSync(file, 'utf8')) as { devices: { batches: { id: string }[] }[]; timestamps: { batch: string; ots: string }[] };
  const batchIds = stamped.devices.flatMap((d) => d.batches.map((b) => b.id));
  const proof = (id: string): string =>
    Buffer.concat([
      Buffer.from('AE9wZW5UaW1lc3RhbXBzAABQcm9vZgC/ieLohOiSlAEI', 'base64'), // the 31-byte magic, version 1 and the SHA-256 file-hash op
      Buffer.from(id, 'hex'),
      Buffer.from([0x00, 0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x19, 0x01, 0x01, 0x64]), // a Bitcoin attestation, payload: block 100
    ]).toString('base64');
  stamped.timestamps = batchIds.map((id) => ({ batch: id, ots: proof(id) }));
  const withProof = join(info.outputDir, 'timestamped.fathom-proof');
  writeFileSync(withProof, JSON.stringify(stamped));
  const timestamped = await freshVerify(browser, withProof);
  await expect(timestamped.page.getByRole('heading', { level: 2, name: '1 of 1 items have a Bitcoin timestamp, not checked against Bitcoin' })).toBeVisible();
  await expect(timestamped.page.getByText('Bitcoin block 100, not checked against Bitcoin')).toBeVisible();
  await expect(timestamped.page.getByText('This evidence file checks out')).toHaveCount(0);
  await timestamped.close();
  // The same proof over another batch id is not about this batch.
  stamped.timestamps = batchIds.map((id) => ({ batch: id, ots: proof('ab'.repeat(32)) }));
  const wrong = join(info.outputDir, 'wrong-batch.fathom-proof');
  writeFileSync(wrong, JSON.stringify(stamped));
  const mismatch = await freshVerify(browser, wrong);
  await expect(mismatch.page.getByRole('heading', { level: 2, name: 'This evidence file has problems' })).toBeVisible();
  // One problem for each batch the file carries, since every one of them was stamped with the wrong proof.
  await expect(mismatch.page.getByText("A timestamp doesn't belong to its batch.")).toHaveCount(batchIds.length);
  await mismatch.close();

  // Tampered: one character of the entry's ciphertext changed.
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { items: { facts: { event: { content: string } }[] }[] };
  const ev = doc.items[0]!.facts[0]!.event;
  ev.content = (ev.content[0] === 'A' ? 'B' : 'A') + ev.content.slice(1);
  const bad = join(info.outputDir, 'tampered.fathom-proof');
  writeFileSync(bad, JSON.stringify(doc));
  const tampered = await freshVerify(browser, bad);
  await expect(tampered.page.getByRole('heading', { level: 2, name: 'This evidence file has problems' })).toBeVisible();
  await expect(tampered.page.getByText("A signature doesn't match what it signs.")).toBeVisible();
  await tampered.close();
});

// Spec 16 §9: /verify and the evidence file screen in light and dark, with axe: nothing chosen yet, a file that checks, and a file with a problem; and the Timeline's evidence file screen.
for (const scheme of ['light', 'dark'] as const) {
  test(`/verify and the evidence file screen pass axe in ${scheme} colours`, async ({ page, browser }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.clock.install();
    await firstRun(page, { name: 'Mum' });
    await writeEntry(page, { title: 'Evidence entry', text: 'Something to prove.' });
    const batches = async (): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4461').length;
    const before = await batches();
    await nav(page, '/');
    await runBatch(page);
    await expect.poll(batches, { message: 'the device asked its signer for a batch' }).toBeGreaterThan(before);
    await expect(page.getByText('No changes from this device are waiting for confirmation.')).toBeVisible();
    await nav(page, '/timeline');
    await page.getByRole('link', { name: 'Make an evidence file' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Evidence file' })).toBeVisible();
    await expectNoSeriousViolations(page, `evidence file screen, nothing chosen (${scheme})`);
    await page.getByRole('checkbox', { name: /Evidence entry/ }).check();
    await expectNoSeriousViolations(page, `evidence file screen, an item chosen (${scheme})`);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Make the file' }).click()]);
    mkdirSync(info.outputDir, { recursive: true });
    const file = join(info.outputDir, 'evidence.fathom-proof');
    await download.saveAs(file);
    await expect(page.getByText('Items: 1')).toBeVisible();
    await expectNoSeriousViolations(page, `evidence file screen, the file made (${scheme})`);

    const empty = await freshVerify(browser, null, scheme);
    await expectNoSeriousViolations(empty.page, `verify, nothing chosen (${scheme})`);
    await empty.close();
    const good = await freshVerify(browser, file, scheme);
    await expect(good.page.getByRole('heading', { level: 2 }).first()).toBeVisible();
    await expect(good.page.getByText('Text matches what was signed')).toBeVisible();
    await expectNoSeriousViolations(good.page, `verify, a file checked (${scheme})`);
    await good.close();

    const doc = JSON.parse(readFileSync(file, 'utf8')) as { items: { facts: { event: { content: string } }[] }[] };
    const ev = doc.items[0]!.facts[0]!.event;
    ev.content = (ev.content[0] === 'A' ? 'B' : 'A') + ev.content.slice(1);
    const bad = join(info.outputDir, 'tampered.fathom-proof');
    writeFileSync(bad, JSON.stringify(doc));
    const tampered = await freshVerify(browser, bad, scheme);
    await expect(tampered.page.getByRole('heading', { level: 2, name: 'This evidence file has problems' })).toBeVisible();
    await expectNoSeriousViolations(tampered.page, `verify, a file with a problem (${scheme})`);
    await tampered.close();
  });
}

/** Records, in every page of the context, each opening of a database, worker, websocket or lock: the marks of the app starting. */
function instrument(): void {
  const w = window as unknown as { __started: string[] };
  w.__started = [];
  const opened = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (this: IDBFactory, ...args: Parameters<IDBFactory['open']>) {
    w.__started.push(`indexedDB:${args[0]}`);
    return opened.apply(this, args);
  };
  const W = window.Worker;
  window.Worker = class extends W {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      w.__started.push(`worker:${String(args[0])}`);
      super(...args);
    }
  };
  const S = window.WebSocket;
  window.WebSocket = class extends S {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      w.__started.push(`websocket:${String(args[0])}`);
      super(...args);
    }
  };
  if (navigator.locks) {
    const request = navigator.locks.request.bind(navigator.locks) as (...a: unknown[]) => Promise<unknown>;
    (navigator.locks as unknown as { request: (...a: unknown[]) => Promise<unknown> }).request = (...a: unknown[]) => {
      w.__started.push(`lock:${String(a[0])}`);
      return request(...a);
    };
  }
}

test('/verify on a device with one profile and no lock starts nothing: no database, worker, websocket, lock or other origin', async ({ page, context }, info) => {
  await firstRun(page, { name: 'Mum' });
  // The device now has exactly one profile, with no lock: the app would open it at once on any other route. No other tab holds it.
  await page.close();
  await context.addInitScript(instrument);
  const verify = await context.newPage();
  const requests: string[] = [];
  const sockets: string[] = [];
  verify.on('request', (r) => requests.push(r.url()));
  verify.on('websocket', (ws) => sockets.push(ws.url()));
  await verify.goto('/verify');
  await expect(verify.getByRole('heading', { level: 1, name: 'Check evidence' })).toBeVisible();
  mkdirSync(info.outputDir, { recursive: true });
  const junk = join(info.outputDir, 'junk.fathom-proof');
  writeFileSync(junk, 'not an evidence file');
  await verify.locator('#verify-file').setInputFiles(junk);
  await expect(verify.getByRole('heading', { level: 2, name: 'This evidence file has problems' })).toBeVisible();
  // Long enough for a start (the controller opens a lone unlocked profile at once) to have shown itself.
  await verify.waitForTimeout(3_000);
  await expect(verify).toHaveURL(/\/verify$/);
  expect(await verify.evaluate(() => (window as unknown as { __started: string[] }).__started)).toEqual([]);
  const origin = new URL(verify.url()).origin;
  expect(requests.filter((u) => !u.startsWith(`${origin}/`) && !u.startsWith('blob:') && !u.startsWith('data:'))).toEqual([]);
  expect(sockets).toEqual([]);
  await verify.close();

  // The control: the same marks on the app's own route do show the app starting and opening the profile.
  const app = await context.newPage();
  await app.goto('/');
  await expect(app.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 45_000 });
  const started = await app.evaluate(() => (window as unknown as { __started: string[] }).__started);
  expect(started.some((x) => x.startsWith('indexedDB:'))).toBe(true);
  await app.close();
});
