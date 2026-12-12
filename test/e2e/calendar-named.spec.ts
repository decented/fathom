import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { firstRun, nav } from './helpers';

// Named calendars (spec 09 §14, docs/cal-named-calendars.md): make one in Settings, put an event in it, hide and show its layer, rename it, and see a delete refused while it has events.
const DATE = '2026-10-20';

async function openCalendar(page: Page): Promise<void> {
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
  await page.locator('#calendar-date').fill(DATE);
  await expect(page).toHaveURL(new RegExp(`date=${DATE}`));
}
const rowsOn = (page: Page, date: string) => page.locator('li.day').filter({ has: page.locator(`h3 time[datetime="${date}"]`) }).locator('ul.rows');
async function openCalendars(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.getByRole('link', { name: /^Calendars/ }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Calendars', exact: true })).toBeVisible();
}

test('make a named calendar, add an event to it, hide and show its layer, rename it, and be refused deleting it while it has events', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });

  // Make the calendar. The first one sets up the calendar audience, as the first event does.
  await openCalendars(page);
  await page.locator('#calendar-name').fill('Swimming');
  await page.getByRole('button', { name: 'Create calendar', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Set up your calendar', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Create audience', exact: true }).click();
  await expect(page.getByText('Calendar created.', { exact: true })).toBeVisible();
  const row = page.locator('li.named').filter({ hasText: 'Swimming' });
  await expect(row).toBeVisible();
  // Sync is off (mode 1), so Share is shown disabled with B.2's words (the Share screens are test/e2e/calendar-share-ui.spec.ts).
  await expect(row.getByRole('button', { name: 'Share', exact: true })).toBeDisabled();
  await expect(row.getByText('Sharing needs sync with relays. Turn on sync in Settings, Sync.', { exact: true })).toBeVisible();

  // An event in it: a new event starts in Family, and choosing the calendar moves it.
  await openCalendar(page);
  await page.getByRole('link', { name: 'New event', exact: true }).click();
  await page.locator('#event-summary').fill('Swim lesson');
  await page.locator('#event-start-time').fill('16:00');
  await page.locator('#event-zone').fill('Europe/London');
  await expect(page.locator('#event-calendar')).toHaveValue('');
  await expect(page.locator('#event-calendar option')).toHaveText(['Family', 'Swimming']);
  await page.locator('#event-calendar').selectOption({ label: 'Swimming' });
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Swim lesson', exact: true })).toBeVisible();
  await expect(page.locator('dl').filter({ hasText: 'Calendar' }).getByText('Swimming', { exact: true })).toBeVisible();

  // The row carries the calendar's name; its layer hides and shows it.
  await openCalendar(page);
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Swim lesson/ })).toContainText('Swimming');
  const layer = page.getByRole('checkbox', { name: 'Show Swimming', exact: true });
  await expect(layer).toBeChecked();
  await layer.uncheck();
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Swim lesson/ })).toHaveCount(0);
  // Hiding a layer changes only the display. Explain that before the export.
  await expect(page.getByRole('button', { name: 'Export this view' })).toHaveAccessibleDescription(/includes events from calendars/);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export this view', exact: true }).click()]);
  const stream = await download.createReadStream();
  const parts: Buffer[] = [];
  for await (const part of stream!) parts.push(Buffer.from(part));
  expect(Buffer.concat(parts).toString('utf8')).toContain('SUMMARY:Swim lesson');
  // An unavailable preference must not expose the hidden row or enable an export without the warning.
  await page.addInitScript(() => {
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      if (this.name === 'settings' && typeof key === 'string' && key.startsWith('calendar-layers:')) {
        IDBObjectStore.prototype.get = get;
        throw new DOMException('Read unavailable', 'UnknownError');
      }
      return get.call(this, key);
    };
  });
  await page.reload();
  await expect(page.getByRole('alert').filter({ hasText: /load your calendar choices/ })).toBeVisible();
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Swim lesson/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Export this view' })).toBeDisabled();
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Export this view' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Export this view' })).toHaveAccessibleDescription(/includes events from calendars/);
  await expect(page.getByRole('checkbox', { name: 'Show Swimming', exact: true })).not.toBeChecked();
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Swim lesson/ })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Show Swimming', exact: true }).check();
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Swim lesson/ })).toBeVisible();

  // Rename it: the layer and the row follow.
  await openCalendars(page);
  await page.locator('li.named').filter({ hasText: 'Swimming' }).getByRole('button', { name: 'Rename', exact: true }).click();
  await page.getByLabel('New name for Swimming').fill('Swim club');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Calendar renamed.', { exact: true })).toBeVisible();
  await expect(page.locator('li.named').filter({ hasText: 'Swim club' })).toBeVisible();
  await openCalendar(page);
  await expect(page.getByRole('checkbox', { name: 'Show Swim club', exact: true })).toBeChecked();
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Swim lesson/ })).toContainText('Swim club');

  // Delete is refused while an event is in it: no confirmation is offered and the calendar stays.
  await openCalendars(page);
  await page.locator('li.named').filter({ hasText: 'Swim club' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('This calendar still has events. Move them to another calendar or delete them first.');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('li.named').filter({ hasText: 'Swim club' })).toBeVisible();
});
