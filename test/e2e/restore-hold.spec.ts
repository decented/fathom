import { expect, test } from './base';
import { makeFixture, tempDir } from './fixtures/exports';
import { goOnApart, nav, startRestore } from './helpers';

// A press that the app holds because the restore is still finishing is carried out when the restore is done, and its alert never outlives the hold (the alert says "It goes
// ahead by itself as soon as that is done"). The signer is put to sleep the moment Today is on screen (the restore itself needs it, the recovery after Today does too), so the
// recovery waits and the window is as long as the test needs.
test('Add child pressed while the restore is finishing goes ahead by itself once it is done', async ({ page }) => {
  const file = await makeFixture(tempDir('restore-hold'), 'two-guardians.fathom', { facts: 0, guardians: { manager: 'Alex', other: 'Jordan' } });
  const signer = (action: 'asleep' | 'wake') => page.evaluate((a) => {
    (globalThis as unknown as { __fathomTestSigner: { fake: Record<'asleep' | 'wake', () => void> } }).__fathomTestSigner.fake[a]();
  }, action);
  // Armed before the press and run in the page, so there is no gap between Today appearing and the signer going to sleep.
  let armed: Promise<unknown> = Promise.resolve();
  await startRestore(page, file.path, async () => {
    armed = page.evaluate(() => new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (!/^Today/.test(document.querySelector('h1')?.textContent ?? '')) return;
        clearInterval(timer);
        (globalThis as unknown as { __fathomTestSigner: { fake: { asleep(): void } } }).__fathomTestSigner.fake.asleep();
        resolve();
      }, 2);
    }));
  });
  await goOnApart(page);
  await armed;
  await nav(page, '/settings');
  await expect(page.getByRole('status').filter({ hasText: /Finishing your restore/ })).toBeVisible({ timeout: 60_000 });
  await page.locator('a[href="/settings/family"]').first().click();
  await page.locator('#child-name').fill('Sam');
  await page.locator('#child-birth').fill('2016-04');
  const held = page.getByRole('alert').filter({ hasText: 'on hold' });
  await page.getByRole('button', { name: 'Add child' }).click();
  await expect(held).toContainText('It goes ahead by itself as soon as that is done');
  // The person changes the form: the promise would no longer be true, so the alert goes.
  await page.locator('#child-name').fill('Samuel');
  await expect(held).toHaveCount(0);
  await page.getByRole('button', { name: 'Add child' }).click();
  await expect(held).toBeVisible();
  // The restore finishes: the alert goes and the held press is carried out as a fresh press would be.
  await signer('wake');
  await expect(page.getByRole('heading', { name: 'Set your own lock first' })).toBeVisible({ timeout: 60_000 });
  await expect(held).toHaveCount(0);
});
