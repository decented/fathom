import type { Page, Request } from '@playwright/test';
import endpoints from '../../src/lib/app/proof-endpoints.json' with { type: 'json' };
import { expect, test } from './base';
import { firstRun, nav } from './helpers';

// Settings › Me, "Timestamp my confirmed work" (M7 finish, D1): off by default, names every calendar host it may contact, and turns on and off. The
// calendars are routed to stand-ins in this page (never a live server): a pool answers a digest with a pending promise from its upgrade host, an upgrade
// host answers "not yet" (a 404, as the real ones do while a block is awaited).

const calendarOrigins = [...new Set(endpoints.calendars.flatMap((c) => [c.submit, ...c.upgrade]).map((u) => new URL(u).origin))];
const hosts = calendarOrigins.map((o) => new URL(o).host);
const PENDING = [0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e];
const varbytes = (b: number[]): number[] => [b.length, ...b];

async function routeCalendars(page: Page): Promise<string[]> {
  const seen: string[] = [];
  for (const c of endpoints.calendars) {
    const uri = [...new TextEncoder().encode(c.upgrade[0]!)];
    await page.route(`${new URL(c.submit).origin}/**`, (route) => {
      seen.push(`${route.request().method()} ${route.request().url()}`);
      const body = Buffer.from([0xf0, ...varbytes([0xca, 0x1e]), 0x08, 0x00, ...PENDING, ...varbytes(varbytes(uri))]);
      return route.fulfill({ status: 200, body, headers: { 'access-control-allow-origin': '*', 'content-type': 'application/octet-stream' } });
    });
    for (const u of c.upgrade) {
      await page.route(`${new URL(u).origin}/**`, (route) => {
        seen.push(`${route.request().method()} ${route.request().url()}`);
        return route.fulfill({ status: 404, body: 'Pending confirmation in Bitcoin blockchain', headers: { 'content-type': 'text/plain' } });
      });
    }
  }
  return seen;
}

/** Every request the page makes to another origin: the only ones allowed here are the pinned calendars. */
function outside(page: Page): string[] {
  const out: string[] = [];
  const self = new URL(page.url() || 'http://localhost').origin;
  page.on('request', (r: Request) => {
    const o = new URL(r.url()).origin;
    if (o !== self && /^https?:/.test(o) && !o.includes('localhost') && !o.includes('127.0.0.1')) out.push(r.url());
  });
  return out;
}

async function openMe(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/me"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Me', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Timestamp my confirmed work' })).toBeVisible();
}

test('timestamps are off by default, name every calendar host, and turn on and off; nothing else is contacted', async ({ page }) => {
  const seen = await routeCalendars(page);
  const others = outside(page);
  await firstRun(page, { name: 'Rowan' });
  await openMe(page);
  const status = page.getByTestId('timestamps-state');
  await expect(status).toHaveText('Off. Nothing is sent to a timestamp server.');
  for (const host of hosts) await expect(page.getByText(new RegExp(`Servers it contacts: .*${host.replaceAll('.', '\\.')}`))).toBeVisible();
  await expect(page.getByText(/a random-looking number made from the batch, never anything you wrote/)).toBeVisible();
  // What turning it on sends besides new batches, and what every request carries (review minor 2).
  await expect(page.getByText(/When you turn it on, up to 500 batches this device has already confirmed are sent too\./)).toBeVisible();
  await expect(page.getByText(/internet address, the address of this Fathom page and the time it asks/)).toBeVisible();
  // A solo adult signs no child's batches, so the guardian line is a guardian's only.
  await expect(page.getByText(/as a child's guardian are included/)).toHaveCount(0);
  await page.reload();
  await expect(status).toHaveText('Off. Nothing is sent to a timestamp server.');
  expect(seen, 'off: no calendar is contacted').toEqual([]);

  await page.getByRole('button', { name: 'Turn on timestamps', exact: true }).click();
  await expect(status).toHaveText(/^On\. Batches waiting for a timestamp: \d+$/);
  await page.reload();
  await expect(status).toHaveText(/^On\./);
  // The profile's first batch (its self-binding) is queued by the turn-on backfill and goes to the first two pools, to their /digest only.
  await expect.poll(() => seen.length).toBeGreaterThanOrEqual(2);
  for (const s of seen) expect(s).toMatch(new RegExp(`^POST (${endpoints.calendars.map((c) => c.submit.replaceAll('.', '\\.')).join('|')})/digest$`));

  await page.getByRole('button', { name: 'Turn off timestamps', exact: true }).click();
  await expect(status).toHaveText('Off. Nothing is sent to a timestamp server.');
  const atOff = seen.length;
  await page.reload();
  await expect(status).toHaveText('Off. Nothing is sent to a timestamp server.');
  await page.waitForTimeout(500);
  expect(seen.length, 'off again: nothing more is sent').toBe(atOff);
  expect(others.filter((u) => !calendarOrigins.includes(new URL(u).origin)), 'no other outside address').toEqual([]);
});
