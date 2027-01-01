import { type Page } from '@playwright/test';
import { expect, test } from './base';
import { expectFocusVisible, expectNoSeriousViolations, expectControlsClearOfBars, expectNoSeriousViolationsWholePage } from './axe';
import { makeFixture, tempDir } from './fixtures/exports';
import { confirmDownload, firstRun, goOnApart, nav, plantRotted, setPin, startRestore, writeEntry } from './helpers';

// Plan Task 21, spec 16 §9: axe, in light and dark, on Today, Log, new entry, Plan, Timeline and every Settings page, with zero serious or critical violations.

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('Today, Log, new entry and Settings', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await writeEntry(page, { title: 'Something to list', text: 'So the Log has a row.' });

      // A to-do due today, so Today has a row with Edit and Delete for the check to measure.
      await nav(page, '/plan');
      await page.getByRole('textbox', { name: 'To-do' }).fill('Buy seeds');
      await page.locator('#quick-date').fill(await page.evaluate(() => new Date().toLocaleDateString('en-CA')));
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(page.getByRole('checkbox', { name: 'Buy seeds' })).toBeVisible();

      await nav(page, '/');
      await expect(page.getByRole('button', { name: 'Edit Buy seeds' })).toBeVisible();
      await expectNoSeriousViolations(page, `Today (${scheme})`);

      await nav(page, '/log');
      await expect(page.getByRole('link', { name: /Something to list/ })).toBeVisible();
      await expectNoSeriousViolations(page, `Log (${scheme})`);

      await page.locator('a[href="/log/new"]').first().click();
      await expect(page.locator('#entry-text')).toBeVisible();
      await expectNoSeriousViolations(page, `New entry, writing (${scheme})`);
      await page.locator('#entry-text').fill('A line, so Done is offered.');
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Ready to save?' })).toBeVisible();
      await expectNoSeriousViolations(page, `New entry, ready to save (${scheme})`);

      await nav(page, '/settings');
      await expectNoSeriousViolations(page, `Settings (${scheme})`);
    });
  });
}

// Spec 16 §9: every page in light and dark.
for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe on the other screens, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('Plan, Timeline and every Settings page', async ({ page }) => {
      await firstRun(page, { name: 'Mum', family: true });
      await nav(page, '/plan');
      await expectNoSeriousViolations(page, `Plan (${scheme})`);
      await nav(page, '/timeline');
      await expectNoSeriousViolations(page, `Timeline (${scheme})`);
      for (const section of ['me', 'family', 'this-device', 'devices', 'storage', 'sync', 'backup', 'about']) {
        await nav(page, '/settings');
        await page.locator(`a[href="/settings/${section}"]`).first().click();
        await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
        await expectNoSeriousViolations(page, `Settings/${section} (${scheme})`);
      }
    });
  });
}

// Round 2: the backup pages (spec 15 §5, 05 §9; plan Tasks 19 and 20), each in the states a person meets, in both colour schemes: Settings > Backup, the restore page (before sign-in, with a file
// chosen, and the managing-guardian question) and the forgotten-lock page (ready and waiting for Signet).
for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe on the backup pages, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('Settings > Backup, after an export has been made', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await nav(page, '/settings');
      await page.locator('a[href="/settings/backup"]').first().click();
      await expect(page.getByRole('heading', { level: 1, name: 'Backup' })).toBeVisible();
      await expectNoSeriousViolations(page, `Backup, never exported (${scheme})`);
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export now' }).click()]);
      expect(download.suggestedFilename()).toMatch(/\.fathom$/);
      await expect(page.getByRole('button', { name: 'The file is there' })).toBeVisible();
      await expectNoSeriousViolations(page, `Backup, download started (${scheme})`);
      await confirmDownload(page);
      await expectNoSeriousViolations(page, `Backup, exported (${scheme})`);
    });

    test('Restore: before signing in, with a file chosen, and at the managing-guardian question', async ({ page }) => {
      await page.goto('/setup/restore');
      await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible();
      await expectNoSeriousViolations(page, `Restore, not signed in (${scheme})`);

      const made = await makeFixture(tempDir('axe-restore'), 'other-manager.fathom', { facts: 2, otherManager: { name: 'Casey' } });
      await startRestore(page, made.path);
      await expect(page.getByRole('heading', { name: 'You won’t see what each other writes' })).toBeVisible({ timeout: 60_000 });
      await expectNoSeriousViolations(page, `Restore, two adults without sync (${scheme})`);
      await goOnApart(page);
      await expect(page.getByRole('heading', { name: 'Is this the right guardian?' })).toBeVisible({ timeout: 60_000 });
      await expectNoSeriousViolations(page, `Restore, managing-guardian question (${scheme})`);
      await page.getByRole('button', { name: 'No, stop' }).click();
      await expect(page.getByText('You did not confirm the guardian, so nothing was restored.')).toBeVisible();
      await expectNoSeriousViolations(page, `Restore, declined with a file chosen (${scheme})`);
    });

    test('Forgotten lock: ready, and waiting for Signet', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await setPin(page);
      await page.reload();
      await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Sign in again' })).toBeVisible();
      await expectNoSeriousViolations(page, `Forgotten lock, ready (${scheme})`);
      // The fake Signet waits 20 seconds before answering, so the page stays at the QR code long enough to be checked (the handle is made when the sign-in first needs it).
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
      await page.getByRole('button', { name: 'Sign in with Signet' }).click();
      await expect(page.locator('svg.qr')).toBeVisible();
      // The same-phone link is Android's only (14 §10): the web build shows the QR alone.
      await expect(page.getByRole('link', { name: 'Open with Signet' })).toHaveCount(0);
      await expectNoSeriousViolations(page, `Forgotten lock, waiting for Signet (${scheme})`);
    });

    test('Forgotten lock: the question at the import, and the question at the last step', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await setPin(page);
      await page.reload();
      await plantRotted(page, 6);
      await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
      await page.getByRole('button', { name: 'Sign in with Signet' }).click();
      await expect(page.getByText(/Can't be read: 6\./)).toBeVisible({ timeout: 90_000 });
      await expectNoSeriousViolations(page, `Forgotten lock, many damaged (${scheme})`);
      await plantRotted(page, 1, { into: 'new', seed: 'only in the new profile' });
      await page.getByRole('button', { name: 'Carry on without them' }).click();
      await expect(page.getByText(/Can't be read: 7\./)).toBeVisible({ timeout: 90_000 });
      await expectNoSeriousViolations(page, `Forgotten lock, many damaged at the last step (${scheme})`);
    });
  });
}

// The same screens on a phone, 360 CSS pixels wide (spec 14 §8): the layout that reaches a thumb, where the 24 pixel target size and the contrast of a narrow layout can differ from
// a desktop window's.
for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe at phone width, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme, viewport: { width: 360, height: 740 } });

    test('Welcome, Today, Journal, new entry, Plan, Calendar, Timeline and Settings with its pages', async ({ page }) => {
      await page.goto('/');
      await expectNoSeriousViolationsWholePage(page, `Welcome, phone (${scheme})`);
      await expectControlsClearOfBars(page, `Welcome, phone (${scheme})`);
      await firstRun(page, { name: 'Mum', family: true });
      await writeEntry(page, { title: 'Something to list', text: 'So the Journal has a row.' });
      for (const href of ['/', '/log', '/plan', '/timeline', '/settings'] as const) {
        await nav(page, href);
        await expectNoSeriousViolationsWholePage(page, `${href} phone (${scheme})`);
        await expectControlsClearOfBars(page, `${href} phone (${scheme})`);
      }
      await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
      await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
      // The Community calendars region joins the page a moment after the heading (its code loads on its own) and changes the page height. The whole-page scan sizes
      // the window to the page as it is when it starts, so it has to start once the page has all its parts: measured without the region, the window is too short and the bottom bar
      // lands over the day's heading and its first row (target-size).
      await expect(page.getByRole('heading', { level: 2, name: 'Community calendars' })).toBeVisible();
      await expect(page.getByRole('link', { name: /Journal entries: 1/ })).toBeVisible();
      await expectNoSeriousViolationsWholePage(page, `Calendar, phone (${scheme})`);
      await expectControlsClearOfBars(page, `Calendar, phone (${scheme})`);
      await page.getByRole('link', { name: 'New event', exact: true }).click();
      await expect(page.locator('#event-summary')).toBeVisible();
      await expectNoSeriousViolationsWholePage(page, `New event, phone (${scheme})`);
      await expectControlsClearOfBars(page, `New event, phone (${scheme})`);
      await nav(page, '/log');
      await page.locator('a[href="/log/new"]').first().click();
      await expect(page.locator('#entry-text')).toBeVisible();
      await expectNoSeriousViolationsWholePage(page, `New entry, phone (${scheme})`);
      await expectControlsClearOfBars(page, `New entry, phone (${scheme})`);
      for (const section of ['me', 'family', 'this-device', 'devices', 'storage', 'sync', 'backup', 'reminders', 'models', 'communities', 'about']) {
        await nav(page, '/settings');
        await page.locator(`a[href="/settings/${section}"]`).first().click();
        await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
        await expectNoSeriousViolationsWholePage(page, `Settings/${section}, phone (${scheme})`);
        await expectControlsClearOfBars(page, `Settings/${section}, phone (${scheme})`);
      }
    });
  });
}

// A solo adult's Family pages differ from a family's (an introduction and one link, then the add-someone page with no member list), and are checked on a phone with both checks.
for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe at phone width, a solo adult's Family pages, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme, viewport: { width: 360, height: 740 } });

    test('Settings/family and Settings/family/add', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await nav(page, '/settings');
      await page.locator('a[href="/settings/family"]').first().click();
      await expect(page.getByRole('link', { name: 'Add someone' })).toBeVisible();
      await expectNoSeriousViolationsWholePage(page, `Settings/family, solo adult, phone (${scheme})`);
      await expectControlsClearOfBars(page, `Settings/family, solo adult, phone (${scheme})`);
      await page.getByRole('link', { name: 'Add someone' }).click();
      await expect(page).toHaveURL(/\/settings\/family\/add$/);
      await expectNoSeriousViolationsWholePage(page, `Settings/family/add, solo adult, phone (${scheme})`);
      await expectControlsClearOfBars(page, `Settings/family/add, solo adult, phone (${scheme})`);
    });
  });
}

// The toast that sticks above the bottom bar (Undo after a tick) follows the bar's real height, not a fixed one. The bar grows with a safe-area inset (the gesture area of a phone;
// the app's own `padding-bottom: env(safe-area-inset-bottom)`, which the test browser reports as 0, so the same padding is put on the bar here) and with enlarged text (two rows of links).
// The Undo button still has to be clear of it, and so does every other control on the page.
for (const [name, prepare, size] of [
  ['with a gesture-area inset of 48px', async (page: Page) => { await page.locator('nav[aria-label="Main navigation"]').evaluate((el) => { el.style.paddingBottom = '48px'; }); }, { width: 360, height: 740 }],
  ['with text at 200%', async (page: Page) => { await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; }); }, { width: 360, height: 800 }],
] as const) {
  test(`on a phone ${name}, the Undo toast sits clear of the bottom bar`, async ({ page }) => {
    await page.setViewportSize(size);
    await firstRun(page, { name: 'Mum' });
    await nav(page, '/plan');
    const before = await page.locator('nav[aria-label="Main navigation"]').evaluate((el) => el.getBoundingClientRect().height);
    await prepare(page);
    // A long list, so that the toast is in the part of the page where it sticks above the bar (a short page leaves it in the flow, clear of the bar by itself).
    for (const title of ['Buy seeds', 'Mend the gate', 'Call the plumber', 'Book the dentist', 'Water the ferns', 'Return the ladder', 'Post the form', 'Clean the gutters', 'Paint the shed', 'Pay the water bill']) {
      await page.getByRole('textbox', { name: 'To-do' }).fill(title);
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(page.getByRole('checkbox', { name: title })).toBeVisible();
    }
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await page.getByRole('checkbox', { name: 'Buy seeds' }).check();
    await expect(page.getByText('Ticked: Buy seeds')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight), 'the page is long enough for the toast to stick').toBeGreaterThan(200);
    const dock = await page.locator('nav[aria-label="Main navigation"]').evaluate((el) => el.getBoundingClientRect().height);
    expect(dock, 'the bottom bar is taller than at the start, so the toast has to follow it').toBeGreaterThan(before + 20);
    const measured = await expectControlsClearOfBars(page, `Plan, Undo toast, ${name}`);
    expect(measured.some((c) => c.includes('"Undo"')), 'the Undo button was among the controls measured').toBe(true);
    await expectNoSeriousViolationsWholePage(page, `Plan, Undo toast, ${name}`);
  });
}

// WCAG 2.4.11: a control the keyboard reaches is never hidden behind the fixed bars (the masthead and the bottom navigation) on a phone. Tab from the top of each screen to the end of it
// and check where the focus is drawn at every stop.
test('on a phone, the keyboard focus is always drawn and never behind a fixed bar', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await firstRun(page, { name: 'Mum', family: true });
  await writeEntry(page, { title: 'Something to list', text: 'So the Journal has a row.' });
  const open: Record<string, () => Promise<void>> = {
    '/': () => nav(page, '/'),
    '/log': () => nav(page, '/log'),
    '/log/new': async () => {
      await nav(page, '/log');
      await page.locator('a[href="/log/new"]').first().click();
    },
    '/plan': () => nav(page, '/plan'),
    '/calendar': () => page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click(),
    '/timeline': () => nav(page, '/timeline'),
    '/settings': () => nav(page, '/settings'),
    '/settings/sync': async () => {
      await nav(page, '/settings');
      await page.locator('a[href="/settings/sync"]').first().click();
    },
  };
  for (const [href, go] of Object.entries(open)) {
    await go();
    await page.locator('main').first().evaluate((el) => (el as HTMLElement).focus({ preventScroll: true }));
    await page.evaluate(() => window.scrollTo(0, 0));
    let checked = 0;
    let leftMain = false;
    for (let presses = 0; presses < 120; presses++) {
      await page.keyboard.press('Tab');
      const inMain = await page.evaluate(() => document.activeElement?.closest('main') !== null);
      if (!inMain && presses > 0) {
        leftMain = true;
        break;
      }
      if (inMain) {
        checked++;
        await expectFocusVisible(page, `${href}, stop ${checked}`);
      }
    }
    expect(checked, `${href}: the keyboard reached a control in the page, and its focus was checked`).toBeGreaterThan(0);
    expect(leftMain, `${href}: the keyboard went through every stop in the page and out of it (checked ${checked}), not stopped at the cap`).toBe(true);
  }
});
