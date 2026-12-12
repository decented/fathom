import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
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

// Exercise one preference operation without affecting other settings, the vault or a second profile.
async function refuseNextWrite(page: Page): Promise<void> {
  await page.evaluate(() => {
    const store = IDBObjectStore.prototype;
    const put = store.put;
    store.put = function (value, key) {
      if (this.name === 'settings' && typeof key === 'string' && key.startsWith('notification-preferences:')) {
        store.put = put;
        throw new DOMException('No room', 'QuotaExceededError');
      }
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    };
  });
}

const paused = 'Reminders are paused. Allow notifications to receive them again.';
const turnOff = 'Turn reminders off';

test('an interrupted reminder read keeps the prior choice and lead time until a keyboard retry', async ({ context, page }) => {
  await context.grantPermissions(['notifications']);
  await firstRun(page, { name: 'Rowan' });
  await openReminders(page);
  const lead = page.locator('#reminder-lead');
  await lead.selectOption('15');
  await expect(lead).toBeEnabled();
  await page.getByRole('button', { name: enableLabel }).click();
  await expect(page.getByText(on)).toBeVisible();
  await page.addInitScript(() => {
    const store = IDBObjectStore.prototype;
    const get = store.get;
    store.get = function (key) {
      if (this.name === 'settings' && typeof key === 'string' && key.startsWith('notification-preferences:')) {
        store.get = get;
        throw new DOMException('Could not read this choice', 'UnknownError');
      }
      return get.call(this, key);
    };
  });
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Reminders', exact: true })).toBeVisible();
  await expect(page.getByText('Fathom couldn’t read your reminder settings. Reminders are paused.')).toBeVisible({ timeout: 5000 });
  await expect(page.getByText(off)).toHaveCount(0);
  await expect(page.getByRole('button', { name: enableLabel })).toHaveCount(0);
  await expect(lead).toBeDisabled();
  await expectNoSeriousViolations(page, 'Reminder settings after a failed read');
  const retry = page.getByRole('button', { name: 'Try loading reminder settings again' });
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText(on)).toBeVisible();
  await expect(lead).toBeEnabled();
  await expect(lead).toHaveValue('15');
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole('button', { name: turnOff })).toBeFocused();
});

test('a failed reminder opt-out stays paused and can be saved again without allowing notifications', async ({ context, page }) => {
  await context.grantPermissions(['notifications']);
  await firstRun(page, { name: 'Rowan' });
  await openReminders(page);
  await page.getByRole('button', { name: enableLabel }).click();
  await expect(page.getByText(on)).toBeVisible();
  await refuseNextWrite(page);
  await page.getByRole('button', { name: turnOff }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Reminders could start again when you reopen this profile.', { timeout: 5000 });
  await expect(page.getByText(off)).toHaveCount(0);
  await expect(page.getByText(on)).toHaveCount(0);
  await expect(page.getByRole('button', { name: enableLabel })).toHaveCount(0);
  await expect(page.locator('#reminder-lead')).toBeDisabled();
  await expectNoSeriousViolations(page, 'Reminder settings after an interrupted opt-out');
  const retry = page.getByRole('button', { name: 'Try turning reminders off again' });
  await expect(retry).toBeFocused({ timeout: 3000 });
  await page.keyboard.press('Enter');
  await expect(page.getByText(off)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: enableLabel })).toBeFocused();
  await page.reload();
  await expect(page.getByText(off)).toBeVisible();
});

test('a failed reminder time change puts the saved time back in the selector', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await openReminders(page);
  const lead = page.locator('#reminder-lead');
  await lead.selectOption('15');
  await expect(lead).toBeEnabled();
  await refuseNextWrite(page);
  await lead.selectOption('5');
  await expect(page.getByRole('alert')).toContainText('Reminders could not be updated');
  await expect(lead).toHaveValue('15', { timeout: 3000 });
  await lead.selectOption('5');
  await expect(lead).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.reload();
  await expect(lead).toHaveValue('5');
});

test('notification permission loss pauses an opted-in profile until allowed again or turned off', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await firstRun(page, { name: 'Rowan' });
  await openReminders(page);
  await page.getByRole('button', { name: enableLabel }).click();
  await expect(page.getByText(on)).toBeVisible();
  await context.clearPermissions();
  await page.reload();
  await expect(page.locator('#reminder-lead')).toBeEnabled();
  const permission = await page.evaluate(() => Notification.permission);
  expect(permission).not.toBe('granted');
  await expect(page.getByText(paused)).toBeVisible({ timeout: 5000 });
  await expect(page.getByText(off)).toHaveCount(0);
  await expect(page.getByRole('button', { name: turnOff })).toBeEnabled();
  if (permission === 'default') await expect(page.getByRole('button', { name: 'Ask for notification permission' })).toBeEnabled();
  await context.grantPermissions(['notifications']);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText(on)).toBeVisible();
  await context.clearPermissions();
  await page.reload();
  await expect(page.getByText(paused)).toBeVisible();
  await page.getByRole('button', { name: turnOff }).click();
  await expect(page.getByText(off)).toBeVisible();
  await context.grantPermissions(['notifications']);
  await page.reload();
  await expect(page.getByText(off)).toBeVisible();
});

test('an opted-in person can still turn reminders off while notifications are unavailable', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await firstRun(page, { name: 'Rowan' });
  await openReminders(page);
  await page.getByRole('button', { name: enableLabel }).click();
  await expect(page.getByText(on)).toBeVisible();
  await page.addInitScript(() => {
    Object.defineProperty(window, 'Notification', { configurable: true, value: undefined });
  });
  await page.reload();
  await expect(page.getByText('This browser does not support notifications here.')).toBeVisible();
  const stop = page.getByRole('button', { name: turnOff });
  await expect(stop).toBeEnabled({ timeout: 5000 });
  await stop.click();
  await expect(page.getByText(off)).toBeVisible();
  await expect(stop).toHaveCount(0);
  const reopened = await context.newPage();
  await page.close();
  await reopened.goto('/settings/reminders');
  await expect(reopened.getByText(off)).toBeVisible();
  await expect(reopened.getByRole('button', { name: enableLabel })).toBeEnabled();
  await reopened.close();
});
