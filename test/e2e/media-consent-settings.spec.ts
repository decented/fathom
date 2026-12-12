import assert from 'node:assert/strict';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { nav, restoreFile } from './helpers';
import { tempDir } from './fixtures/exports';
import { makeStatusFixture } from './fixtures/sync-status';

for (const scheme of ['light', 'dark'] as const) test.describe('media consent in actual Settings, ' + scheme, () => {
  test.use({ colorScheme: scheme });
  // Spec 05 §1 (M4 task 8): the family record that names media servers is the confirmed media warning on every device, so Settings says so and offers no per-profile
  // stop or review (a family declines by naming no media servers). The fixture is a solo adult, so the words are the personal ones.
  test('says the family\'s media servers allow uploads and offers no stop or review', async ({ page }) => {
    await restoreFile(page, await makeStatusFixture(tempDir('media-review-settings-' + scheme), 'mode2'));
    await nav(page, '/settings'); await page.getByRole('navigation', { name: 'Settings sections', exact: true }).locator('a[href="/settings/sync"]').click();
    await expect(page.getByRole('heading', { name: 'Network sync', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Media uploads', exact: true })).toBeVisible();
    await expect(page.getByText('Media uploads are allowed by your media servers.', { exact: true })).toBeVisible();
    await expect(page.getByText(/remove your media servers in Settings, Storage/)).toBeVisible();
    assert.equal(await page.getByRole('button', { name: 'Stop media uploads', exact: true }).count(), 0, 'a profile cannot stop the family record\'s uploads');
    assert.equal(await page.getByRole('button', { name: 'Review media uploads', exact: true }).count(), 0);
    await expectNoSeriousViolations(page, 'Settings, Sync, media uploads (' + scheme + ')');
  });
});
