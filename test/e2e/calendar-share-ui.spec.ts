import type { Page } from '@playwright/test';
import { parsePcalLink } from '../../src/lib/core/calendar/pcal-link';
import { expect, test } from './base';
import { addChildWithProfile, firstRun, nav } from './helpers';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { createRelay, type RelayFixture } from './fixtures/relay';
import { selfSignedTls } from './fixtures/tls';

// Spec 09 B.2, B.5 to B.7, the Share screens (docs/cal-private-calendars.md, "The Share screen"). A guardian with a child, Sam, makes a named calendar. In mode 1 Share is
// disabled with the words of B.2. The family then turns on sync with two fixture relays, and Share is open: the relays are listed, the code and its QR are shown, the code is copied,
// the real publisher sends to a fixture relay (the status says when), a new code is made after its confirmation, and sharing is stopped after its confirmation. An event that names
// Sam, saved into the shared calendar, warns first (Edit, or Save anyway).
const tls = selfSignedTls();
test.use({
  ...appOriginUse,
  timezoneId: 'Europe/London',
  permissions: ['clipboard-read', 'clipboard-write'],
  baseURL: async ({}, use) => {
    const host = await createAppOrigin({ tls });
    try { await use(host.origin); } finally { await host.close(); }
  },
});
test.setTimeout(600_000);

const DATE = '2026-12-20';
const SLOW = { timeout: 90_000 };
// The calendar socket shares the pool's four sockets with the family's device sockets and the identity socket, so a send waits its turn and backs off (5 s, 30 s, 2 minutes).
const TURN = { timeout: 240_000 };

async function openCalendars(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.getByRole('link', { name: /^Calendars/ }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Calendars', exact: true })).toBeVisible();
}
async function makeCalendar(page: Page, name: string): Promise<void> {
  await openCalendars(page);
  await page.locator('#calendar-name').fill(name);
  await page.getByRole('button', { name: 'Create calendar', exact: true }).click();
  // The first calendar sets up its audience, as the first event does.
  const dialog = page.getByRole('dialog');
  await expect(async () => {
    if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Create audience', exact: true }).click({ timeout: 2_000 });
    await expect(page.getByText('Calendar created.', { exact: true })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 60_000, intervals: [500, 1000] });
}
async function turnOnSync(page: Page, relays: RelayFixture[]): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/storage"]').first().click();
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  await page.getByRole('textbox', { name: 'Relays', exact: true }).fill(relays.map((r) => r.endpoint).join('\n'));
  await page.getByRole('textbox', { name: 'Media servers', exact: true }).fill('');
  await page.getByRole('button', { name: 'Review change' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(page.getByRole('button', { name: 'Change servers' })).toBeVisible(SLOW);
}
async function openCalendarScreen(page: Page): Promise<void> {
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
  await page.locator('#calendar-date').fill(DATE);
  await expect(page).toHaveURL(new RegExp(`date=${DATE}`));
}
/** A new event on DATE in the named calendar, up to the press of Save. */
async function fillEvent(page: Page, summary: string, calendar: string): Promise<void> {
  await openCalendarScreen(page);
  await page.getByRole('link', { name: 'New event', exact: true }).click();
  await page.locator('#event-summary').fill(summary);
  await page.locator('#event-start-time').fill('16:00');
  await page.locator('#event-zone').fill('Europe/London');
  await page.locator('#event-calendar').selectOption({ label: calendar });
}

test('share a named calendar from Settings: the code and its QR, copy, a new code and stop sharing, each after its confirmation; an event naming a child warns on save', async ({ page }) => {
  const relays = [await createRelay({ tls, auth: { kinds: [] } }), await createRelay({ tls, auth: { kinds: [] } })];
  try {
    await firstRun(page, { name: 'Rowan', family: true });
    await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
    await makeCalendar(page, 'Swimming');

    // Mode 1: Share is disabled, with B.2's words.
    const row = page.locator('li.named').filter({ hasText: 'Swimming' });
    await expect(row.getByRole('button', { name: 'Share', exact: true })).toBeDisabled();
    await expect(row.getByText('Sharing needs sync with relays. Turn on sync in Settings, Sync.', { exact: true })).toBeVisible();

    // Mode 2: the Share screen lists the family's relays, all ticked (there are two), at least one stays ticked, and a host that is not suggested is named.
    await turnOnSync(page, relays);
    await openCalendars(page);
    await row.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Share Swimming', exact: true })).toBeVisible();
    await expect(page).toHaveTitle('Share a calendar');
    const boxes = page.getByRole('checkbox');
    await expect(boxes).toHaveCount(2);
    await expect(boxes.nth(0)).toBeChecked();
    await expect(boxes.nth(1)).toBeChecked();
    for (const relay of relays) await expect(page.getByText(`People with the link will connect to ${new URL(relay.endpoint).host}.`, { exact: true })).toBeVisible();
    await boxes.nth(1).uncheck();
    await expect(boxes.nth(0)).toBeDisabled();
    await boxes.nth(1).check();

    // Share: the words of B.5, the code, a QR, and a copy button.
    await page.getByRole('button', { name: 'Share this calendar', exact: true }).click();
    await expect(page.getByText("Anyone with this code can see the events in Swimming. Share it only with people you'd tell in person. The events are encrypted on the relays: only people with the code can read them.", { exact: true })).toBeVisible(SLOW);
    const code = page.getByLabel('Code to share');
    const first = await code.inputValue();
    expect(first.startsWith('fathom-calendar:')).toBe(true);
    const link = parsePcalLink(first);
    expect(link).toMatchObject({ ok: true, link: { n: 1 } });
    expect(link.ok && [...link.link.relays].sort()).toEqual(relays.map((r) => r.endpoint).sort());
    await expect(page.getByRole('img', { name: "QR code of the shared calendar's code" })).toBeVisible();
    await page.getByRole('button', { name: 'Copy code', exact: true }).click();
    await expect(page.getByText('Code copied.', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(first);
    await expect(page.getByText('Changes reach people with the link when ', { exact: false })).toBeVisible();

    // The publisher on this device sends over the calendar socket to the chosen relays, and the status says so.
    await expect(page.getByText(/^Last sent /)).toBeVisible(TURN);
    expect(relays.some((relay) => relay.events().some((event) => event.kind === 30872))).toBe(true);
    expect(relays.some((relay) => relay.received.some((frame) => frame.startsWith('["AUTH"')))).toBe(false);

    // A new code asks first; cancelling changes nothing; confirming makes epoch 2 and a different code.
    await page.getByRole('button', { name: 'Make a new code', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText("People with the old code keep what they've already seen, but won't get anything new. They can still tell that the calendar changes.");
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await code.inputValue()).toBe(first);
    await page.getByRole('button', { name: 'Make a new code', exact: true }).click();
    await dialog.getByRole('button', { name: 'Make new code', exact: true }).click();
    await expect(page.getByText('New code made. Give it to the people who should keep following.', { exact: true })).toBeVisible();
    await expect(code).not.toHaveValue(first);
    expect(parsePcalLink(await code.inputValue())).toMatchObject({ ok: true, link: { n: 2 } });

    // An event that names Sam, saved into the shared calendar: a warning first. Edit leaves the form as it was; Save anyway saves.
    await fillEvent(page, "Sam's swim lesson", 'Swimming');
    await expect(page.getByText('This calendar is shared by link outside the family.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    const warning = page.getByRole('dialog');
    await expect(warning).toContainText('Anyone the code is passed to can see this, and it names Sam.');
    await warning.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('#event-summary')).toHaveValue("Sam's swim lesson");
    await page.locator('#event-summary').fill('Swim lesson');
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await expect(page).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
    await openCalendarScreen(page);
    await page.getByRole('link', { name: 'New event', exact: true }).click();
    await page.locator('#event-summary').fill('Gala for Sam');
    await page.locator('#event-start-time').fill('17:00');
    await page.locator('#event-zone').fill('Europe/London');
    await page.locator('#event-calendar').selectOption({ label: 'Swimming' });
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('it names Sam.');
    await page.getByRole('dialog').getByRole('button', { name: 'Save anyway', exact: true }).click();
    await expect(page).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Gala for Sam', exact: true })).toBeVisible();

    // Stop sharing asks first, then says what Fathom has asked the relays to do.
    await openCalendars(page);
    await page.locator('li.named').filter({ hasText: 'Swimming' }).getByRole('button', { name: 'Share', exact: true }).click();
    await page.getByRole('button', { name: 'Stop sharing', exact: true }).click();
    await expect(dialog).toContainText('Stop sharing Swimming?');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByLabel('Code to share')).toBeVisible();
    await page.getByRole('button', { name: 'Stop sharing', exact: true }).click();
    await dialog.getByRole('button', { name: 'Stop sharing', exact: true }).click();
    await expect(page.getByText('Fathom has asked the relays to delete the shared copies. People who already saw the events may still have them.', { exact: true }).first()).toBeVisible();
    await expect(page.getByLabel('Code to share')).toHaveCount(0);
    // Its stopped meta and the kind 5 go to the relays.
    await expect.poll(() => relays.some((relay) => relay.events().some((event) => event.kind === 5)), SLOW).toBe(true);
    // The calendar is shareable again as a new share.
    await expect(page.getByRole('button', { name: 'Share this calendar', exact: true })).toBeVisible();
  } finally {
    for (const relay of relays) await relay.close().catch(() => undefined);
  }
});
