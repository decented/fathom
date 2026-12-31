import { expect, test } from './base';
import { expectControlsClearOfBars, expectFocusVisible, expectNoSeriousViolations, expectNoSeriousViolationsWholePage } from './axe';
import { addChildWithProfile, firstRun, nav } from './helpers';

// Habits (spec 08 §7): make one, tick today and yesterday, see the run, find it on Today, change it, stop it and delete it.

test('a habit: add it, tick days, see the run on Today, change how often, stop and delete it', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'Habits', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Habits' })).toBeVisible();
  await expect(page.getByText('No habits yet.')).toBeVisible();

  await page.getByLabel('What do you want to do?').fill('Push-ups');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const box = page.getByRole('checkbox', { name: 'Push-ups' });
  await expect(box).not.toBeChecked();
  await expect(page.locator('.habit .meta').getByText('Every day')).toBeVisible();
  await expect(page.getByLabel('What do you want to do?')).toHaveValue('');

  // Today, by the tick; the last button of the seven is the same day.
  await box.check();
  const days = page.getByRole('group', { name: 'The last seven days of Push-ups' }).getByRole('button');
  await expect(days).toHaveCount(7);
  await expect(days.nth(6)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Done on 1 day')).toBeVisible();
  await expect(page.getByText(/in a row/)).toHaveCount(0);

  // Yesterday, filled in afterwards: two days running.
  await days.nth(5).click();
  await expect(days.nth(5)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('2 days in a row')).toBeVisible();
  await expect(page.getByText('Done on 2 days')).toBeVisible();

  // It is stored, not only drawn.
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'Push-ups' })).toBeChecked();
  await expect(page.getByText('2 days in a row')).toBeVisible();

  // Today shows it with its tick and its run; taking today back leaves yesterday's run of one unsaid.
  await nav(page, '/');
  const todayBox = page.getByRole('checkbox', { name: 'Push-ups' });
  await expect(todayBox).toBeChecked();
  await expect(page.getByText('2 days in a row')).toBeVisible();
  await todayBox.uncheck();
  await expect(todayBox).not.toBeChecked();
  await expect(page.getByText(/in a row/)).toHaveCount(0);
  await page.getByRole('link', { name: 'All habits' }).click();
  await expect(page.getByText('Done on 1 day')).toBeVisible();

  // Three days a week instead.
  await page.getByRole('button', { name: 'Edit Push-ups' }).click();
  await page.getByLabel('How often?').last().selectOption({ label: '3 days a week' });
  await page.getByRole('button', { name: 'Save habit' }).click();
  await expect(page.locator('.habit .meta').getByText('3 days a week')).toBeVisible();
  await expect(page.getByText(/of 3 this week/)).toBeVisible();

  // Stopped: folded away with its days, and gone from Today.
  await page.getByRole('button', { name: 'Edit Push-ups' }).click();
  await page.getByRole('button', { name: 'Stop this habit' }).click();
  await expect(page.getByText('Stopped (1)')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Push-ups' })).toHaveCount(0);
  await nav(page, '/');
  await expect(page.getByRole('heading', { name: 'Habits' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add a habit', exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Push-ups' })).toHaveCount(0);

  // Started again, then deleted.
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'Habits', exact: true }).click();
  await page.getByText('Stopped (1)').click();
  await page.getByRole('button', { name: 'Start again' }).click();
  await expect(page.getByRole('checkbox', { name: 'Push-ups' })).toBeVisible();
  await page.getByRole('button', { name: 'Delete Push-ups' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('No habits yet.')).toBeVisible();
});

test('a guardian sets a habit for a child and sees its days, but cannot tick them', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2015-01' });
  await nav(page, '/plan');
  await page.getByRole('button', { name: /Choose whose space to show$/ }).click();
  await page.locator('#person-menu').getByRole('button', { name: /Sam/ }).click();
  await page.getByRole('link', { name: 'Habits', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Habits for Sam' })).toBeVisible();

  await page.getByLabel('What does Sam want to do?').fill('Reading');
  await page.getByLabel('How often?').selectOption({ label: '5 days a week' });
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('.habit .title')).toHaveText('Reading');
  await expect(page.locator('.habit .meta').getByText('5 days a week')).toBeVisible();
  // The days are Sam's to tick: the guardian has no tick and no day buttons, only what was done.
  await expect(page.getByRole('checkbox', { name: 'Reading' })).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'The last seven days of Reading' }).getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'The last seven days of Reading' }).getByRole('img')).toHaveCount(7);
  await expect(page.getByRole('button', { name: 'Edit Reading' })).toBeVisible();
});

test('Today shows Habits before there are any, and leads to adding the first one', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await nav(page, '/');
  const section = page.getByRole('region', { name: 'Habits', exact: true });
  await expect(section).toContainText('Is there something you want to do every day or every week?');
  await section.getByRole('link', { name: 'Add a habit', exact: true }).click();
  await expect(page).toHaveURL(/\/plan\/habits$/);
  await page.getByLabel('What do you want to do?').fill('Push-ups');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Push-ups' })).toBeVisible();
  await nav(page, '/');
  await section.getByRole('checkbox', { name: 'Push-ups' }).check();
  await expect(section.getByRole('link', { name: 'All habits', exact: true })).toBeVisible();
});

test('by keyboard: a tick and a day keep the focus and show it', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'Habits', exact: true }).click();
  await page.getByLabel('What do you want to do?').fill('Push-ups');
  await page.keyboard.press('Enter');
  const box = page.getByRole('checkbox', { name: 'Push-ups' });
  await expect(box).toBeVisible();
  await box.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('Done on 1 day')).toBeVisible();
  await expect(box).toBeFocused();
  await expect(box).toBeChecked();
  await expectFocusVisible(page, 'A ticked habit');
  // A mask on the box itself would cut its focus ring off, which computed styles do not show.
  expect(await box.evaluate((el) => getComputedStyle(el).maskImage)).toBe('none');

  const day = page.getByRole('group', { name: 'The last seven days of Push-ups' }).getByRole('button').nth(5);
  await day.focus();
  await page.keyboard.press('Space');
  await expect(page.getByText('2 days in a row')).toBeVisible();
  await expect(day).toBeFocused();
});

test('days pressed one straight after another are all saved', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'Habits', exact: true }).click();
  await page.getByLabel('What do you want to do?').fill('Push-ups');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const days = page.getByRole('group', { name: 'The last seven days of Push-ups' });
  await expect(days).toBeVisible();
  // All in one task, so every press after the first lands while a save is out.
  await days.evaluate((el) => el.querySelectorAll('button').forEach((b) => b.click()));
  await expect(page.getByText('7 days in a row')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Done on 7 days')).toBeVisible();
});

// Spec 16 §9, 14 §8: axe on the Habits page and on Today with habits, in light and dark, at desktop and phone widths, with days ticked and the edit form open.
for (const scheme of ['light', 'dark'] as const) {
  for (const size of [{ name: 'desktop', width: 1100, height: 900 }, { name: 'phone', width: 360, height: 740 }]) {
    test.describe(`axe on Habits, ${scheme} colours, ${size.name}`, () => {
      test.use({ colorScheme: scheme, viewport: { width: size.width, height: size.height } });

      test('empty, with habits and ticked days, the edit form, and Today', async ({ page }) => {
        // On a phone the scan is made with the window as tall as the page, and the controls are measured against the bars at the real size (axe.ts).
        const scan = async (label: string): Promise<void> => {
          if (size.name !== 'phone') return expectNoSeriousViolations(page, label);
          await expectNoSeriousViolationsWholePage(page, label);
          await expectControlsClearOfBars(page, label);
        };
        await firstRun(page, { name: 'Riley' });
        await nav(page, '/plan');
        await page.getByRole('link', { name: 'Habits', exact: true }).click();
        await expect(page.getByText('No habits yet.')).toBeVisible();
        await scan(`Habits, empty (${scheme}, ${size.name})`);

        for (const [title, often] of [['Push-ups', 'Every day'], ['Bike ride', '2 days a week']] as const) {
          await page.getByLabel('What do you want to do?').fill(title);
          await page.getByLabel('How often?').first().selectOption({ label: often });
          await page.getByRole('button', { name: 'Add', exact: true }).click();
          await expect(page.getByRole('checkbox', { name: title })).toBeVisible();
        }
        await page.getByRole('checkbox', { name: 'Push-ups' }).check();
        const days = page.getByRole('group', { name: 'The last seven days of Push-ups' }).getByRole('button');
        await days.nth(5).click();
        await expect(page.getByText('2 days in a row')).toBeVisible();
        await scan(`Habits, two habits with ticked days (${scheme}, ${size.name})`);

        await page.getByRole('button', { name: 'Edit Bike ride' }).click();
        await expect(page.getByRole('button', { name: 'Stop this habit' })).toBeVisible();
        await scan(`Habits, the edit form (${scheme}, ${size.name})`);
        await page.getByRole('button', { name: 'Cancel' }).click();

        await nav(page, '/');
        await expect(page.getByRole('heading', { name: 'Habits' })).toBeVisible();
        await scan(`Today with habits (${scheme}, ${size.name})`);
      });
    });
  }
}
