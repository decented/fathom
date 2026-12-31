import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { firstRun } from './helpers';
import { buildAndroidPage, phone, withPhone } from './fixtures/android-page';
import { appOriginUse, createAppOrigin } from './fixtures/app-origin';
import { selfSignedTls } from './fixtures/tls';

// Something shared to the Android app, on the real capture screen. What takes the focus and what is announced is the page's own doing, so a browser can show it; the phone's side is stood in for.
test.use({
  ...appOriginUse,
  baseURL: async ({}, use) => {
    test.setTimeout(600_000); // the first to ask makes the build
    const host = await createAppOrigin({ tls: selfSignedTls(), root: buildAndroidPage() });
    try { await use(host.origin); } finally { await host.close(); }
  },
});

const ICS = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'SUMMARY:Art club', 'DTSTART:20261204T140000Z', 'DTEND:20261204T150000Z', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
const said = (page: Page) => page.getByTestId('share-said');

/** Opens a shared item and leaves it on its way. The line that will say what happened is on the page, empty, before there is anything to say. */
async function opening(page: Page) {
  await phone.share(page);
  await page.getByRole('button', { name: 'Review shared calendar item' }).click();
  const waiting = page.getByRole('heading', { name: 'Opening what you shared…' });
  await expect(waiting).toBeFocused();
  await expect(said(page)).toHaveRole('status');
  await expect(said(page)).toHaveText('');
  await said(page).evaluate((line) => { line.setAttribute('data-kept', 'yes'); });
}

test('focus goes on to what a share brought, or back to the capture screen, and what happened is said once', async ({ page }) => {
  await withPhone(page);
  await firstRun(page, { name: 'Rae' });

  await opening(page);
  await phone.give(page, { mime: 'text/plain', text: 'Football every Saturday at 10am' });
  await expect(page.getByRole('heading', { name: 'From a post or poster' })).toBeFocused();
  await expect(page.getByLabel('Paste a post or link')).toHaveValue('Football every Saturday at 10am');
  await expect(said(page)).toHaveText('What you shared is here. Check it below.');
  await expect(said(page)).toHaveAttribute('data-kept', 'yes');

  // Nothing else begins while a share is on its way: a paste is not taken, and stopping leaves what was here.
  await opening(page);
  await page.evaluate(() => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'Something else');
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await page.getByRole('button', { name: 'Stop waiting' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'From a post or poster' })).toBeFocused();
  await expect(page.getByLabel('Paste a post or link')).toHaveValue('Football every Saturday at 10am');

  await opening(page);
  await phone.give(page, { mime: 'application/ics', bytes: Buffer.from(ICS).toString('base64') });
  await expect(page.getByRole('heading', { name: 'New event', exact: true })).toBeFocused();
  await expect(page.locator('#event-summary')).toHaveValue('Art club');
  await expect(said(page)).toHaveText('What you shared is here. Check it below.');

  await opening(page);
  await page.getByRole('button', { name: 'Stop waiting' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'New event', exact: true })).toBeFocused();
  await expect(said(page)).toHaveText(/^Stopped waiting\./);
  await expect(said(page)).toHaveAttribute('data-kept', 'yes');
  // What arrives after that is not taken, and says nothing more.
  await phone.give(page, { mime: 'text/plain', text: 'late' });
  await expect(page.locator('#event-summary')).toHaveValue('Art club');

  await opening(page);
  await phone.fail(page);
  await expect(page.getByRole('heading', { name: 'New event', exact: true })).toBeFocused();
  await expect(page.getByRole('alert')).toHaveText(/^This file could not be read\./);
  await expect(said(page)).toHaveText('');

  // Nor is it said once the alert goes, when what was shared came but could not be read and the person starts on a post of their own.
  await opening(page);
  await phone.give(page, { mime: 'application/ics', bytes: Buffer.from('BEGIN:VCALENDAR').toString('base64') });
  await expect(page.getByRole('heading', { name: 'From a post or poster' })).toBeFocused();
  await expect(page.getByRole('alert')).toHaveText(/^This file could not be read\./);
  await page.getByLabel('Paste a post or link').fill('Chess every Friday 6pm');
  await page.getByRole('button', { name: 'Review event' }).click();
  await expect(page.locator('#event-summary')).toHaveValue('Chess every Friday 6pm');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(said(page)).toHaveText('');
});
