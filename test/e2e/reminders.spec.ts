import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { handOver, addChildWithProfile, firstRun, nav } from './helpers';

// The headless shell reports Notification.permission as denied even after a CDP grant.
// Full Chromium's new headless mode exercises the real native Notifications API.
test.use({ channel: 'chromium' });

async function openReminders(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/reminders"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Reminders', exact: true })).toBeVisible();
  await expect(page.locator('#reminder-lead')).toBeEnabled();
}

const enableLabel = 'Enable reminders and allow notifications';
const on = 'Reminders are on for this profile.';
const off = 'Reminders are off for this profile.';

test('browser permission alone does not opt in; explicit own consent and default time persist through reopen and can be disabled', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await firstRun(page, { name: 'Rowan' });
  await openReminders(page);
  expect(await page.evaluate(() => Notification.permission)).toBe('granted');
  await expect(page.getByText(off, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: enableLabel, exact: true })).toBeEnabled();
  await expect(page.getByText(/this tab is visible/)).toBeVisible();
  await expect(page.getByText(/Notifications can show event and task titles/)).toBeVisible();
  await expect(page.locator('#reminder-lead')).toHaveValue('60');
  await page.locator('#reminder-lead').selectOption('15');
  await expect(page.locator('#reminder-lead')).toBeEnabled();
  await page.getByRole('button', { name: enableLabel, exact: true }).click();
  await expect(page.getByText(on, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn reminders off', exact: true })).toBeEnabled();
  await page.reload();
  await expect(page.getByText(on, { exact: true })).toBeVisible();
  await expect(page.locator('#reminder-lead')).toHaveValue('15');
  await page.getByRole('button', { name: 'Turn reminders off', exact: true }).click();
  await expect(page.getByText(off, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(off, { exact: true })).toBeVisible();
  await expect(page.locator('#reminder-lead')).toHaveValue('15');
  // Disabling local reminders does not revoke or confuse the browser's origin permission.
  expect(await page.evaluate(() => Notification.permission)).toBe('granted');
});

test('a child has their own default-off reminder consent and default time despite a guardian opting in on the same browser', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await openReminders(page);
  await page.locator('#reminder-lead').selectOption('15');
  await expect(page.locator('#reminder-lead')).toBeEnabled();
  await page.getByRole('button', { name: enableLabel, exact: true }).click();
  await expect(page.getByText(on, { exact: true })).toBeVisible();
  await handOver(page);
  await page.getByRole('button', { name: /^Sam/ }).click();
  await expect(page.getByRole('button', { name: /^Sam\. Choose whose space to show/ })).toBeVisible();
  await openReminders(page);
  await expect(page.getByText(off, { exact: true })).toBeVisible();
  await expect(page.locator('#reminder-lead')).toHaveValue('60');
  await expect(page.getByRole('button', { name: enableLabel, exact: true })).toBeEnabled();
  await page.getByRole('button', { name: enableLabel, exact: true }).click();
  await expect(page.getByText(on, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Turn reminders off', exact: true }).click();
  await expect(page.getByText(off, { exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});
