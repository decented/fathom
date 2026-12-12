import { expect, test } from './base';
import { makeFixture, tempDir } from './fixtures/exports';
import { deviceKeys } from './fixtures/two-device';
import { exportToFile, firstRun, nav, png, restoreFile, startRestore, writeEntry } from './helpers';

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
    await expect(page2.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0);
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
  await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0);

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
  await expect(page.getByRole('heading', { name: 'Is this the right guardian?' })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('section.notice')).toContainText('managed by Casey');
  await expect(page.locator('section.notice')).toContainText(/npub1\w+…\w+/);

  // "No, stop": nothing is restored and the person can still remove the set-up (spec 01 §4).
  await page.getByRole('button', { name: 'No, stop' }).click();
  await expect(page.getByText('You did not confirm the guardian, so nothing was restored.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove this set-up' })).toBeVisible();

  // Again, and "Yes": the restore goes ahead on the key the file names.
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Is this the right guardian?' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Yes, that is right' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Fixture entry 3/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Fixture entry 1/ })).toBeVisible();
  // Not the managing guardian, so the recovery ends without listing the device itself (the managing guardian's profile does that), and new entries are taken.
  await expect(page.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0);
  await writeEntry(page, { title: 'After the restore', text: 'Written after trusting Casey.' });
});
