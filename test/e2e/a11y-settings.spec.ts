import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { firstRun, handOver, nav, PIN } from './helpers';

// Spec 16 §9: axe, in light and dark, on Settings and every Settings page: the ones a solo adult has that a11y.spec.ts does not reach (reminders, models, communities, the other-device
// pages), then a family's pages with a child in it, and a child's own short list of pages.

async function openSection(page: import('@playwright/test').Page, id: string): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${id}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${id}$`));
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe on the rest of Settings, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('a solo adult: reminders, models, communities, this device, signing in again and setting up another device', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      for (const id of ['reminders', 'communities']) {
        await openSection(page, id);
        await expectNoSeriousViolations(page, `Settings/${id} (${scheme})`);
      }
      await openSection(page, 'models');
      await expectNoSeriousViolations(page, `Settings/models (${scheme})`);
      // Model connections: the form, and a saved connection (the feature assignments need a model server and are in journal-models.spec.ts).
      await page.getByRole('button', { name: 'Add connection' }).click();
      await expectNoSeriousViolations(page, `Settings/models, the connection form (${scheme})`);
      await page.getByLabel('Connection name').fill('Writing device');
      await page.getByLabel('Where the model runs').selectOption('device');
      await page.getByLabel('On-device runtime').selectOption('llama-cpp');
      await page.getByLabel('Model API address').fill('https://localhost:1/v1');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Find models on Writing device' })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings/models, a connection saved (${scheme})`);
      await nav(page, '/settings');
      await page.locator('a[href="/settings/device-setup"]').first().click();
      await expect(page.getByRole('heading', { level: 1, name: 'Add another device' })).toBeVisible();
      // Without network sync there is nothing to set up over, and the page says so; the code and the words are checked in device-add.spec.ts.
      await expect(page.getByText('Turn on sync first, in Settings, Storage. A new device gets your data through sync.', { exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings, add another device, sync off (${scheme})`);
      await page.goto('/settings/this-device/connect');
      await expect(page.getByRole('heading', { level: 1, name: 'Connect to Signet again' })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings/this-device/connect (${scheme})`);
      // A solo adult's Family pages: the introduction and one link, then the add-someone page without the member list.
      await openSection(page, 'family');
      await expect(page.getByRole('link', { name: 'Add someone' })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings/family, solo adult (${scheme})`);
      await page.getByRole('link', { name: 'Add someone' }).click();
      await expect(page).toHaveURL(/\/settings\/family\/add$/);
      await expectNoSeriousViolations(page, `Settings/family/add, solo adult (${scheme})`);
    });

    test('a family: Family with a child, the child form, the remove question, and the child\'s own pages', async ({ page }) => {
      test.setTimeout(300_000);
      await firstRun(page, { name: 'Mum', family: true });
      await openSection(page, 'family');
      await expectNoSeriousViolations(page, `Settings/family, no child yet (${scheme})`);
      // Adding a child, step by step as addChildWithProfile does it, with the screens on the way checked.
      await page.evaluate(() => {
        (globalThis as unknown as { __fathomTestSigner: { approveAfterMs: number } }).__fathomTestSigner.approveAfterMs = 300;
      });
      await page.locator('#child-name').fill('Sam');
      await page.locator('#child-birth').fill('2020-06');
      await expectNoSeriousViolations(page, `Settings/family, the add-child form filled in (${scheme})`);
      await page.getByRole('button', { name: 'Add child' }).click();
      await expect(page.getByRole('heading', { name: 'Set your own lock first' })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings/family, set your own lock first (${scheme})`);
      await page.locator('#lockfirst-new').fill(PIN);
      await page.locator('#lockfirst-again').fill(PIN);
      await page.getByRole('button', { name: 'Set the lock and continue' }).click();
      await expect(page.getByRole('button', { name: 'Add Sam', exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings/family, the add-child question (${scheme})`);
      await page.getByRole('button', { name: 'Add Sam', exact: true }).click();
      const listDevice = page.getByRole('button', { name: 'List the device' });
      const profileMade = page.getByRole('button', { name: "Remove Sam's profile from this device" });
      let listed = false;
      await expect(async () => {
        if (await listDevice.isVisible()) {
          if (!listed) {
            listed = true;
            await expectNoSeriousViolations(page, `Settings/family, list the child's device (${scheme})`);
          }
          await listDevice.click();
        }
        await expect(profileMade).toBeVisible({ timeout: 1000 });
      }).toPass({ timeout: 60_000, intervals: [250, 500, 1000] });
      await expect(page.getByRole('button', { name: "Remove Sam's profile from this device" })).toBeVisible();
      await expectNoSeriousViolations(page, `Settings/family, a child with a profile (${scheme})`);
      await page.getByRole('button', { name: "Remove Sam's profile from this device" }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectNoSeriousViolations(page, `Settings/family, the remove-profile question (${scheme})`);
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
      // The pages for setting up the child's own device need network sync; child-device.spec.ts checks them.
      for (const id of ['devices', 'storage', 'sync', 'me']) {
        await openSection(page, id);
        await expectNoSeriousViolations(page, `Settings/${id}, with a child (${scheme})`);
      }

      await handOver(page);
      await page.getByRole('button', { name: /^Sam/ }).click();
      await expect(page.getByRole('button', { name: /^Sam\. Choose whose space to show/ })).toBeVisible();
      await nav(page, '/');
      await expectNoSeriousViolations(page, `Today, a child's (${scheme})`);
      await nav(page, '/settings');
      await expectNoSeriousViolations(page, `Settings, a child's list (${scheme})`);
      for (const id of ['me', 'this-device', 'reminders', 'about']) {
        await openSection(page, id);
        await expectNoSeriousViolations(page, `Settings/${id}, a child's (${scheme})`);
      }
    });
  });
}
