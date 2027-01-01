import type { Page } from '@playwright/test';
import { makeStatusFixture } from './fixtures/sync-status';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { makeFixture, tempDir } from './fixtures/exports';
import { deviceKeys } from './fixtures/two-device';
import { confirmDownload, exportToFile, firstRun, goOnApart, nav, plantBlobsIn, png, profileDatabases, restoreFile, startRestore, writeEntry, pressRestoreIt, restoreOver } from './helpers';

// Plan Task 21 round 2: export from one browser, restore into another with no storage in common (spec 05 §9), and the anchor question when the file names another managing guardian
// (spec 01 §3, 05 §9). The first test exports a real profile made in the browser; the second restores a file made in Node with the real core and the fake My Signet
// (test/e2e/fixtures/exports.ts), because a second guardian cannot be set up through the UI of the one-person fake signer.

test('export, restore, re-export and restore again: writing, photo and successive device retirement', async ({ page, browser, baseURL }) => {
  const dir = tempDir('roundtrip');
  await firstRun(page, { name: 'Mum' });
  const [exporter] = await deviceKeys(page);
  expect(exporter).toBeDefined();
  // Name the exporting device so the recovered device list proves its retirement,
  // rather than treating restored content alone as completed recovery (02 §2).
  await nav(page, '/settings');
  await page.locator('a[href="/settings/this-device"]').first().click();
  await page.getByLabel('Device name', { exact: true }).fill('Recovery exporter');
  await page.getByRole('region', { name: 'Name of this device', exact: true }).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('The device name is saved.', { exact: true })).toBeVisible();
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project', exact: true }).first().click();
  await page.getByLabel('Project title', { exact: true }).fill('Recovery project');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Recovery project', exact: true })).toBeVisible();
  await writeEntry(page, { title: 'Plain entry', text: 'Only words.' });

  // An entry with a photo.
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Park day');
  await page.locator('#entry-text').fill('Ducks, and a photo.');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: png(64, 48) });
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(page.getByRole('img', { name: 'Attached photo' })).toBeVisible();

  const file = await exportToFile(page, dir);

  // A new browser context shares no storage with the first: it is a new device.
  const fresh = await browser.newContext({ baseURL, viewport: { width: 1100, height: 900 } });
  try {
    const page2 = await fresh.newPage();
    await restoreFile(page2, file);
    await nav(page2, '/log');
    await expect(page2.getByRole('link', { name: /Plain entry/ })).toBeVisible();
    await page2.getByRole('link', { name: /Park day/ }).click();
    await expect(page2.getByText('Ducks, and a photo.')).toBeVisible();
    await expect(page2.getByRole('img', { name: 'Attached photo' })).toBeVisible();
    // The photo's bytes really came across: the browser decoded the picture.
    await expect.poll(() => page2.getByRole('img', { name: 'Attached photo' }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(64);
    // The recovery behind the restore (closing batch, the old key's removal, self-binding) finishes, and then the restored profile takes new entries (they are held until it has).
    await restoreOver(page2);
    const [replacement] = await deviceKeys(page2);
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(exporter);
    await nav(page2, '/settings');
    await page2.locator('a[href="/settings/devices"]').first().click();
    const oldRow = page2.locator('li').filter({ has: page2.getByText('Recovery exporter', { exact: true }) });
    await expect(oldRow).toHaveCount(1);
    await expect(oldRow.getByText('Removed', { exact: true })).toBeVisible();
    await expect(oldRow.getByText('This device', { exact: true })).toHaveCount(0);
    const newRow = page2.locator('li').filter({ has: page2.getByText('This device', { exact: true }) });
    await expect(newRow).toHaveCount(1);
    await expect(newRow.getByText('Removed', { exact: true })).toHaveCount(0);
    await nav(page2, '/plan');
    await expect(page2.getByRole('link', { name: /^Recovery project/ })).toBeVisible();
    await writeEntry(page2, { title: 'After the restore', text: 'Written on the new browser.' });
    await page2.reload();
    await nav(page2, '/log');
    await page2.getByRole('link', { name: /After the restore/ }).click();
    await expect(page2.getByText('Written on the new browser.', { exact: true })).toBeVisible();

    // A backup taken after recovery must itself be usable. Name this second
    // exporter so the next restore proves both previous devices are retired.
    await nav(page2, '/settings');
    await page2.locator('a[href="/settings/this-device"]').first().click();
    await page2.getByLabel('Device name', { exact: true }).fill('Recovery replacement');
    await page2.getByRole('region', { name: 'Name of this device', exact: true }).getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page2.getByText('The device name is saved.', { exact: true })).toBeVisible();
    const secondFile = await exportToFile(page2, tempDir('recovered-export'));
    await fresh.close();
    const third = await browser.newContext({ baseURL, viewport: { width: 1100, height: 900 } });
    try {
      const page3 = await third.newPage();
      await restoreFile(page3, secondFile);
      const [thirdDevice] = await deviceKeys(page3);
      expect(thirdDevice).toBeDefined();
      expect([exporter, replacement]).not.toContain(thirdDevice);
      await nav(page3, '/settings');
      await page3.locator('a[href="/settings/devices"]').first().click();
      for (const label of ['Recovery exporter', 'Recovery replacement']) {
        const retired = page3.locator('li').filter({ has: page3.getByText(label, { exact: true }) });
        await expect(retired).toHaveCount(1);
        await expect(retired.getByText('Removed', { exact: true })).toBeVisible();
        await expect(retired.getByText('This device', { exact: true })).toHaveCount(0);
      }
      const current = page3.locator('li').filter({ has: page3.getByText('This device', { exact: true }) });
      await expect(current).toHaveCount(1);
      await expect(current.getByText('Removed', { exact: true })).toHaveCount(0);
      await nav(page3, '/log');
      await page3.getByRole('link', { name: /After the restore/ }).click();
      await expect(page3.getByText('Written on the new browser.', { exact: true })).toBeVisible();
      await nav(page3, '/log');
      await page3.getByRole('link', { name: /Park day/ }).click();
      await expect(page3.getByText('Ducks, and a photo.', { exact: true })).toBeVisible();
      await expect.poll(() => page3.getByRole('img', { name: 'Attached photo' }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(64);
      await nav(page3, '/plan');
      await expect(page3.getByRole('link', { name: /^Recovery project/ })).toBeVisible();
      await writeEntry(page3, { title: 'After the second restore', text: 'Written after recovering the recovered export.' });
      await page3.reload();
      await nav(page3, '/log');
      await page3.getByRole('link', { name: /After the second restore/ }).click();
      await expect(page3.getByText('Written after recovering the recovered export.', { exact: true })).toBeVisible();
    } finally {
      await third.close();
    }
  } finally {
    await fresh.close();
  }
});

test('an imported backup finishes setup after reload without reopening the file', async ({ page }) => {
  const made = await makeFixture(tempDir('finish-imported'), 'imported.fathom', { facts: 2 });
  // Let the committed import marker through, then fail the separate write that
  // marks this profile done. Subsequent page loads leave both writes alone.
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, value, key) {
      if (this.name === 'profiles' && this.transaction.db.name === 'fathom-device') {
        const step = sessionStorage.getItem('restore-finish-fixture');
        if (value?.setup?.state === 'done' && step === 'imported') {
          sessionStorage.setItem('restore-finish-fixture', 'stopped');
          throw new Error('stop before final restore write');
        }
        if (value?.setup?.restore?.phase === 'imported' && step === null) {
          sessionStorage.setItem('restore-finish-fixture', 'imported');
        }
      }
      return put.call(this, value, key);
    };
  });
  await startRestore(page, made.path);
  await expect(page.getByText('Something went wrong and the restore stopped. Nothing is lost. Try again.')).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('restore-finish-fixture'))).toBe('stopped');

  await page.reload();
  await expect(page.getByText('Your backup has been imported. You can finish setup without the file.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose your file' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Finish restore', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Fixture entry 2/ })).toBeVisible();
});

test('a damaged blob (spec 05 §9): a file holding one restores everything else and says how many; an export from a device holding one is saved and says how many', async ({ page }) => {
  const made = await makeFixture(tempDir('damaged'), 'damaged.fathom', { facts: 2, damagedBlob: true });
  await startRestore(page, made.path);
  await expect(page.getByText(/couldn't be restored\. Not restored: 1\./)).toBeVisible({ timeout: 120_000 });
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Fixture entry 2/ })).toBeVisible();
  // An export waits for the recovery behind the restore; the damaged blob doesn't hold that up.
  await restoreOver(page);

  const held = await page.evaluate(async () => {
    const names = (await indexedDB.databases()).map((d) => d.name ?? '');
    for (const name of names) {
      const db = await new Promise<IDBDatabase>((done, fail) => { const q = indexedDB.open(name); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
      if (!db.objectStoreNames.contains('blobs')) { db.close(); continue; }
      const keys = await new Promise<IDBValidKey[]>((done) => { const q = db.transaction('blobs').objectStore('blobs').getAllKeys(); q.onsuccess = () => done(q.result); });
      const tx = db.transaction(['blobs', 'blob-meta'], 'readwrite');
      const row = { sha256: 'ab'.repeat(32), bytes: new Uint8Array([1, 2, 3]), servers: {} };
      tx.objectStore('blobs').put(row);
      tx.objectStore('blob-meta').put({ sha256: row.sha256, size: 3, servers: {} });
      await new Promise((done) => { tx.oncomplete = done; });
      db.close();
      return keys.length;
    }
    return -1;
  });
  expect(held).toBe(1);
  await page.goto('/settings/backup');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export now' }).click()]);
  expect(download.suggestedFilename()).toMatch(/\.fathom$/);
  await expect(page.getByText(/left out of this file\. Left out: 1\. Keep your older exports/)).toBeVisible();
});

test('restore a file whose managing guardian is someone else: the anchor question, a "no" restores nothing, a "yes" does', async ({ page }) => {
  const dir = tempDir('anchor');
  const made = await makeFixture(dir, 'other-manager.fathom', { facts: 3, otherManager: { name: 'Casey' } });

  await startRestore(page, made.path);
  await goOnApart(page);
  await expect(page.getByRole('heading', { name: 'Is this the right guardian?' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('section.notice')).toContainText('managed by Casey');
  await expect(page.locator('section.notice')).toContainText(/npub1\w+…\w+/);

  // "No, stop": nothing is restored and the person can still remove the set-up (spec 01 §4).
  await page.getByRole('button', { name: 'No, stop' }).click();
  await expect(page.getByText('You did not confirm the guardian, so nothing was restored.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove this set-up' })).toBeVisible();

  // Again, and "Yes": the restore goes ahead on the key the file names.
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await pressRestoreIt(page); // how old the backup is (05 §9)
  await goOnApart(page);
  await expect(page.getByRole('heading', { name: 'Is this the right guardian?' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Yes, that is right' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Fixture entry 3/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Fixture entry 1/ })).toBeVisible();
  // Not the managing guardian, so the recovery ends without listing the device itself (the managing guardian's profile does that), and new entries are taken.
  await restoreOver(page);
  await writeEntry(page, { title: 'After the restore', text: 'Written after trusting Casey.' });
});

test('restore while the family still lists another device: it is named, and removed with the old one once the person says it is gone', async ({ page }) => {
  const made = await makeFixture(tempDir('second-device'), 'second-device.fathom', { facts: 3, otherDevice: { label: 'Old laptop', listed: true } });
  await startRestore(page, made.path);
  const banner = page.getByRole('status').filter({ hasText: 'Your family still lists another device of yours, “Old laptop”' });
  await expect(banner).toBeVisible({ timeout: 120_000 });
  await expect(banner.getByRole('button', { name: 'Give this restore up' })).toBeVisible();

  // "No" leaves everything as it was, and asks again.
  await banner.getByRole('button', { name: 'I no longer have that device' }).click();
  await expect(banner).toContainText('“Old laptop” is removed along with your old device.');
  await banner.getByRole('button', { name: 'No, I still have it' }).click();
  await banner.getByRole('button', { name: 'I no longer have that device' }).click();
  await banner.getByRole('button', { name: 'Yes, remove it' }).click();

  await restoreOver(page);
  await writeEntry(page, { title: 'After the restore', text: 'Written once the old laptop was gone.' });
  await nav(page, '/settings');
  await page.locator('a[href="/settings/devices"]').first().click();
  await expect(page.locator('li').filter({ hasText: 'Old laptop' })).toContainText('Removed');
});

test('the backup explains its scope and restores the saved entry without the local draft', async ({ page, browser, baseURL }) => {
  await firstRun(page, { name: 'Alex' });
  await writeEntry(page, { title: 'Saved walk', text: 'We found a small bridge.' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Unfinished picnic');
  await page.locator('#entry-text').fill('We stopped here.');
  await nav(page, '/plan');
  await nav(page, '/log');
  const draft = page.getByRole('group').filter({ hasText: 'Unfinished picnic' });
  await expect(draft.getByRole('link', { name: 'Carry on from your draft' })).toBeVisible();

  const file = await exportToFile(page, tempDir('scope'));
  const actions = page.locator('#backup-actions');
  await expect.soft(actions).toContainText('Drafts and other profiles are left out.');
  await expect.soft(actions).not.toContainText(/everything on this device/i);
  await expect.soft(actions).not.toContainText(/your family|guardians/i);
  await nav(page, '/log');
  await expect(draft).toBeVisible();

  const other = await browser.newContext({ baseURL });
  try {
    const restored = await other.newPage();
    await restoreFile(restored, file);
    await nav(restored, '/log');
    const entry = restored.getByRole('link', { name: /Saved walk/ });
    await expect(entry).toBeVisible();
    await expect(restored.getByRole('link', { name: 'Carry on from your draft' })).toHaveCount(0);
    await expect(restored.getByText('Unfinished picnic', { exact: true })).toHaveCount(0);
    await entry.click();
    await expect(restored.getByText('We found a small bridge.', { exact: true })).toBeVisible();
  } finally {
    await other.close();
  }
});

test('a guardian sees who can open the backup and which work stays on this device', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await nav(page, '/settings');
  await page.locator('a[href="/settings/backup"]').first().click();
  const actions = page.locator('#backup-actions');
  await expect(actions).toContainText('Drafts and other profiles are left out.');
  await expect(actions).toContainText(/guardians.*Signet/);
  await expect(actions).not.toContainText(/only you|everything on this device/i);
});

test('Restore from Welcome keeps the existing account choice first and still waits for an answer', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto('/');
  await page.getByRole('link', { name: 'Restore from a file', exact: true }).click();
  const back = page.getByRole('link', { name: 'Back', exact: true });
  await expect(back).toBeVisible();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect.soft(back).toBeInViewport({ ratio: 1, timeout: 2000 });
  await expect.soft(page.locator('main')).not.toContainText(/family/i);
  await page.getByRole('link', { name: 'Sign in with Signet' }).click();
  await expect(page.getByRole('heading', { name: 'Have you used Fathom before?' })).toBeFocused();
  const yes = page.getByRole('button', { name: 'Yes, I have' });
  await expect(page.getByRole('button', { name: 'No, this is new' })).toBeVisible();
  await expect(page.getByText(/If you answer yes/)).toBeVisible();
  await page.keyboard.press('Tab');
  await expect.soft(yes).toBeFocused({ timeout: 1500 });
  await yes.click();
  await expect(page.getByRole('button', { name: 'Choose your file' })).toBeVisible();
  await expect(page.locator('main')).not.toContainText(/If you answer yes|your family/i);
  await expectNoSeriousViolations(page, 'Restore, ready to choose the backup');
});

for (const failure of ['refuses', 'never answers'] as const) {
  test(`export still saves and restores the entry if the browser storage estimate ${failure}`, async ({ page, browser, baseURL }) => {
    await firstRun(page, { name: 'Alex' });
    await writeEntry(page, { title: 'Wind on the hill', text: 'We flew the kite.' });
    await nav(page, '/settings');
    await page.locator('a[href="/settings/backup"]').first().click();
    const start = page.getByRole('button', { name: 'Export now' });
    await expect(start).toBeEnabled();
    await page.evaluate((mode) => {
      Object.defineProperty(navigator.storage, 'estimate', {
        configurable: true,
        value: async () => {
          if (mode === 'refuses') throw new TypeError('Usage unavailable');
          return new Promise<StorageEstimate>(() => {});
        },
      });
    }, failure);
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 12_000 }), start.click()]);
    expect(await download.failure()).toBeNull();
    const file = `${tempDir('export-without-estimate')}/${download.suggestedFilename()}`;
    await download.saveAs(file);
    await confirmDownload(page);
    await expect(page.locator('section[aria-labelledby="last-h"] p')).toContainText('Last export');

    const fresh = await browser.newContext({ baseURL });
    try {
      const restored = await fresh.newPage();
      await restoreFile(restored, file);
      await nav(restored, '/log');
      await restored.getByRole('link', { name: /Wind on the hill/ }).click();
      await expect(restored.getByText('We flew the kite.', { exact: true })).toBeVisible();
    } finally {
      await fresh.close();
    }
  });
}

test('a large backup warns in a dialog, returns focus on Escape and exports only after confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 710 });
  await firstRun(page, { name: 'Alex' });
  // Give the size check a large estimate without allocating half a gigabyte in every browser run.
  // The export itself must still read and verify the actual, small payload.
  const [profile] = await profileDatabases(page);
  await plantBlobsIn(page, profile!, { count: 1, seed: 'sample', whole: true });
  await page.evaluate(async (name) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const q = indexedDB.open(name);
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    try {
      const tx = db.transaction('blob-meta', 'readwrite');
      const cursor = tx.objectStore('blob-meta').openCursor();
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (row) row.update({ ...row.value, size: 505 * 1024 * 1024 });
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, profile!);
  await nav(page, '/settings');
  await page.locator('a[href="/settings/backup"]').first().click();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  let downloads = 0;
  page.on('download', () => { downloads++; });
  const start = page.getByRole('button', { name: 'Export now' });
  await start.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Large backup' });
  await expect(dialog).toBeVisible({ timeout: 5000 });
  await expect(dialog).toHaveAccessibleDescription(/505 MB.*memory/);
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog.getByRole('heading')).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole('button', { name: 'Export anyway' })).toBeInViewport({ ratio: 1 });
  await expectNoSeriousViolations(page, 'Large backup confirmation');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(start).toBeFocused();
  await expect.poll(() => start.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return [box.top + 1, box.bottom - 1].every((y) => button.contains(document.elementFromPoint(box.x + box.width / 2, y)));
  })).toBe(true);
  await expect(page.getByText('You have not exported yet.')).toBeVisible();
  expect(downloads).toBe(0);
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Tab');
  const confirm = dialog.getByRole('button', { name: 'Export anyway' });
  await expect(confirm).toBeFocused();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
  expect(await download.failure()).toBeNull();
  await expect(dialog).toHaveCount(0);
  await expect(start).toBeFocused();
  // A download that only started is no backup yet (it may have been cancelled): the date moves when the person says the file is there, from the keyboard too.
  const there = page.getByRole('button', { name: 'The file is there' });
  await expect(there).toBeVisible();
  await expect(page.getByText('You have not exported yet.')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(there).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByText(/^Saved fathom-.*\.fathom/)).toBeVisible();
  await expect(there).toHaveCount(0);
  await expect(start).toBeFocused();
  await expect(page.locator('section[aria-labelledby="last-h"] p')).toContainText('Last export');
  expect(downloads).toBe(1);
});

// Fail one device setting, leaving the encrypted backup and the rest of IndexedDB available.
async function interruptReminderSetting(page: Page, keyPrefix: string, operation: 'read' | 'write'): Promise<void> {
  await page.evaluate(({ keyPrefix, operation }) => {
    const store = IDBObjectStore.prototype;
    if (operation === 'read') {
      const get = store.get;
      store.get = function (key) {
        if (this.name === 'settings' && typeof key === 'string' && key.startsWith(keyPrefix)) {
          store.get = get;
          throw new DOMException('Could not read this setting', 'UnknownError');
        }
        return get.call(this, key);
      };
    } else {
      const put = store.put;
      store.put = function (value, key) {
        if (this.name === 'settings' && typeof key === 'string' && key.startsWith(keyPrefix)) {
          store.put = put;
          throw new DOMException('No room', 'QuotaExceededError');
        }
        return key === undefined ? put.call(this, value) : put.call(this, value, key);
      };
    }
  }, { keyPrefix, operation });
}

const readProblem = 'Couldn’t read the last export or reminder setting.';
const writeProblem = 'Couldn’t save your reminder choice. Try again.';

test('backup reminder settings recover from a failed read without interrupting a file export', async ({ page }) => {
  await firstRun(page, { name: 'Alex' });
  await nav(page, '/settings');
  await interruptReminderSetting(page, 'last-export-at:', 'read');
  await page.locator('a[href="/settings/backup"]').first().click();
  const choice = page.getByRole('checkbox', { name: /Remind me to export/ });
  await expect(page.getByText(readProblem, { exact: true })).toBeVisible({ timeout: 5000 });
  await expect(page.getByText('You have not exported yet.')).toHaveCount(0);
  await expect(choice).toBeDisabled();
  await expectNoSeriousViolations(page, 'Backup after a settings read failure');
  const start = page.getByRole('button', { name: 'Export now' });
  await expect(start).toBeEnabled();
  const [download] = await Promise.all([page.waitForEvent('download'), start.click()]);
  expect(await download.failure()).toBeNull();
  await confirmDownload(page);
  await expect(page.getByText(readProblem)).toHaveCount(0);
  await expect(choice).toBeChecked();
  await expect(page.locator('section[aria-labelledby="last-h"] p')).toContainText('Last export');
  await interruptReminderSetting(page, 'last-export-at:', 'read');
  await nav(page, '/');
  await expect(page.getByText(readProblem, { exact: true })).toBeVisible();
  await expect(page.getByText('You have not exported yet.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(page.getByText(/^Last export /)).toBeVisible();
  await expect(page.locator('#sync-h')).toBeFocused();
  await expect(page.getByText(readProblem)).toHaveCount(0);
});

test('backup reminder history refreshes when returning from a tab that made an export', async ({ page, context }) => {
  await firstRun(page, { name: 'Alex' });
  const other = await context.newPage();
  try {
    await other.goto('/');
    await expect(other.getByText('You have not exported yet.')).toBeVisible();
    await page.bringToFront();
    await exportToFile(page, tempDir('other-tab'));
    await other.bringToFront();
    // Headless contexts may keep both pages focused.
    await other.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await expect(other.getByText(/^Last export /)).toBeVisible({ timeout: 5000 });
    await expect(other.getByText('You have not exported yet.')).toHaveCount(0);
  } finally { await other.close(); }
});

test('backup reminder settings keep the saved toggle after a failed change and retry', async ({ page }) => {
  const errors: Error[] = [];
  page.on('pageerror', (e) => { errors.push(e); });
  await firstRun(page, { name: 'Alex' });
  await page.goto('/settings/backup');
  const choice = page.getByRole('checkbox', { name: /Remind me to export/ });
  await expect(choice).toBeChecked();
  await interruptReminderSetting(page, 'export-reminder-off:', 'write');
  await choice.click();
  await expect(page.getByText(writeProblem, { exact: true })).toBeVisible({ timeout: 5000 });
  await expect(choice).toBeChecked();
  await expect(page.getByText('The reminder is off.')).toHaveCount(0);
  await choice.click();
  await expect(page.getByText('The reminder is off.')).toBeVisible();
  await expect(page.getByText(writeProblem)).toHaveCount(0);
  await page.reload();
  await expect(choice).toBeEnabled();
  await expect(choice).not.toBeChecked();
  await choice.click();
  await expect(page.getByText('The reminder is on.')).toBeVisible();
  expect(errors).toHaveLength(0);
});

test('backup reminder reports a failed read after a saved change and restores focus on retry', async ({ page }) => {
  await firstRun(page, { name: 'Alex' });
  await page.goto('/settings/backup');
  const choice = page.getByRole('checkbox', { name: /Remind me to export/ });
  await expect(choice).toBeChecked();
  await interruptReminderSetting(page, 'export-reminder-off:', 'read');
  await choice.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText(readProblem, { exact: true })).toBeVisible({ timeout: 5000 });
  await expect(page.getByText(writeProblem)).toHaveCount(0);
  await expect(choice).toBeDisabled();
  const retry = page.getByRole('button', { name: 'Try again', exact: true });
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(choice).toBeEnabled();
  await expect(choice).not.toBeChecked();
  await expect(page.locator('#last-h')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(choice).toBeFocused();
  await expect(retry).toHaveCount(0);
});

test('backup reminder on Today stays available after a failed dismissal', async ({ page }) => {
  await firstRun(page, { name: 'Alex' });
  await writeEntry(page, { title: 'Bee', text: 'The first flower.' });
  await page.clock.setFixedTime(new Date(Date.now() + 8 * 86_400_000));
  await nav(page, '/');
  const later = page.getByRole('button', { name: 'Remind me next week', exact: true });
  await expect(later).toBeVisible();
  await interruptReminderSetting(page, 'export-reminder-dismissed-at:', 'write');
  await later.click();
  await expect(page.getByText(writeProblem, { exact: true })).toBeVisible({ timeout: 5000 });
  await expect(later).toBeEnabled();
  await expectNoSeriousViolations(page, 'Today after a reminder save failure');
  await later.click();
  await expect(later).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Today/, level: 1 })).toBeFocused();
  await page.reload();
  await expect(page.getByRole('heading', { name: /^Today/, level: 1 })).toBeVisible();
  await expect(later).toHaveCount(0);
});

for (const mode of ['mode2', 'mode3'] as const) {
  test(`backup reminder uses monthly timing and wording for a restored profile in ${mode}`, async ({ page }) => {
    // The reminder does not require a working connection, including on a restored own-backend profile.
    await page.routeWebSocket(/^wss:\/\/[^/]+\.status\.example\b/, (ws) => { void ws.close(); });
    await page.route(/^https:\/\/[^/]+\.status\.example\b/, (route) => route.abort());
    await restoreFile(page, await makeStatusFixture(tempDir('backup-cadence-' + mode), mode));
    if (mode === 'mode2') {
      // None of its relays answers, so the restore waits, says which, and goes on only after a yes (02 §2).
      await expect(page.getByText(/hasn't finished reading what your old device sent to: .*alpha\.status\.example/)).toBeVisible({ timeout: 60_000 });
      await page.getByRole('button', { name: 'Go on without it', exact: true }).click();
      await expect(page.getByText(/will be hidden on every phone in your family/)).toBeVisible();
      await page.getByRole('button', { name: 'Yes, go on without it', exact: true }).click();
      await expect(page.getByText(/until the restore is done|until it is done/)).toHaveCount(0, { timeout: 60_000 });
    }
    await writeEntry(page, { title: 'Beach', text: 'Found a shell.' });
    await page.clock.setFixedTime(new Date(Date.now() + 32 * 86_400_000));
    await nav(page, '/');
    const monthly = page.getByRole('button', { name: 'Remind me next month', exact: true });
    await expect(monthly).toBeVisible({ timeout: 5000 });
    await expect(page.getByText(/Everything you have written lives on this device/)).toHaveCount(0);
    await expectNoSeriousViolations(page, 'Monthly export reminder');
    await monthly.click();
    await expect(monthly).toHaveCount(0);
    await nav(page, '/settings');
    await page.locator('a[href="/settings/backup"]').first().click();
    await expect(page.getByText(/Today screen, about once a month/)).toBeVisible();
    await expect(page.getByText(/Today screen, about once a week/)).toHaveCount(0);
    await nav(page, '/');
    await expect(page.getByRole('heading', { name: /^Today/, level: 1 })).toBeVisible();
    await expect(monthly).toHaveCount(0);
  });
}
