import { expect, test } from './base';
import { firstRun, nav, runBatch, signerRequests, writeEntry } from './helpers';

// Plan Task 21 flow: the timeline shows "Not yet confirmed" until the device's batch is signed, then "Confirmed" (spec 03 §3, 10).
// The batch is due 24 hours after the last one (03 §3), so the page clock is moved on rather than waiting a day.

test('timeline states: not yet confirmed, then confirmed after the batch', async ({ page }) => {
  await page.clock.install();
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'Timeline entry', text: 'Something to confirm.' });
  const batches = async (): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4461').length;
  const before = await batches();

  await nav(page, '/timeline');
  const item = page.locator('li.item', { hasText: 'Timeline entry' });
  await expect(item).toContainText('Not yet confirmed');
  await nav(page, '/');
  await expect(page.getByText('Changes from this device waiting for confirmation: 1')).toBeVisible();

  await runBatch(page);
  await expect.poll(batches, { message: 'the device asked its signer for a batch' }).toBeGreaterThan(before);

  await expect(page.getByText('No changes from this device are waiting for confirmation.')).toBeVisible();
  await nav(page, '/timeline');
  await expect(item).toContainText('Confirmed');
  await expect(item).not.toContainText('Not yet confirmed');
});
