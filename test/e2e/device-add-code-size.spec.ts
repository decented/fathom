import { mkdirSync } from 'node:fs';
import { type Browser, expect, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { createHarness } from './fixtures/two-device';

// Spec 02 §3: the setup code is drawn at a fixed physical module size (6 CSS px a module, capped by the width available), so the less dense compact code is not drawn smaller. At phone width it
// fills the column without overflowing or scrolling sideways.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const { tls } = harness;
test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

async function restoredAdult(browser: Browser) {
  const relays = harness.track([await createRelay({ tls }), await createRelay({ tls })]);
  const { page: a } = await harness.openDevice(browser, 'A');
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('device-add-hidden'); mkdirSync(dir, { recursive: true });
  const { path: seed, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), facts: 1 });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await a.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
  return { a, relays };
}

test('the setup code is 6 px a module at most, fills the column at phone width, and never scrolls sideways', async ({ browser }) => {
  test.setTimeout(240_000);
  const { a } = await restoredAdult(browser);
  for (const [name, width, height] of [['a phone', 412, 915], ['a small phone', 360, 740], ['a desktop window', 1100, 900]] as const) {
    await a.setViewportSize({ width, height });
    await a.goto('/settings/device-setup');
    await a.getByRole('button', { name: 'Show the setup code', exact: true }).click();
    await expect(a.locator('svg.qr')).toBeVisible({ timeout: 60_000 });
    const measured = await a.evaluate(() => {
      const el = document.querySelector('svg.qr') as SVGSVGElement, box = el.getBoundingClientRect(), root = document.documentElement;
      return { width: box.width, right: box.right, modules: el.viewBox.baseVal.width, scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, bodyScroll: document.body.scrollWidth };
    });
    const perModule = measured.width / measured.modules;
    console.log(`${name}: svg ${measured.width.toFixed(1)} px wide for ${measured.modules} modules with the quiet zone = ${perModule.toFixed(2)} px a module; viewport ${measured.clientWidth}`);
    expect(measured.modules).toBeLessThanOrEqual(85);
    expect(measured.width).toBeLessThanOrEqual(measured.modules * 6 + 0.5);
    expect(measured.right).toBeLessThanOrEqual(measured.clientWidth);
    expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth);
    expect(measured.bodyScroll).toBeLessThanOrEqual(measured.clientWidth);
    // 6 px where the column allows it; otherwise the column (the page's side gutters) decides, about 4.9 px at 412 px wide and 4.2 at 360.
    expect(perModule).toBeGreaterThanOrEqual(width >= 1000 ? 5.95 : width >= 400 ? 4.8 : 4.2);
  }
  expect(harness.unexpectedProblems()).toEqual([]);
});
