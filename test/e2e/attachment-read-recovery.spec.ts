import { expect, test } from './base';
import { firstRun, nav, png } from './helpers';

// The browser file provider is a stand-in; editor, processing, storage and rendered UI are real.
test('an unreadable photo preserves the draft and earlier photo, then another selection saves and reopens', async ({ page }) => {
  await firstRun(page, { name: 'TEST media recovery' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('TEST attachment recovery');
  await page.locator('#entry-text').fill('TEST words kept when a photo cannot be opened.');
  const attach = async (name: string, width: number, height: number) => {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
    await chooser.setFiles({ name, mimeType: 'image/png', buffer: png(width, height) });
  };
  await attach('TEST earlier.png', 64, 48);
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await page.evaluate(() => {
    const original = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      if (this.name === 'TEST unreadable.png') return Promise.reject(new DOMException('TEST private provider details', 'NotReadableError'));
      return original.call(this);
    };
  });
  await attach('TEST unreadable.png', 16, 16);
  await expect(page.getByText('That file could not be opened. Choose it again or choose another file.', { exact: true })).toBeVisible();
  await expect(page.getByText('TEST private provider details', { exact: false })).toHaveCount(0);
  await expect(page.locator('#entry-title')).toHaveValue('TEST attachment recovery');
  await expect(page.locator('#entry-text')).toHaveValue('TEST words kept when a photo cannot be opened.');
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Add a photo' })).toBeEnabled();
  await attach('TEST retry.png', 32, 24);
  await expect(page.locator('ul.attached li')).toHaveCount(2);
  await expect(page.getByText('That file could not be opened. Choose it again or choose another file.', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await page.reload();
  await expect(page.getByText('TEST words kept when a photo cannot be opened.', { exact: true })).toBeVisible();
  const photos = page.getByRole('img', { name: 'Attached photo' });
  await expect(photos).toHaveCount(2);
  await expect.poll(() => photos.evaluateAll(images => images.map(image => (image as HTMLImageElement).naturalWidth).sort((a, b) => a - b))).toEqual([32, 64]);
});
