import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { expect, test } from './base';
import { addChildWithProfile, exportToFile, firstRun, handOver, nav, png, restoreFile } from './helpers';
import type { Page } from '@playwright/test';

import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { selfSignedTls } from './fixtures/tls';

// Serve the build's worker headers, just as the static and native hosts do.
test.use({
  ...appOriginUse,
  baseURL: async ({}, use) => {
    const host = await createAppOrigin({ tls: selfSignedTls() });
    try {
      await use(host.origin);
    } finally {
      await host.close();
    }
  },
});

async function followInOpenProfile(page: Page, href: string) {
  await page.evaluate((path) => {
    const link = document.createElement('a');
    link.href = path;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, href);
}

async function openCapture(page: Page) {
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await page.getByRole('link', { name: 'From a post or poster' }).click();
}
async function reviewPost(page: Page, post: string) {
  await openCapture(page);
  await page.getByLabel('Paste a post or link').fill(post);
  await page.getByRole('button', { name: 'Review event' }).click();
}

test('a guardian checks the fields and audience before saving, and keeps the original privately', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2017-05' });
  await reviewPost(page, 'Museum club\n4 December 2026 2pm to 3pm\nWhere: Library\nGuardian reference 8732');
  await expect(page.locator('#event-summary')).toHaveValue('Museum club');
  await expect(page.locator('#event-start-date')).toHaveValue('2026-12-04');
  await expect(page.locator('#event-end-time')).toHaveValue('15:00');
  // A new event has no earlier time: the stepper shows no "was 9:00 am" from the blank form's default.
  await expect(page.getByText(/^was \d/)).toHaveCount(0);
  await expect(page.locator('#event-location')).toHaveValue('Library');
  await expect(
    page.getByRole('group', { name: 'Who can see this event?', exact: true }).getByLabel('Sam'),
  ).not.toBeChecked();
  await page.getByRole('group', { name: 'Who can see this event?', exact: true }).getByLabel('Sam').check();
  await page.getByLabel('Keep the original', { exact: false }).check();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Museum club' })).toBeVisible();
  const detail = page.url();
  await nav(page, '/log');
  await page.getByRole('link', { name: /Original event post or poster/ }).click();
  await expect(page.getByText(/Guardian reference 8732/)).toBeVisible();
  await handOver(page);
  await page.getByRole('button', { name: /^Sam/ }).click();
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Original event post or poster/ })).toHaveCount(0);
  await followInOpenProfile(page, detail);
  await expect(page.getByRole('heading', { name: 'Museum club' })).toBeVisible();
  await expect(page.locator('main')).not.toContainText('Guardian reference 8732');
  await followInOpenProfile(page, '/calendar/new?capture=1');
  await expect(page.getByText('Only guardians can create or change calendar events.')).toBeVisible();
  await expect(page.getByLabel('Paste a post or link')).toHaveCount(0);
});

test('abandoning a capture leaves no resumable draft and missing times stay blank', async ({ page }) => {
  await firstRun(page, { name: 'Rae' });
  await reviewPost(page, 'No date or time');
  await expect(page.locator('#event-start-date')).toHaveValue('');
  await expect(page.locator('#event-start-time')).toHaveValue('');
  await page.locator('#event-location').fill('Place from poster');
  await nav(page, '/');
  await openCapture(page);
  await expect(page.getByLabel('Paste a post or link')).toHaveValue('');
  await page.getByRole('link', { name: 'Back to calendar', exact: false }).click();
  await expect(page.getByText(/Continue this event|Place from poster/)).toHaveCount(0);
});

test('a repeat the post states is asked about in words and set only when the person says so; one in doubt gets a word beside the field', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await firstRun(page, { name: 'Rae' });
  const offer = page.getByRole('group', { name: /This looks like it repeats/ });
  const line = page.locator('#repeat-offer');

  // Unanswered, it is saved as a single event, and the offer says so.
  await reviewPost(page, 'Football every Tuesday from 5 January 2027, 7pm');
  await expect(line).toHaveText('This looks like it repeats: every Tuesday, with no end date. If you don’t choose, it is saved as a single event.');
  await expect(line).toHaveAttribute('role', 'status');
  await expect(page.locator('#event-repeat')).toHaveValue('none');
  await expect(page.locator('#event-repeat-unread')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save event', exact: true })).toHaveAccessibleDescription(/saved as a single event/);
  await offer.getByText('Show the post').click();
  await expect(offer.getByText('Football every Tuesday from 5 January 2027, 7pm')).toBeVisible();
  for (const name of ['Repeat it', 'Just this once']) expect((await offer.getByRole('button', { name }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await offer.getByText('Show the post').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Football every Tuesday/ })).toBeVisible();
  await expect(page.locator('dt', { hasText: 'Repeat' })).toHaveCount(0);

  // "Repeat it", by keyboard, sets what was said and goes to the fields that show it.
  await nav(page, '/');
  await reviewPost(page, 'Yoga every other Tuesday from 5 January 2027 to 16 February 2027, 7pm');
  await expect(line).toContainText('every 2 weeks on Tuesday until 16 February 2027.');
  await offer.getByRole('button', { name: 'Repeat it' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#event-repeat')).toBeFocused();
  await expect(page.locator('#event-start-date')).toHaveValue('2027-01-05');
  await expect(page.locator('#event-repeat')).toHaveValue('WEEKLY');
  await expect(page.locator('#event-interval')).toHaveValue('2');
  await expect(page.getByLabel('Tue', { exact: true })).toBeChecked();
  await expect(page.locator('#event-until')).toHaveValue('2027-02-16');
  await expect(line).toHaveText('It now repeats. You can change this under Repeat.');
  await expect(page.getByRole('button', { name: 'Just this once' })).toHaveCount(0);
  await page.locator('#event-until').fill('2027-03-02');
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.locator('dt', { hasText: 'Repeat' })).toBeVisible();
  await expect(page.getByText(/Until Tuesday 2 March/)).toBeVisible();

  // "Just this once" leaves the event as it is.
  await nav(page, '/');
  await reviewPost(page, 'Chess every Saturday for six weeks');
  await expect(line).toContainText('every Saturday, 6 times.');
  await offer.getByRole('button', { name: 'Just this once' }).focus();
  await page.keyboard.press('Enter');
  await expect(line).toHaveText('This is a single event.');
  await expect(line).toBeFocused();
  await expect(page.locator('#event-repeat')).toHaveValue('none');

  await nav(page, '/');
  await reviewPost(page, 'Yoga every Tuesday, term time only');
  await expect(page.locator('#event-repeat')).toHaveValue('none');
  await expect(page.locator('#event-repeat')).toHaveAccessibleDescription(/The post mentions a repeat, but Fathom couldn.t be sure of it/);
  await expect(line).toHaveCount(0);
  await page.getByText('Show the post').click();
  await expect(page.locator('details p', { hasText: 'Yoga every Tuesday, term time only' })).toBeVisible();
});

async function saveNew(page: Page, title: RegExp, first: boolean) {
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  // Fathom explains once, before the first save, who can see an event.
  if (first) await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
}
async function updateInstead(page: Page, title: string) {
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  const before = page.getByRole('button', { name: `Update ${title}` });
  await expect(before).toBeVisible();
  return before;
}
/** What was stored, read back in the event's own form. */
async function openStored(page: Page) {
  await page.locator('main a.button[href*="/edit"]').first().click();
  await expect(page.locator('#event-summary')).toBeVisible();
}

test('updating a saved event instead keeps the answer about a repeat, and never changes a series', async ({ page }) => {
  await firstRun(page, { name: 'Rae' });
  const line = page.locator('#repeat-offer');
  const stated = (name: string) => `${name}\nEvery Tuesday from 5 January 2027 7pm`;
  for (const name of ['Swim', 'Band', 'Judo', 'Yoga']) {
    await nav(page, '/');
    await reviewPost(page, `${name}\n5 January 2027 7pm`);
    await saveNew(page, new RegExp(`^${name}`), name === 'Swim');
  }

  // Said yes to, also after Fathom has already asked which event is meant.
  await nav(page, '/');
  await reviewPost(page, stated('Swim'));
  const swim = await updateInstead(page, 'Swim');
  await page.getByRole('button', { name: 'Repeat it' }).click();
  await swim.click();
  await expect(page.locator('#event-repeat')).toHaveValue('WEEKLY');
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.locator('dt', { hasText: 'Repeat' })).toBeVisible();
  await openStored(page);
  await expect(page.locator('#event-repeat')).toHaveValue('WEEKLY');
  await expect(page.getByLabel('Tue', { exact: true })).toBeChecked();

  // Not answered: asked again, and set only by the answer.
  await nav(page, '/');
  await reviewPost(page, stated('Band'));
  await (await updateInstead(page, 'Band')).click();
  await expect(line).toContainText('every Tuesday, with no end date.');
  await expect(page.locator('#event-repeat')).toHaveValue('none');
  await page.getByRole('button', { name: 'Repeat it' }).click();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.locator('dt', { hasText: 'Repeat' })).toBeVisible();

  // "Just this once" is an answer too: not asked again.
  await nav(page, '/');
  await reviewPost(page, stated('Judo'));
  await page.getByRole('button', { name: 'Just this once' }).click();
  await (await updateInstead(page, 'Judo')).click();
  await expect(page.locator('#event-summary')).toHaveValue('Judo');
  await expect(line).toHaveCount(0);
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Judo' })).toBeVisible();
  await expect(page.locator('dt', { hasText: 'Repeat' })).toHaveCount(0);

  // A note about a repeat in doubt stays.
  await nav(page, '/');
  await reviewPost(page, 'Yoga\nEvery Tuesday, term time only, from 5 January 2027 7pm');
  await expect(page.locator('#event-repeat-unread')).toBeVisible();
  await (await updateInstead(page, 'Yoga')).click();
  await expect(page.locator('#event-repeat-unread')).toBeVisible();
  await expect(page.getByText('Show the post')).toBeVisible();

  // A series keeps the repeat it has.
  await nav(page, '/');
  await reviewPost(page, 'Swim\nEvery other Tuesday from 5 January 2027 7pm');
  await page.getByRole('button', { name: 'Repeat it' }).click();
  await (await updateInstead(page, 'Swim')).click();
  await expect(line).toHaveCount(0);
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.locator('dt', { hasText: 'Repeat' })).toBeVisible();
  // The series itself, not the one date that was changed.
  await page.getByRole('link', { name: 'Change them all', exact: true }).click();
  await expect(page.locator('#event-repeat')).toHaveValue('WEEKLY');
  await expect(page.locator('#event-interval')).toHaveValue('1');
});

test('the question about a repeat goes once the repeat is set by hand, and gives way to the note on a date it does not fit', async ({ page }) => {
  await firstRun(page, { name: 'Rae' });
  const line = page.locator('#repeat-offer');
  const save = page.getByRole('button', { name: 'Save event', exact: true });
  await reviewPost(page, 'Football every Tuesday from 5 January 2027, 7pm');
  await expect(line).toContainText('every Tuesday');
  await page.locator('#event-repeat').selectOption('DAILY');
  await expect(line).toBeHidden();
  await expect(page.getByRole('group', { name: /This looks like it repeats/ })).toHaveCount(0);
  await expect(save).not.toHaveAttribute('aria-describedby');
  await expect(page.getByText('Show the post')).toBeVisible();
  await page.locator('#event-repeat').selectOption('none');
  await expect(line).toContainText('every Tuesday');
  await expect(save).toHaveAttribute('aria-describedby', 'repeat-offer');

  // A Wednesday is not a Tuesday.
  await page.locator('#event-start-date').fill('2027-01-06');
  await expect(line).toHaveCount(0);
  await expect(page.locator('#event-repeat-unread')).toBeVisible();
  await expect(save).not.toHaveAttribute('aria-describedby');
  await expect(page.getByText('Show the post')).toHaveCount(1);
  await page.locator('#event-start-date').fill('2027-01-12');
  await expect(line).toContainText('every Tuesday');
  await expect(page.locator('#event-repeat-unread')).toHaveCount(0);

  // Past the last date.
  await nav(page, '/');
  await reviewPost(page, 'Yoga every Tuesday from 5 January 2027 to 9 February 2027, 6pm');
  await page.locator('#event-start-date').fill('2027-02-16');
  await expect(line).toHaveCount(0);
  await expect(page.locator('#event-repeat-unread')).toBeVisible();
});

test('a repeat a model reads from a text that leaves it in doubt gets the note, not the question', async ({ page }) => {
  const events = [{ title: 'Poster club', start: '2026-12-04T14:00', end: null, all_day: false, place: null, link: null, repeat: 'FREQ=WEEKLY', notes: null }];
  const server = createServer(selfSignedTls(), async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.endsWith('/models')) { res.end(JSON.stringify({ data: [{ id: 'hosted-one', architecture: { input_modalities: ['text', 'image'] } }] })); return; }
    req.resume();
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ events }) } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await firstRun(page, { name: 'Rae' });
    await nav(page, '/settings');
    await page.locator('a[href="/settings/models"]').click();
    await page.getByRole('button', { name: 'Add connection' }).click();
    await page.getByLabel('Connection name').fill('Studio');
    await page.getByLabel('Provider', { exact: true }).selectOption('custom');
    await page.getByLabel('Model API address').fill(`https://localhost:${(server.address() as AddressInfo).port}/hosted`);
    await page.getByLabel('This server requires a bearer token').check();
    await page.getByLabel('API key or token').fill('fixture-account');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Find models on Studio' }).click();
    await page.getByLabel('Models on Studio', { exact: true }).selectOption('0');
    await page.getByLabel('Use this as').selectOption('primary');
    await page.getByRole('button', { name: 'Use model', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
    await openCapture(page);
    await page.getByLabel('Paste a post or link').fill('Poster club every Friday, term time only, 4 December 2026 2pm');
    await page.getByRole('button', { name: 'Read with hosted-one' }).click();
    await expect(page.locator('#event-summary')).toHaveValue('Poster club');
    await expect(page.locator('#event-repeat-unread')).toBeVisible();
    await expect(page.locator('#repeat-offer')).toHaveCount(0);
    await expect(page.locator('#event-repeat')).toHaveValue('none');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('one-off import offers to update a matching event and preserves its identity', async ({ page }) => {
  await firstRun(page, { name: 'Rae' });
  const source = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'SUMMARY:Art club',
    'DTSTART:20261204T140000Z',
    'DTEND:20261204T150000Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  async function importFile(text: string) {
    await openCapture(page);
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'club.ics', mimeType: 'text/calendar', buffer: Buffer.from(text) });
    await expect(page.locator('#event-summary')).toHaveValue('Art club');
  }
  await importFile(source);
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Art club' })).toBeVisible();
  const original = page.url();
  await importFile(source.replace('END:VEVENT', 'LOCATION:Studio 4\r\nEND:VEVENT'));
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('button', { name: 'Update Art club' }).click();
  await expect(page.locator('#event-location')).toHaveValue('Studio 4');
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page).toHaveURL(original);
  await expect(page.getByText('Studio 4', { exact: true })).toBeVisible();
  await importFile(source);
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('button', { name: 'Keep both events' }).click();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Art club' })).toBeVisible();
  expect(page.url()).not.toBe(original);
});

test('a tapped page supplies text without requesting images or following links', async ({ page }) => {
  const requests: string[] = [];
  const server = createServer(selfSignedTls(), (request, response) => {
    requests.push(request.url ?? '');
    response.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
    response.end('<h1>Design club</h1><p>4 December 2026 at 3pm</p><p>Page-only reference 7361</p><img src="/photo"><a href="/more">More</a>');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const url = 'https://localhost:' + (server.address() as AddressInfo).port + '/post';
    await firstRun(page, { name: 'Rae' });
    await openCapture(page);
    await page.getByLabel('Paste a post or link').fill(url);
    await expect(page.getByRole('button', { name: 'Read this page' })).toBeVisible();
    expect(requests).toEqual([]);
    await page.getByRole('button', { name: 'Read this page' }).click();
    await expect(page.getByLabel('Paste a post or link')).toHaveValue(/Design club/);
    await page.getByRole('button', { name: 'Review event' }).click();
    await expect(page.locator('#event-summary')).toHaveValue('Design club');
    await expect(page.locator('#event-start-time')).toHaveValue('15:00');
    await page.getByLabel('Keep the original', { exact: false }).check();
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('link', { name: 'Original event post or poster' }).click();
    await expect(page.locator('main')).toContainText(url);
    await expect(page.locator('main')).not.toContainText('Page-only reference 7361');
    expect(requests).toEqual(['/post']);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a dropped poster can be read beside the form and kept with the saved event', async ({ page }) => {
  await firstRun(page, { name: 'Rae' });
  await openCapture(page);
  const dropTarget = page.getByLabel('Paste a post or link');
  await expect(dropTarget).toBeVisible();
  await dropTarget.evaluate(
    (target, bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], 'poster.png', { type: 'image/png' }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    },
    Array.from(png(80, 64)),
  );
  await page.getByRole('button', { name: 'Review event' }).click();
  const poster = page.getByRole('img', { name: 'Poster for this event' });
  await expect(poster).toBeVisible();
  await expect(page.locator('#event-summary')).toBeEmpty();
  await page.locator('#event-summary').fill('Poster workshop');
  await page.locator('#event-start-date').fill('2026-12-04');
  await page.getByLabel('All-day event', { exact: true }).check();
  await page.getByLabel('Keep the original', { exact: false }).check();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('link', { name: 'Original event post or poster' }).click();
  await expect
    .poll(() =>
      page
        .locator('main img')
        .evaluateAll((images) => images.some((img) => img instanceof HTMLImageElement && img.naturalWidth > 0)),
    )
    .toBe(true);
});

test('poster consent, a named fallback and reconnecting an encrypted backup on a new device', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  const calls: { path: string; model: string; body: string }[] = [];
  const events = [
    {
      title: 'Poster club',
      start: '2026-12-04T14:00',
      end: null,
      all_day: false,
      place: 'Library',
      link: null,
      repeat: null,
      notes: null,
    },
  ];
  let installed = true, garbled = false;
  const server = createServer(selfSignedTls(), async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const local = req.url?.startsWith('/device/');
    if (!local && req.headers.authorization !== 'Bearer fixture-account') {
      res.writeHead(401).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.endsWith('/models')) {
      const names = local ? (installed ? ['installed-reader'] : []) : ['hosted-one', 'hosted-two'];
      res.end(
        JSON.stringify({ data: names.map((id) => ({ id, architecture: { input_modalities: ['text', 'image'] } })) }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    calls.push({ path: req.url!, model: JSON.parse(body).model, body });
    if (local && garbled) {
      res.end(JSON.stringify({ choices: [{ message: { content: 'It looks like a club on Friday.' } }] }));
      return;
    }
    if (local) {
      res.writeHead(503).end();
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ events }) } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'https://localhost:' + (server.address() as AddressInfo).port;
  async function models(p: Page) {
    await nav(p, '/settings');
    await p.locator('a[href="/settings/models"]').click();
  }
  async function add(local: boolean) {
    await page.getByRole('button', { name: 'Add connection' }).click();
    await page.getByLabel('Connection name').fill(local ? 'Pocket' : 'Studio');
    if (local) {
      await page.getByLabel('Where the model runs').selectOption('device');
      await page.getByLabel('On-device runtime').selectOption('llama-cpp');
    } else await page.getByLabel('Provider', { exact: true }).selectOption('custom');
    await page.getByLabel('Model API address').fill(base + (local ? '/device' : '/hosted'));
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    if (!local) {
      await page.getByLabel('This server requires a bearer token').check();
      const key = page.getByLabel('API key or token');
      await expect(key).toHaveAttribute('type', 'password');
      await key.fill('fixture-account');
    }
    await page.getByRole('button', { name: 'Save', exact: true }).click();
  }
  async function assign(name: string, index: string, slot: string) {
    await page.getByRole('button', { name: 'Find models on ' + name }).click();
    await page.getByLabel('Models on ' + name, { exact: true }).selectOption(index);
    await page.getByLabel('Use this as').selectOption(slot);
    await page.getByRole('button', { name: 'Use model', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  }
  try {
    await firstRun(page, { name: 'Fixture guardian' });
    await models(page);
    await add(false);
    await assign('Studio', '0', 'primary');
    await assign('Studio', '1', 'fallback');
    await expect(page.getByText(/Studio · hosted-one · Cloud/).first()).toBeVisible();
    await add(true);
    await assign('Pocket', '0', 'primary');
    await openCapture(page);
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({ name: 'private-source.png', mimeType: 'image/png', buffer: png(80, 64) });
    const primary = page.getByRole('button', { name: 'Read with installed-reader' });
    await expect(primary).toBeVisible();
    expect(calls).toEqual([]);
    await primary.click();
    const fallback = page.getByRole('button', { name: 'Use fallback hosted-two for this poster' });
    await expect(fallback).toBeVisible();
    expect(calls.map((c) => c.model)).toEqual(['installed-reader']);
    await expect(page.getByRole('img', { name: 'Poster for this event' })).toBeVisible();
    await expect(page.getByText(/Studio · hosted-two · Cloud/)).toBeVisible();
    await fallback.click();
    await expect(page.locator('#event-summary')).toHaveValue('Poster club');
    await expect(page.locator('#event-start-time')).toHaveValue('14:00');
    expect(calls.map((c) => c.model)).toEqual(['installed-reader', 'hosted-two']);
    for (const { body } of calls) {
      expect(body).toContain('data:image/jpeg;base64,');
      expect(body).not.toMatch(/fixture-account|private-source|Fixture guardian/);
    }
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Poster club' })).toBeVisible();

    await openCapture(page);
    const announcement = 'Bring a book to the library on Friday.';
    await page.getByLabel('Paste a post or link').fill(announcement);
    await expect(page.getByRole('heading', { name: 'Read post with AI' })).toBeVisible();
    expect(calls).toHaveLength(2);
    // This time it answers, but not in the form asked for: that is dropped without a word (spec 12 §4), and the other model is offered all the same.
    garbled = true;
    await page.getByRole('button', { name: 'Read with installed-reader' }).click();
    const postFallback = page.getByRole('button', { name: 'Use fallback hosted-two for this post' });
    await expect(postFallback).toBeVisible();
    await expect(page.getByText('The model could not read the post.', { exact: false })).toHaveCount(0);
    expect(calls).toHaveLength(3);
    await expect(page.getByLabel('Paste a post or link')).toHaveValue(announcement);
    await postFallback.click();
    await expect(page.locator('#event-summary')).toHaveValue('Poster club');
    expect(calls.slice(2).map((c) => c.model)).toEqual(['installed-reader', 'hosted-two']);
    for (const call of calls.slice(2)) {
      const body = JSON.parse(call.body);
      expect(JSON.parse(body.messages[1].content).source).toBe(announcement);
      expect(call.body).not.toMatch(/data:image|Fixture guardian|fixture-account/);
    }
    const file = await exportToFile(page, tempDir('poster-models'));
    installed = false;
    const fresh = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
    try {
      const other = await fresh.newPage();
      await restoreFile(other, file);
      await models(other);
      await expect(other.getByText(/Pocket · installed-reader · This device/)).toBeVisible();
      await expect(other.getByText(/Studio · hosted-two · Cloud/)).toBeVisible();
      await expect(other.getByText(/Reconnect this model on this device/)).toHaveCount(2);
      await other.getByRole('button', { name: 'Find models on Pocket' }).click();
      await expect(other.getByText('This connection returned no available models.')).toBeVisible();
      await other.getByRole('button', { name: 'Find models on Studio' }).click();
      await expect(other.getByLabel('Models on Studio')).toContainText('hosted-two');
      expect(calls).toHaveLength(4);
    } finally {
      await fresh.close();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a supported system text reader works offline and leaves audience and saving to the guardian', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    let card = '';
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (/^\d{4}$/.test(text)) card = text;
      return draw.call(this, text, x, y, maxWidth);
    };
    Object.defineProperty(window, 'TextDetector', {
      value: class {
        async detect(image: ImageBitmap) {
          return [{ rawValue: image.width === 320 ? card : 'Craft club\n4 December 2026 2pm to 3pm\nWhere: Studio' }];
        }
      },
    });
  });
  await firstRun(page, { name: 'Rae' });
  await nav(page, '/settings');
  await page.locator('a[href="/settings/models"]').click();
  await page.getByRole('button', { name: 'Add connection' }).click();
  await page.getByLabel('Connection name').fill('Offline reader');
  await page.getByLabel('Where the model runs').selectOption('device');
  await page.getByLabel('On-device runtime').selectOption('system-ocr');
  await expect(page.getByLabel('Model API address')).toHaveCount(0);
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Find models on Offline reader' }).click();
  await page.getByLabel('Models on Offline reader').selectOption('0');
  await page.getByRole('button', { name: 'Use model', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await openCapture(page);
  await page
    .locator('input[type=file]')
    .first()
    .setInputFiles({ name: 'craft.png', mimeType: 'image/png', buffer: png(80, 64) });
  await expect(page.getByText(/This device · built-in text recognition/)).toBeVisible();
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Read with system-ocr' }).click();
  await expect(page.locator('#event-summary')).toHaveValue('Craft club');
  await expect(page.locator('#event-location')).toHaveValue('Studio');
  await expect(page.getByRole('button', { name: 'Save event', exact: true })).toBeVisible();
  await context.setOffline(false);
});
