import { type Page } from '@playwright/test';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { firstRun, nav, signerRequests } from './helpers';

async function openStorage(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/storage"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Storage', exact: true })).toBeVisible();
}

const recordsSigned = async (page: Page): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4464').length;

test('a solo adult turns on mode 2 from the suggested relays after a confirmation, and Storage shows mode 2 after a reload', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await openStorage(page);
  await expect(page.getByText('This device only', { exact: true })).toBeVisible();
  const before = await recordsSigned(page);
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  // The suggested relays are editable text, not applied unseen.
  const relays = page.getByRole('textbox', { name: 'Relays', exact: true });
  await expect(relays).toHaveValue('wss://relay.primal.net\nwss://relay.ditto.pub\nwss://relay.illuminodes.com');
  await expect(page.getByRole('textbox', { name: 'Media servers', exact: true })).toHaveValue('https://blossom.ditto.pub\nhttps://blossom.yakihonne.com');
  await page.getByRole('button', { name: 'Review change' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Turn on sync?' })).toBeVisible();
  await expect(dialog).toContainText('wss://relay.illuminodes.com');
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  expect(await recordsSigned(page)).toBe(before);
  await dialog.getByRole('button', { name: 'Turn on sync' }).click();
  await expect(page.getByText('Public relays and media servers', { exact: true })).toBeVisible();
  await expect(page.locator('code.server-address').filter({ hasText: 'wss://relay.illuminodes.com' })).toBeVisible();
  await expect.poll(() => recordsSigned(page)).toBe(before + 1);
  await page.reload();
  await expect(page.getByText('Public relays and media servers', { exact: true })).toBeVisible();
  await expect(page.locator('code.server-address').filter({ hasText: 'wss://relay.primal.net' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change servers' })).toBeVisible();
});

test('the form refuses unusable servers, the confirmation shows the media warning, and declining changes nothing', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await openStorage(page);
  const before = await recordsSigned(page);
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  const relays = page.getByRole('textbox', { name: 'Relays', exact: true });
  const media = page.getByRole('textbox', { name: 'Media servers', exact: true });
  await relays.fill('wss://relay.example');
  await page.getByRole('button', { name: 'Review change' }).click();
  await expect(page.getByRole('alert')).toHaveText('Choose at least 2 relays.');
  await relays.fill('wss://relay.example\nhttp://insecure.example');
  await page.getByRole('button', { name: 'Review change' }).click();
  await expect(page.getByRole('alert')).toContainText('http://insecure.example cannot be used');
  await relays.fill('wss://relay.example\nwss://relay.two.example');
  await media.fill('https://media.example/path');
  await page.getByRole('button', { name: 'Review change' }).click();
  await expect(page.getByRole('alert')).toContainText('https://media.example/path cannot be used');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await media.fill('https://media.example');
  await page.getByRole('button', { name: 'Review change' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText("Photos and recordings are stored encrypted on servers you choose. Only your devices can open them.");
  await expect(dialog).toContainText('The servers can see their size, when they were added, and which device and internet address sent or fetched them, and may delete them.');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('This device only', { exact: true })).toBeVisible();
  expect(await recordsSigned(page)).toBe(before);
});

test('mode 2 edits its servers and goes back to this device only after a confirmation that says sync stops', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await openStorage(page);
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  await page.getByRole('button', { name: 'Review change' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
  await expect(page.getByText('Public relays and media servers', { exact: true })).toBeVisible();
  const before = await recordsSigned(page);
  await page.getByRole('button', { name: 'Change servers' }).click();
  await page.getByRole('textbox', { name: 'Relays', exact: true }).fill('wss://one.example\nwss://two.example');
  await page.getByRole('button', { name: 'Review change' }).click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: "Change your servers?" })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Save servers' }).click();
  await expect(page.locator('code.server-address').filter({ hasText: 'wss://one.example' })).toBeVisible();
  await expect(page.locator('code.server-address').filter({ hasText: 'wss://relay.illuminodes.com' })).toHaveCount(0);
  await expect.poll(() => recordsSigned(page)).toBe(before + 1);
  await page.getByRole('button', { name: 'Switch to this device only' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Sync stops for all your devices.');
  await dialog.getByRole('button', { name: 'Switch to this device only' }).click();
  await expect(page.getByText('This device only', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on sync' })).toBeVisible();
  await expect.poll(() => recordsSigned(page)).toBe(before + 2);
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`storage change accessibility, ${scheme}`, () => {
    test.use({ colorScheme: scheme });

    test('the storage form and its confirmation have no serious or critical axe violations', async ({ page }) => {
      await firstRun(page, { name: 'Rowan' });
      await openStorage(page);
      const check = (state: string): Promise<void> => expectNoSeriousViolations(page, `${state} (${scheme})`);
      await page.getByRole('button', { name: 'Turn on sync' }).click();
      await page.getByRole('textbox', { name: 'Media servers', exact: true }).fill('https://media.example');
      await check('storage form');
      await page.getByRole('button', { name: 'Review change' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await check('storage confirmation');
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    });
  });
}
