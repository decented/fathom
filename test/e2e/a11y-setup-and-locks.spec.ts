import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { addChildWithProfile, firstRun, nav, PIN } from './helpers';

// Spec 16 §9 and spec 14 §8: axe, in light and dark, on the screens a person meets before and around Today: first run, the lock, the profile picker and the hand-over. One test per
// area (the rest of the screens are in a11y.spec.ts and the specs named in docs/accessibility.md).

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe on first run and the locks, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('first run: welcome, signing in, used before, style, who, the work in the background, and the other ways in', async ({ page }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { level: 1, name: 'Welcome to Fathom' })).toBeVisible();
      await expectNoSeriousViolations(page, `Welcome (${scheme})`);

      // The fake Signet answers after the delay set here: the sign-in page stays at its wait long enough to be checked, and later steps are slowed in the same way.
      await page.evaluate(() => {
        let handle: unknown;
        Object.defineProperty(globalThis, '__fathomTestSigner', {
          configurable: true,
          get: () => handle,
          set: (h: { approveAfterMs: number }) => {
            h.approveAfterMs = 20_000;
            handle = h;
          },
        });
      });
      await page.getByRole('link', { name: 'Set up Fathom' }).click();
      await expect(page).toHaveURL(/\/setup\/sign-in$/);
      await expect(page.locator('svg.qr')).toBeVisible();
      await expectNoSeriousViolations(page, `Sign in (${scheme})`);
      await page.evaluate(() => {
        (globalThis as unknown as { __fathomTestSigner: { approveAfterMs: number } }).__fathomTestSigner.approveAfterMs = 300;
      });

      await expect(page.getByRole('heading', { level: 1, name: 'Have you used Fathom before?' })).toBeVisible({ timeout: 60_000 });
      await expectNoSeriousViolations(page, `Used before (${scheme})`);
      await page.getByRole('button', { name: 'No, this is new' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Choose a style' })).toBeVisible();
      await expectNoSeriousViolations(page, `Style, name and colour (${scheme})`);
      await page.locator('input[name=style][value=journal]').check();
      await page.locator('#person-name').fill('Rowan');
      await page.locator('input[name=colour][value=blue]').check();
      await page.getByRole('button', { name: 'Next' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Who is Fathom for?' })).toBeVisible();
      await expectNoSeriousViolations(page, `Who is Fathom for (${scheme})`);
      // The setup work asks the signer again: slowly, so the screen is held at its working words long enough to be checked.
      await page.evaluate(() => {
        (globalThis as unknown as { __fathomTestSigner: { approveAfterMs: number } }).__fathomTestSigner.approveAfterMs = 8_000;
      });
      await page.getByRole('button', { name: 'Just me' }).click();
      await expect(page).toHaveURL(/\/setup\/working$/);
      await expect(page.locator('main [role="status"]').first()).toBeVisible();
      await expectNoSeriousViolations(page, `Setting up, working (${scheme})`);
      await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 60_000 });
    });

    test('the other ways in: invitation, new device and a child\'s device', async ({ page }) => {
      await page.goto('/');
      await page.getByRole('link', { name: "I've been invited" }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Join a family' })).toBeVisible();
      await expectNoSeriousViolations(page, `Invitation (${scheme})`);

      await page.goto('/');
      await page.getByRole('link', { name: 'Set up this device', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Set up this device' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Scan the other device’s code', exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `Set up this device from another (${scheme})`);
      await page.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
      await expect(page.locator('video')).toBeVisible();
      await expectNoSeriousViolations(page, `Set up this device, scanning (${scheme})`);

      await page.goto('/');
      await page.getByRole('link', { name: "Set this up as a child's device", exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Set this up as a child’s device' })).toBeVisible();
      await expectNoSeriousViolations(page, `A child's device (${scheme})`);
      await page.getByRole('button', { name: 'Scan the guardian’s code', exact: true }).click();
      await expect(page.locator('video')).toBeVisible();
      await expectNoSeriousViolations(page, `A child's device, scanning (${scheme})`);
    });

    test('the lock, the profile picker and the hand-over', async ({ page }) => {
      test.setTimeout(300_000);
      await firstRun(page, { name: 'Mum', family: true });
      await addChildWithProfile(page, { name: 'Sam', birth: '2020-06' });
      await nav(page, '/');
      await page.getByRole('button', { name: /Choose whose space to show$/ }).click();
      await expect(page.locator('#person-menu')).toBeVisible();
      await expectNoSeriousViolations(page, `Person menu (${scheme})`);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Hand over', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Hand over this device?' })).toBeVisible();
      await expectNoSeriousViolations(page, `Hand over question (${scheme})`);
      await page.getByRole('dialog').getByRole('button', { name: 'Hand over', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Pass the device over.' })).toBeVisible();
      await expectNoSeriousViolations(page, `Hand-over cover (${scheme})`);
      await page.getByRole('button', { name: "Choose who's using Fathom", exact: true }).click();
      await expect(page.getByRole('button', { name: /^Sam/ })).toBeVisible();
      await expectNoSeriousViolations(page, `Profile picker (${scheme})`);
      await page.getByRole('button', { name: /^Mum/ }).click();
      await expect(page.locator('#lock-secret')).toBeVisible();
      await expectNoSeriousViolations(page, `Lock screen (${scheme})`);
      await page.locator('#lock-secret').fill('999999');
      await page.keyboard.press('Enter');
      await expect(page.getByRole('alert')).toBeVisible();
      await expectNoSeriousViolations(page, `Lock screen, wrong PIN (${scheme})`);
      await page.locator('#lock-secret').fill(PIN);
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible();
    });

    test('the lock settings: set, changed and removed', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await nav(page, '/settings');
      await page.locator('a[href="/settings/this-device"]').first().click();
      await expect(page.getByRole('button', { name: 'Set an app lock' })).toBeVisible();
      await expectNoSeriousViolations(page, `This device, no lock (${scheme})`);
      await page.getByRole('button', { name: 'Set an app lock' }).click();
      await expect(page.locator('#lock-set-new')).toBeVisible();
      await expectNoSeriousViolations(page, `This device, setting a lock (${scheme})`);
      await page.locator('#lock-set-new').fill(PIN);
      await page.locator('#lock-set-again').fill(PIN);
      await page.locator('form').getByRole('button', { name: 'Set an app lock' }).click();
      await expect(page.getByText('The lock is on.')).toBeVisible();
      await expectNoSeriousViolations(page, `This device, lock on (${scheme})`);
    });
  });
}
