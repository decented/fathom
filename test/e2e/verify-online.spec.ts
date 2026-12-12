import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page, Request } from '@playwright/test';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { BLOCK_358391 as REAL } from '../fixtures/bitcoin-blocks';
import { type FakeBlock, fakeBlock, proofForBatch } from './fixtures/explorer';
import { firstRun, nav, runBatch, signerRequests, writeEntry } from './helpers';

// Spec 10 §5 (M7 finish): the per-press online block check on /verify. Nothing is fetched before the press; a press asks the chosen explorer for each block the items name; a match reads
// "according to {host}" with the block's date, a mismatch is a problem, a failed fetch keeps the offline line. No live server is ever contacted: both explorer origins (read from
// src/lib/app/proof-endpoints.json, the file the page's policy and the app both use) are routed to fakes in the browser, and any other non-local origin is refused and recorded.
//
// The evidence file is made by the app (one entry, one batch) and a proof is put in by hand: an OpenTimestamps file over the batch id naming block 358391 with no operation, so the
// attestation's message is the batch id itself. A proof that starts from a batch id cannot also end at the real block's merkle root, so the fake explorers serve a header with the
// real block's version, time, target and nonce and that merkle root put in, its hash worked out here. The real header against the real hello-world proof is in the unit tests
// (src/lib/core/proof/block-check.test.ts).

const explorers = (JSON.parse(readFileSync('src/lib/app/proof-endpoints.json', 'utf8')) as { explorers: { host: string; api: string }[] }).explorers;
const [FIRST, SECOND] = explorers.map((e) => e.host) as [string, string];

interface Fake {
  /** Every request that reached an explorer, in order. */
  asked: Request[];
  /** Any non-local origin the page tried that is not an explorer. */
  stray: string[];
}

/** Routes the explorers to fakes that answer from `chain` (height to block), with the CORS header a real explorer sends; `down` makes one fail the way a refused connection does. */
async function fakeExplorers(context: BrowserContext, chain: Map<number, FakeBlock>, down: string[] = []): Promise<Fake> {
  const fake: Fake = { asked: [], stray: [] };
  const hosts = explorers.map((e) => e.host);
  // Registered first, so the explorers' own routes (registered after) win for their origins.
  await context.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname) && !hosts.includes(url.hostname),
    (route) => {
      fake.stray.push(route.request().url());
      void route.abort();
    },
  );
  for (const host of hosts) {
    await context.route(`https://${host}/**`, (route) => {
      const request = route.request();
      fake.asked.push(request);
      if (down.includes(host)) return void route.abort('connectionrefused');
      const headers = { 'access-control-allow-origin': '*', 'content-type': 'text/plain' };
      const path = new URL(request.url()).pathname;
      const byHeight = /^\/api\/block-height\/(\d+)$/.exec(path);
      const byHash = /^\/api\/block\/([0-9a-f]{64})\/header$/.exec(path);
      const block = byHeight ? chain.get(Number(byHeight[1])) : [...chain.values()].find((b) => b.hash === byHash?.[1]);
      if (!block) return void route.fulfill({ status: 404, headers, body: 'Block not found' });
      return void route.fulfill({ status: 200, headers, body: byHeight ? block.hash : block.header });
    });
  }
  return fake;
}

/** A fresh browser context (no profile, no sign-in) on /verify with the file chosen, the explorers faked, and the clock of the machine's own zone out of the way: dates are UTC. */
async function freshVerify(browser: Browser, file: string, chain: Map<number, FakeBlock>, down: string[] = []): Promise<{ page: Page; fake: Fake; close(): Promise<void> }> {
  const context = await browser.newContext({ timezoneId: 'UTC', locale: 'en-GB' });
  const violations: string[] = [];
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP-VIOLATION ${e.violatedDirective} ${e.blockedURI}`));
  });
  context.on('console', (m) => {
    if (m.text().startsWith('CSP-VIOLATION')) violations.push(m.text());
  });
  const fake = await fakeExplorers(context, chain, down);
  const page = await context.newPage();
  await page.goto('/verify');
  await expect(page.getByRole('heading', { level: 1, name: 'Check evidence' })).toBeVisible();
  await page.locator('#verify-file').setInputFiles(file);
  return {
    page,
    fake,
    close: async () => {
      expect(violations, 'the content security policy blocked something').toEqual([]);
      expect(fake.stray, 'a non-local origin other than an explorer was asked').toEqual([]);
      await context.close();
    },
  };
}

test('the online block check: nothing before the press, then a match, a mismatch and a failed fetch, each said as such', async ({ page, browser }, info) => {
  // An evidence file for one entry in one batch, made by the app.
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
  await page.getByRole('checkbox', { name: /Evidence entry/ }).check();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Make the file' }).click()]);
  mkdirSync(info.outputDir, { recursive: true });
  const made = join(info.outputDir, 'evidence.fathom-proof');
  await download.saveAs(made);

  // Put in a proof over a batch id that names block 358391, with the batch id as the attestation's message. The device's chain holds several batches (the family's own setup is in the
  // first ones) and only one covers the entry, so each is tried alone until the file reads "1 of 1 items have a Bitcoin timestamp".
  const doc = JSON.parse(readFileSync(made, 'utf8')) as { devices: { batches: { id: string }[] }[]; timestamps: { batch: string; ots: string }[] };
  const batchIds = doc.devices.flatMap((d) => d.batches.map((b) => b.id));
  const proofOver = (id: string): string => proofForBatch(id).toString('base64');
  const file = join(info.outputDir, 'stamped.fathom-proof');
  let id = '';
  for (const candidate of batchIds) {
    writeFileSync(file, JSON.stringify({ ...doc, timestamps: [{ batch: candidate, ots: proofOver(candidate) }] }));
    const probe = await browser.newContext();
    const p = await probe.newPage();
    await p.goto('/verify');
    await p.locator('#verify-file').setInputFiles(file);
    const headline = p.locator('h2.headline');
    await headline.waitFor();
    const stamped = (await headline.textContent()) === '1 of 1 items have a Bitcoin timestamp, not checked against Bitcoin';
    await probe.close();
    if (stamped) {
      id = candidate;
      break;
    }
  }
  expect(id, 'one batch of the device covers the entry').not.toBe('');

  const matching = fakeBlock(id);
  const chain = new Map([[REAL.height, matching]]);
  const OFFLINE_HEADLINE = '1 of 1 items have a Bitcoin timestamp, not checked against Bitcoin';
  const OFFLINE_LINE = 'Bitcoin block 358391, not checked against Bitcoin';
  const press = (p: Page, host: string) => p.getByRole('button', { name: `Check online with ${host}` });

  // 1. Before the press: the offline reading, the button naming the explorer, and not a single request to an explorer.
  const first = await freshVerify(browser, file, chain);
  await expect(first.page.getByRole('heading', { level: 2, name: OFFLINE_HEADLINE })).toBeVisible();
  await expect(first.page.getByText(OFFLINE_LINE)).toBeVisible();
  await expect(press(first.page, FIRST)).toBeVisible();
  await expect(first.page.getByLabel('Block explorer')).toHaveValue(FIRST);
  await first.page.waitForTimeout(1_000);
  expect(first.fake.asked, 'nothing is asked of an explorer before the press').toEqual([]);
  await expectNoSeriousViolations(first.page, 'verify, before the online check');

  // 2. The press: the chosen explorer is asked for the height, then for that block's header, and nobody else is.
  await press(first.page, FIRST).click();
  await expect(first.page.getByRole('heading', { level: 2, name: `1 of 1 items have a Bitcoin timestamp matching ${FIRST}` })).toBeVisible();
  await expect(first.page.getByText(`Anchored in Bitcoin block 358391, 28 May 2015, according to ${FIRST}`)).toBeVisible();
  await expect(first.page.getByText(OFFLINE_LINE)).toHaveCount(0);
  await expect(first.page.getByText(`This compares the timestamps with ${FIRST}'s own copy of the blocks. It doesn't check Bitcoin independently.`)).toBeVisible();
  expect(first.fake.asked.map((r) => new URL(r.url()).href)).toEqual([`https://${FIRST}/api/block-height/${REAL.height}`, `https://${FIRST}/api/block/${matching.hash}/header`]);
  for (const r of first.fake.asked) {
    expect(r.method()).toBe('GET');
    expect(r.headers()['referer'], 'no referrer').toBeUndefined();
    expect(r.headers()['cookie'], 'no cookies').toBeUndefined();
    expect(r.headers()['content-type'], 'a request that needs no preflight').toBeUndefined();
  }
  await expectNoSeriousViolations(first.page, 'verify, the online check matched');
  // The other explorer, when chosen, is the one asked, and the line says so.
  await first.page.getByLabel('Block explorer').selectOption(SECOND);
  await press(first.page, SECOND).click();
  await expect(first.page.getByText(`Anchored in Bitcoin block 358391, 28 May 2015, according to ${SECOND}`)).toBeVisible();
  expect(first.fake.asked.slice(2).map((r) => new URL(r.url()).host)).toEqual([SECOND, SECOND]);
  // A new file clears the answer: the offline reading is back, and nothing more was asked.
  const askedBefore = first.fake.asked.length;
  const again = join(info.outputDir, 'stamped-again.fathom-proof');
  writeFileSync(again, readFileSync(file));
  await first.page.locator('#verify-file').setInputFiles(again);
  await expect(first.page.getByText(OFFLINE_LINE)).toBeVisible();
  expect(first.fake.asked).toHaveLength(askedBefore);
  await first.close();

  // 3. A mismatch: the explorer's block for that height has another merkle root. The file has problems, said as a problem.
  const other = fakeBlock(REAL.root);
  const second = await freshVerify(browser, file, new Map([[REAL.height, other]]));
  await press(second.page, FIRST).click();
  await expect(second.page.getByRole('heading', { level: 2, name: 'This evidence file has problems' })).toBeVisible();
  await expect(second.page.getByText(`A timestamp doesn't match Bitcoin block 358391 according to ${FIRST}.`)).toHaveCount(2); // the problem list and the item's own line
  await expect(second.page.getByText(`matching ${FIRST}`)).toHaveCount(0);
  await expectNoSeriousViolations(second.page, 'verify, the online check mismatched');
  await second.close();

  // 4. A header that does not hash to the hash given is not a mismatch of the timestamp: the check could not be made, and the offline line stands.
  const lying = new Map([[REAL.height, { hash: matching.hash, header: other.header }]]);
  const third = await freshVerify(browser, file, lying);
  await press(third.page, FIRST).click();
  await expect(third.page.getByText(`Couldn't check block 358391 with ${FIRST}.`)).toBeVisible();
  await expect(third.page.getByText(OFFLINE_LINE)).toBeVisible();
  await expect(third.page.getByRole('heading', { level: 2, name: OFFLINE_HEADLINE })).toBeVisible();
  await third.close();

  // 5. The explorer cannot be reached: it says so, the offline line and headline stand, and the person can press again.
  const fourth = await freshVerify(browser, file, chain, [FIRST]);
  await press(fourth.page, FIRST).click();
  await expect(fourth.page.getByText(`Couldn't check block 358391 with ${FIRST}.`)).toBeVisible();
  await expect(fourth.page.getByText(`${FIRST} couldn't be asked about every block.`, { exact: false })).toBeVisible();
  await expect(fourth.page.getByText(OFFLINE_LINE)).toBeVisible();
  await expect(fourth.page.getByRole('heading', { level: 2, name: OFFLINE_HEADLINE })).toBeVisible();
  await expect(press(fourth.page, FIRST)).toBeEnabled();
  await expectNoSeriousViolations(fourth.page, 'verify, the online check failed');
  await fourth.close();
});

test('a file with no timestamp that names a block offers no online check', async ({ page, browser }, info) => {
  await page.clock.install();
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'Evidence entry', text: 'Something to prove.' });
  const batches = async (): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4461').length;
  const before = await batches();
  await nav(page, '/');
  await runBatch(page);
  await expect.poll(batches, { message: 'the device asked its signer for a batch' }).toBeGreaterThan(before);
  await nav(page, '/timeline');
  await page.getByRole('link', { name: 'Make an evidence file' }).click();
  await page.getByRole('checkbox', { name: /Evidence entry/ }).check();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Make the file' }).click()]);
  mkdirSync(info.outputDir, { recursive: true });
  const file = join(info.outputDir, 'evidence.fathom-proof');
  await download.saveAs(file);
  const fresh = await freshVerify(browser, file, new Map());
  await expect(fresh.page.getByRole('heading', { level: 2, name: '0 of 1 items have a Bitcoin timestamp, not checked against Bitcoin' })).toBeVisible();
  await expect(fresh.page.getByRole('button', { name: /Check online/ })).toHaveCount(0);
  await fresh.close();
});
