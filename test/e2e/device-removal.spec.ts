import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { makeFixture, tempDir } from './fixtures/exports';
import { deviceKeys } from './fixtures/two-device';
import { nav, pressRestoreIt, restoreOver, signerRequests, writeEntry } from './helpers';

// Removing one of this person's own devices in Settings, Devices (spec 02 §4, 04 §6; M4 plan Task 9), on one device: the person restored a file whose record already lists
// this browser and a second device (the old laptop), so the restore asks about neither. The removal is confirmed in Fathom, signed as a device removal, the keys change and the family
// record version with the new fingerprint is signed; the screen ends with "Also disconnect … in My Signet". Cross-device delivery is covered once sync publishes.

/** "I have used Fathom before": this browser's key exists at the file chooser, so the file is made then, binding and listing it beside the old laptop. */
async function restoreBesideLaptop(page: Page, name: string): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const keys = await deviceKeys(page);
  expect(keys).toHaveLength(1);
  const fixture = await makeFixture(tempDir(name), `${name}.fathom`, { facts: 3, otherDevice: { label: 'Old laptop', listed: true }, listed: [{ device: keys[0]!, label: 'This device' }] });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(fixture.path);
  await expect(page.getByText(/\.fathom \(/)).toBeVisible();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(page);
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await restoreOver(page);
}

const recordsSigned = async (page: Parameters<typeof signerRequests>[0]): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4464').length;

test('a person removes their old laptop from Settings, Devices after a confirmation; old work stays readable and new work can be saved', async ({ page }) => {
  await restoreBesideLaptop(page, 'device-removal');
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

/** My Signet says no to one kind of signature while `sessionStorage` names it, as somebody who presses No does. */
const refusesKind = async (page: Page): Promise<void> => void await page.addInitScript(() => {
  let handle: { fake: { pair(o: unknown): Promise<{ signEvent(t: { kind: number }): Promise<unknown> }> } } | undefined;
  Object.defineProperty(globalThis, '__fathomTestSigner', { get: () => handle, set: (made: NonNullable<typeof handle>) => {
    const pair = made.fake.pair.bind(made.fake);
    made.fake.pair = async (o) => {
      const signer = await pair(o);
      return { ...signer, signEvent: async (t) => { if (String(t.kind) === sessionStorage.getItem('refuse-kind')) throw Object.assign(new Error('refused'), { name: 'SignerRejected' }); return signer.signEvent(t); } };
    };
    handle = made;
  } });
});
/** Takes one kept value of every profile's key store away, and says how many there were. */
const dropKept = (page: Page, name: string): Promise<number> => page.evaluate((ending) => new Promise<number>((yes, no) => {
  const open = indexedDB.open('fathom-keys');
  open.onerror = () => no(open.error);
  open.onsuccess = () => {
    const db = open.result, tx = db.transaction('values', 'readwrite'), values = tx.objectStore('values'), all = values.getAllKeys();
    let kept: IDBValidKey[] = [];
    all.onsuccess = () => { kept = all.result.filter((key) => String(key).endsWith('/' + ending)); for (const key of kept) values.delete(key); };
    tx.oncomplete = () => { db.close(); yes(kept.length); }; tx.onerror = () => no(tx.error);
  };
}), name);

test('a removal an earlier version left without My Signet\'s signature is finished from its row, and no key changes', async ({ page }) => {
  await refusesKind(page);
  await restoreBesideLaptop(page, 'device-removal-unsigned');
  const toDevices = async (): Promise<void> => { await nav(page, '/settings'); await page.locator('a[href="/settings/devices"]').first().click(); };
  await toDevices();
  const row = page.locator('li').filter({ has: page.getByText('Old laptop', { exact: true }) }), dialog = page.getByRole('dialog');
  // The removal is made and its keys changed, but My Signet says no to the identity's own. An earlier version never asked for that and kept nothing of the removal afterwards.
  await page.evaluate(() => sessionStorage.setItem('refuse-kind', '4469'));
  const before = await recordsSigned(page);
  await row.getByRole('button', { name: 'Remove this device' }).click();
  await dialog.getByRole('button', { name: 'Remove the device' }).click();
  await expect(row.getByRole('alert')).toContainText('hasn\'t signed the removal', { timeout: 60_000 });
  await expect.poll(() => recordsSigned(page)).toBe(before + 1);
  await page.evaluate(() => sessionStorage.removeItem('refuse-kind')); expect(await dropKept(page, 'deviceremoval')).toBe(1);
  await page.reload(); await toDevices();

  await expect(row.getByText('This removal isn’t signed in My Signet', { exact: false })).toContainText('You can finish it here.');
  const signed = async (): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4469').length, was = [await signed(), await recordsSigned(page)];
  await row.getByRole('button', { name: 'Finish removing' }).click();
  await expect(dialog.getByRole('heading', { name: 'Finish removing Old laptop?' })).toBeVisible();
  await expect(dialog).toContainText('Your keys stay as they are.');
  await dialog.getByRole('button', { name: 'Finish removing' }).click();
  await expect.poll(signed, { timeout: 60_000 }).toBe(was[0]! + 1);
  await expect(row.getByText('Removed', { exact: true })).toBeVisible();
  await expect(row.getByText('isn’t signed in My Signet', { exact: false })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Finish removing' })).toHaveCount(0);
  expect(await recordsSigned(page)).toBe(was[1]);
});
