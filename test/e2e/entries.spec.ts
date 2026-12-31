import { expect, test } from './base';
import { addChildWithProfile, firstRun, nav, PIN, png, writeEntry } from './helpers';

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
  await expect(page).toHaveTitle('Entry');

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

test('Back after saving goes to where the person was before writing, not to an empty new entry', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('A heron on the weir.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible();
});

test('on a small phone the save button is on the screen as soon as the entry is ready', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await firstRun(page, { name: 'Sam', style: 'captain' });
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('A long walk by the canal.\n'.repeat(40));
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ready to record, Captain' })).toBeFocused();
  const save = page.getByRole('button', { name: 'Save log entry', exact: true });
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
});

test('Cancel offers to finish later, which keeps the words and goes to the log', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('Half a story.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const question = page.getByRole('dialog', { name: 'Stop writing for now?' });
  await expect(question.getByRole('button', { name: 'Keep writing' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(question).toHaveCount(0);
  await expect(page.locator('#entry-text')).toHaveValue('Half a story.');

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await question.getByRole('button', { name: 'Finish later' }).click();
  await expect(page).toHaveURL(/\/log$/);
  await expect(page.getByRole('group').filter({ hasText: 'Half a story.' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);

  // Throwing it away is still there, in the same question.
  await nav(page, '/log');
  await page.getByRole('link', { name: 'Carry on from your draft' }).click();
  await page.locator('#entry-text').fill('Half a story, no more.');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await question.getByRole('button', { name: 'Throw this away' }).click();
  await expect(page).toHaveURL(/\/log$/);
  await expect(page.getByRole('link', { name: 'Carry on from your draft' })).toHaveCount(0);
});

test('on a small phone, searching the log brings the answer into view with the focus on it', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'Heron', text: 'By the weir.' });
  await nav(page, '/log');
  await page.locator('#log-search').fill('heron');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const found = page.getByText('Showing 1', { exact: true });
  await expect(found).toBeFocused();
  await expect(page.getByRole('link', { name: /Heron/ })).toBeInViewport({ ratio: 1 });
  await page.locator('#log-search').fill('badger');
  await page.keyboard.press('Enter');
  const none = page.getByText('Nothing matches.', { exact: true });
  await expect(none).toBeFocused();
  await expect(none).toBeInViewport({ ratio: 1 });
});

test('while the browser asks for the microphone, the screen says why Done waits', async ({ page }) => {
  // A question the person hasn't answered yet.
  await page.addInitScript(() => { navigator.mediaDevices.getUserMedia = () => new Promise((_, refuse) => { (window as unknown as { refuse: () => void }).refuse = () => refuse(new DOMException('no', 'NotAllowedError')); }); });
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('Birdsong by the gate.');
  const done = page.getByRole('button', { name: 'Done', exact: true });
  await expect(done).toBeEnabled();
  await page.getByRole('button', { name: 'Record a voice note' }).click();
  await expect(done).toBeDisabled();
  await expect(done).toHaveAccessibleDescription('Starting the recording…');
  await expect(page.getByRole('status').filter({ hasText: 'Starting the recording…' })).toBeVisible();
  await page.evaluate(() => (window as unknown as { refuse: () => void }).refuse());
  await expect(done).toBeEnabled();
  await expect(page.getByText('Starting the recording…')).toHaveCount(0);
});

test('leaving while recording asks first, and keeping puts the recording in the draft', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('Birdsong by the gate.');
  await page.getByRole('button', { name: 'Record a voice note' }).click();
  await expect(page.getByRole('timer')).not.toHaveText('Recording 0:00');

  // Staying is the answer focused first, and the recording goes on.
  const plan = page.locator('nav[aria-label="Main navigation"] a[href="/plan"]').first();
  const question = page.getByRole('dialog', { name: 'You are still recording' });
  await plan.click();
  await expect(question.getByRole('button', { name: 'Stay here' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(question).toHaveCount(0);
  await expect(page).toHaveURL(/\/log\/new$/);
  await expect(page.getByRole('timer')).toBeVisible();

  // Browser Back meets the same question.
  await page.goBack();
  await expect(question).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/log\/new$/);
  await expect(page.getByRole('timer')).toBeVisible();

  await plan.click();
  await question.getByRole('button', { name: 'Keep it and go' }).click();
  await expect(page).toHaveURL(/\/plan$/, { timeout: 20_000 });

  await nav(page, '/log');
  await page.getByRole('link', { name: 'Carry on from your draft' }).click();
  await expect(page.locator('#entry-text')).toHaveValue('Birdsong by the gate.');
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await expect(page.locator('ul.attached li')).toContainText('Voice note');
});

test('handing the device over while recording keeps the recording in the draft first', async ({ page }) => {
  test.setTimeout(180_000);
  await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('Birdsong by the gate.');
  await page.getByRole('button', { name: 'Record a voice note' }).click();
  await expect(page.getByRole('timer')).not.toHaveText('Recording 0:00');

  await page.getByRole('button', { name: 'Hand over', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand over this device?' });
  await expect(dialog).toContainText('Your recording will stop and be kept in your draft first.');
  await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Pass the device over.' })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.frame')).toHaveCount(0);
  await page.getByRole('button', { name: "Choose who's using Fathom", exact: true }).click();
  await page.getByRole('button', { name: /^Mum/ }).click();
  await page.locator('#lock-secret').fill(PIN);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await nav(page, '/log');
  await page.getByRole('link', { name: 'Carry on from your draft' }).click();
  await expect(page.locator('#entry-text')).toHaveValue('Birdsong by the gate.');
  await expect(page.locator('ul.attached li')).toContainText('Voice note');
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

test('on a phone, a new entry and Today say that there is an unfinished one, and resume nothing by themselves', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await firstRun(page, { name: 'Mum' });
  await expect(page.getByText(/^You have an unfinished entry from/)).toHaveCount(0);
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('Half written.');
  await page.waitForTimeout(3500);
  // The entry being written is not one left unfinished.
  await expect(page.getByText(/^You have an unfinished entry from/)).toHaveCount(0);
  await page.reload();

  await expect(page.getByText(/^You have an unfinished entry from \d/)).toBeVisible();
  await expect(page.locator('#entry-text')).toHaveValue('');
  await nav(page, '/');
  await expect(page.getByText(/^You have an unfinished entry from \d/)).toBeVisible();
  const resume = page.getByRole('link', { name: 'Carry on from your draft' });
  expect((await resume.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await resume.click();
  await expect(page.locator('#entry-text')).toHaveValue('Half written.');
  await expect(page.getByText(/^You have an unfinished entry from/)).toHaveCount(0);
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
  await expect(dialog).toHaveAccessibleName('Throw this entry away? What you wrote will be lost. Keep this until confirmed');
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

test('a second edit cannot overwrite unfinished changes to a saved entry', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'First walk', text: 'The original entry.' });
  await page.getByRole('link', { name: 'Edit entry' }).click();
  await page.locator('#entry-title').fill('An unfinished story');
  await page.locator('#entry-text').fill('The story continued on the way home.');
  await nav(page, '/plan');
  await nav(page, '/log');
  await expect(page.getByRole('group').filter({ hasText: 'An unfinished story' })).toBeVisible();
  await page.getByRole('link', { name: /First walk/ }).click();
  const edit = page.getByRole('link', { name: 'Edit entry' });
  await edit.click();
  const resume = page.getByRole('link', { name: 'Carry on from your draft' });
  await expect(resume).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await resume.evaluate(link => {
    const box = link.getBoundingClientRect();
    return link.getClientRects().length === 1 && box.left >= 0 && box.right <= innerWidth && box.height >= 44;
  })).toBe(true);
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.setViewportSize({ width: 360, height: 640 });
  await expect(page.locator('#entry-text')).toHaveCount(0);
  await page.getByRole('link', { name: 'Back', exact: true }).click();
  await expect(page.getByText('The original entry.', { exact: true })).toBeVisible();
  await edit.click();
  await resume.click();
  await expect(page.locator('#entry-title')).toHaveValue('An unfinished story');
  await expect(page.locator('#entry-text')).toHaveValue('The story continued on the way home.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page.getByText('The story continued on the way home.', { exact: true })).toBeVisible();
  await edit.click();
  await expect(page.locator('#entry-title')).toHaveValue('An unfinished story');
  await expect(resume).toHaveCount(0);
});

test('a failed check for an unfinished edit keeps the saved entry and the edit separate', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'Drawing', text: 'A sketch.' });
  const edit = page.getByRole('link', { name: 'Edit entry' });
  await edit.click();
  await page.locator('#entry-text').fill('A sketch with new details.');
  await nav(page, '/plan');
  await nav(page, '/log');
  await page.getByRole('link', { name: /Drawing/ }).click();
  const restore = await page.evaluateHandle(() => {
    const prototype = IDBObjectStore.prototype, keys = prototype.getAllKeys;
    prototype.getAllKeys = function (...args: Parameters<IDBObjectStore['getAllKeys']>) {
      if (this.name === 'drafts') throw new DOMException('Draft read interrupted', 'UnknownError');
      return keys.apply(this, args);
    };
    return () => { prototype.getAllKeys = keys; };
  });
  await edit.click();
  await expect(page.getByRole('alert')).toHaveText('Couldn’t load unfinished work. Try reopening this page.');
  await expect(page.locator('#entry-text')).toHaveCount(0);
  await restore.evaluate((reset) => reset());
  await page.getByRole('link', { name: 'Back', exact: true }).click();
  await expect(page.getByText('A sketch.', { exact: true })).toBeVisible();
  await edit.click();
  await page.getByRole('link', { name: 'Carry on from your draft' }).click();
  await expect(page.locator('#entry-text')).toHaveValue('A sketch with new details.');
});

for (const kind of ['journal', 'event'] as const) {
  test('an interrupted autosave warns the writer and retry preserves the ' + kind + ' draft after reload', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await firstRun(page, { name: 'Alex' });
    const event = kind === 'event', route = event ? '/calendar' : '/log';
    await nav(page, route);
    await page.locator('a[href^="' + route + '/new"]').first().click();
    const field = page.locator(event ? '#event-summary' : '#entry-text');
    await expect(field).toBeVisible();
    const restore = await page.evaluateHandle(() => {
      const prototype = IDBObjectStore.prototype, put = prototype.put;
      prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
        if (this.name === 'drafts') throw new DOMException('No space for the draft', 'QuotaExceededError');
        return put.apply(this, args);
      };
      return () => { prototype.put = put; };
    });
    const words = 'Make a bird feeder';
    await field.fill(words);
    const warning = page.getByRole('alert').filter({ hasText: 'Couldn’t update this draft' });
    await expect(warning).toBeVisible({ timeout: 12_000 });
    const retry = page.getByRole('button', { name: 'Try saving this draft again' });
    await retry.click();
    await expect(warning).toBeVisible();
    await expect(field).toHaveValue(words);
    await restore.evaluate((reset) => reset());
    await retry.click();
    await expect(warning).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    await nav(page, '/plan');
    await page.reload();
    await nav(page, route);
    await page.getByRole('link', { name: event ? 'Continue this event' : 'Carry on from your draft' }).click();
    await expect(field).toHaveValue(words);
  });
}

test('a draft survives a single storage interruption on immediate navigation', async ({ page }) => {
  await firstRun(page, { name: 'Alex' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('The very first line');
  await page.evaluate(() => {
    const prototype = IDBObjectStore.prototype, put = prototype.put;
    prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'drafts') {
        prototype.put = put;
        throw new DOMException('Draft write interrupted', 'UnknownError');
      }
      return put.apply(this, args);
    };
  });
  await nav(page, '/plan');
  await nav(page, '/log');
  const resume = page.getByRole('link', { name: 'Carry on from your draft' });
  await expect(resume).toBeVisible();
  await page.reload();
  await resume.click();
  await expect(page.locator('#entry-text')).toHaveValue('The very first line');
});
