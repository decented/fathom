import { expect, test } from './base';
import { firstRun, nav, png } from './helpers';

// Plan Task 21 flows: an entry with a photo, a voice note and a video, then edited and deleted (spec 07, 14 §3 Capture); a draft resumed after a reload (07 §7).
// The browser has a fake camera and microphone (playwright.config.ts launch flags), so MediaRecorder records for real.

test('write an entry with a photo, a voice note and a video; edit it; delete it', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Media day');
  await page.locator('#entry-text').fill('The park, with sound.');

  const attached = page.locator('ul.attached li');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: png(64, 48) });
  await expect(attached).toHaveCount(1);

  await page.getByRole('button', { name: 'Record a voice note' }).click();
  await expect(page.getByRole('timer')).toBeVisible();
  await expect(page.getByRole('timer')).not.toHaveText('Recording 0:00'); // the fake microphone is really recording
  await page.getByRole('button', { name: "I'm done" }).click();
  await expect(attached).toHaveCount(2, { timeout: 20_000 });

  await page.getByRole('button', { name: 'Record a video' }).click();
  await expect(page.getByRole('timer')).not.toHaveText('Recording 0:00');
  await page.getByRole('button', { name: "I'm done" }).click();
  await expect(attached).toHaveCount(3, { timeout: 30_000 });

  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);

  // The saved entry shows all three, each opening from the device's own store.
  const entry = page.locator('article, main').last();
  await expect(page.getByRole('button', { name: 'View photo 1 of 1' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Attached photo' })).toBeVisible();
  await expect(entry.getByText('Voice note', { exact: true })).toBeVisible();
  await expect(entry.getByText('Video', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play' })).toHaveCount(2);
  await expect(page.getByText('Not yet confirmed')).toBeVisible();

  // Edit: new text, same media.
  await page.getByRole('link', { name: 'Edit entry' }).click();
  await expect(page).toHaveURL(/\/edit(?:\?owner=[0-9a-f]{64})?$/);
  await expect(page.locator('ul.attached li')).toHaveCount(3);
  await page.locator('#entry-text').fill('The park, with sound, edited.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(page.getByText('The park, with sound, edited.')).toBeVisible();
  await expect(page.getByText('Edited', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play' })).toHaveCount(2);

  // Delete: confirmed, gone from the Log, and a deletion note remains on the timeline (spec 10).
  await page.getByRole('button', { name: 'Delete entry' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page).toHaveURL(/\/log\?deleted=1$/);
  await expect(page.getByText('Entry deleted.')).toBeVisible();
  await expect(page.getByText('Nothing here yet.')).toBeVisible();
  await expect(page.getByRole('link', { name: /Media day/ })).toHaveCount(0);
});

test('a draft is resumed after a reload', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Draft title');
  await page.locator('#entry-text').fill('Half written, then the tab was closed.');
  // Drafts are written 3 seconds after the last change (plan Global Constraints); wait for the sealed row to land, then reload.
  await page.waitForTimeout(3500);
  await page.reload();

  await expect(page.getByText("You have an entry you haven't finished.")).toBeVisible();
  await expect(page.getByText('Draft title').first()).toBeVisible();
  await page.getByRole('link', { name: 'Carry on from your draft' }).click();
  await expect(page.locator('#entry-title')).toHaveValue('Draft title');
  await expect(page.locator('#entry-text')).toHaveValue('Half written, then the tab was closed.');

  // Finishing it makes a normal entry and the draft is gone.
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await nav(page, '/log');
  await expect(page.getByText("You have an entry you haven't finished.")).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Draft title/ })).toBeVisible();
});

test('discarding a journal draft requires confirmation and Escape keeps the draft', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Keep this until confirmed');
  await page.locator('#entry-text').fill('A draft left before the debounce.');
  await nav(page, '/plan');
  await nav(page, '/log');
  const draft = page.getByRole('group').filter({ hasText: 'Keep this until confirmed' });
  const discard = draft.getByRole('button', { name: 'Throw this away' });
  await expect(discard).toHaveAccessibleDescription('Keep this until confirmed');
  await discard.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Keep this until confirmed');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await discard.click();
  await dialog.getByRole('button', { name: 'Throw this away' }).click();
  await expect(draft).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Journal', exact: true })).toBeVisible();
  await expect(draft).toHaveCount(0);
});

test('a failed photo deletion keeps the journal draft and its attachment after reload', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('A photo worth keeping');
  await page.locator('#entry-text').fill('The path by the lake.');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'path.png', mimeType: 'image/png', buffer: png(64, 48) });
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await nav(page, '/plan');
  await nav(page, '/log');
  const draft = page.getByRole('group').filter({ hasText: 'A photo worth keeping' });
  await draft.getByRole('button', { name: 'Throw this away' }).click();
  await page.evaluate(() => {
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      if (this.name === 'drafts' && typeof key === 'string' && key.includes('.')) {
        IDBObjectStore.prototype.delete = remove;
        throw new DOMException('Failed to remove the photo', 'UnknownError');
      }
      return remove.call(this, key);
    };
  });
  await page.getByRole('dialog').getByRole('button', { name: 'Throw this away' }).click();
  await expect(page.getByText('Couldn’t discard this draft. Try again.', { exact: true })).toBeVisible();
  await page.reload();
  await expect(draft).toBeVisible();
  await draft.getByRole('link', { name: 'Carry on from your draft' }).click();
  await expect(page.locator('#entry-text')).toHaveValue('The path by the lake.');
  await expect(page.locator('ul.attached li')).toHaveCount(1);
});

test('listing and discarding a photo draft do not bring attachment bytes into the page', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('An unfinished walk');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'walk.png', mimeType: 'image/png', buffer: png(64, 48) });
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await nav(page, '/plan');

  const reads = await page.evaluateHandle(() => {
    const counts = { all: 0, media: 0, text: 0 };
    const prototype = IDBObjectStore.prototype, get = prototype.get, all = prototype.getAll;
    prototype.getAll = function (...args: Parameters<IDBObjectStore['getAll']>) {
      if (this.name === 'drafts') counts.all++;
      return all.apply(this, args);
    };
    prototype.get = function (key) {
      if (this.name === 'drafts' && typeof key === 'string') {
        if (key.includes('.')) counts.media++;
        else counts.text++;
      }
      return get.call(this, key);
    };
    return counts;
  });
  await nav(page, '/log');
  const draft = page.getByRole('group').filter({ hasText: 'An unfinished walk' });
  await draft.getByRole('button', { name: 'Throw this away' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Throw this away' }).click();
  await expect(draft).toHaveCount(0);
  const counts = await reads.jsonValue();
  expect(counts).toMatchObject({ all: 0, media: 0 });
  expect(counts.text).toBeGreaterThan(0);
});
