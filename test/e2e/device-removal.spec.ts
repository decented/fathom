import { expect, test } from './base';
import { makeFixture, tempDir } from './fixtures/exports';
import { nav, restoreFile, signerRequests, writeEntry } from './helpers';

// Removing one of this person's own devices in Settings, Devices (spec 02 §4, 04 §6; M4 plan Task 9), on one device: the person restored a file whose profile had bound
// a second device (the old laptop), so the restored device lists it. The removal is confirmed in Fathom, signed as a device removal, the keys change and the family
// record version with the new fingerprint is signed; the screen ends with "Also disconnect … in My Signet". Cross-device delivery is covered once sync publishes.

const recordsSigned = async (page: Parameters<typeof signerRequests>[0]): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4464').length;

test('a person removes their old laptop from Settings, Devices after a confirmation; old work stays readable and new work can be saved', async ({ page }) => {
  const fixture = await makeFixture(tempDir('device-removal'), 'laptop.fathom', { facts: 3, otherDevice: { label: 'Old laptop' } });
  await restoreFile(page, fixture.path);
  // The managing guardian's profile offers to list the laptop in the family record (02 §2: the record is the directory of device keys), as it would have been.
  const list = page.getByRole('dialog').getByRole('button', { name: 'List the device' });
  await expect(list).toBeVisible({ timeout: 60_000 });
  await list.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await nav(page, '/settings');
  await page.locator('a[href="/settings/devices"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Devices', exact: true })).toBeVisible();
  const row = page.locator('li').filter({ has: page.getByText('Old laptop', { exact: true }) });
  await expect(row).toBeVisible();
  // This device has no Remove button of its own.
  await expect(page.locator('li').filter({ has: page.getByText('This device', { exact: true }) }).getByRole('button', { name: 'Remove this device' })).toHaveCount(0);
  const before = await recordsSigned(page);

  // Declining changes nothing.
  await row.getByRole('button', { name: 'Remove this device' }).click();
  let dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Remove Old laptop?' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(row.getByText('Removed', { exact: true })).toHaveCount(0);
  expect(await recordsSigned(page)).toBe(before);

  // Confirming removes it, changes the keys and signs one record version.
  await row.getByRole('button', { name: 'Remove this device' }).click();
  dialog = page.getByRole('dialog');
  // The old laptop never said which session key is its own, so its row is not named (02 §4).
  await expect(dialog).toContainText('Afterwards, also disconnect its connection in My Signet.');
  await dialog.getByRole('button', { name: 'Remove the device' }).click();
  await expect(page.getByText('Old laptop is removed and Fathom changed your keys. Disconnect it in My Signet too: until then it can still use your Signet to open the new keys.')).toBeVisible({ timeout: 60_000 });
  await expect(row.getByText('Removed', { exact: true })).toBeVisible();
  await expect(row.getByText("Also disconnect this device's connection in My Signet")).toBeVisible();
  await expect(row.getByRole('button', { name: 'Remove this device' })).toHaveCount(0);
  await expect.poll(() => recordsSigned(page)).toBe(before + 1);

  // Old work is still there, and new work is saved under the new keys.
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Fixture entry 2/ })).toBeVisible();
  await writeEntry(page, { title: 'After the removal', text: 'Saved under the new keys.' });
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /After the removal/ })).toBeVisible();
  await page.reload();
  await nav(page, '/settings');
  await page.locator('a[href="/settings/devices"]').first().click();
  await expect(page.locator('li').filter({ has: page.getByText('Old laptop', { exact: true }) }).getByText('Removed', { exact: true })).toBeVisible();
});
