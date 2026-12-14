import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { expectControlsClearOfBars, expectNoSeriousViolations, expectNoSeriousViolationsWholePage } from './axe';
import { firstRun, nav } from './helpers';

// The day plan (spec 08 §8): pick from habits, to-dos and projects, order it, give it times, do it, and write about it.

const day = (page: Page) => page.getByRole('region', { name: 'Your day', exact: true });

async function addHabit(page: Page, title: string, often = 'Every day'): Promise<void> {
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'Habits', exact: true }).click();
  await page.getByLabel('What do you want to do?').fill(title);
  await page.getByLabel('How often?').first().selectOption({ label: often });
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: title })).toBeVisible();
}
async function addProject(page: Page, title: string): Promise<void> {
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill(title);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}
async function addTodo(page: Page, title: string): Promise<void> {
  await nav(page, '/plan');
  await page.getByRole('textbox', { name: 'To-do' }).fill(title);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: new RegExp(title) })).toBeVisible();
}

test('plan the day as a list, put it in order, do it, and write it up from what was done', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await addHabit(page, 'Bike ride', '2 days a week');
  await addProject(page, 'Treehouse');
  await addTodo(page, 'Buy seeds');
  await nav(page, '/');
  const plan = day(page);
  await plan.getByRole('button', { name: 'Plan your day' }).click();
  await expect(plan.getByRole('heading', { name: 'Ready to add' })).toBeFocused();

  // Planning a weekly habit counts it down, and is not doing it.
  await expect(plan.getByText('0 planned, 0 done this week, 2 to go')).toBeVisible();
  await plan.getByRole('button', { name: 'Add Bike ride to your day' }).click();
  await expect(plan.getByText('1 planned, 0 done this week, 1 to go')).toBeVisible();
  await plan.getByRole('button', { name: 'Add Buy seeds to your day' }).click();
  await plan.getByRole('button', { name: 'Add Treehouse to your day' }).click();
  await plan.getByRole('button', { name: 'Add Lunch to your day' }).click();
  await plan.getByLabel('What is it?').fill('Walk the dog');
  await plan.getByRole('button', { name: 'Add this' }).click();
  await plan.getByRole('button', { name: 'Finish adding' }).click();
  const titles = plan.locator('.planned .title');
  await expect(titles).toHaveText(['Bike ride', 'Buy seeds', 'Treehouse', 'Lunch', 'Walk the dog']);

  // The order is the person's, and the button keeps the keyboard's place.
  const up = plan.getByRole('button', { name: 'Move Treehouse up' });
  await up.click();
  await expect(titles).toHaveText(['Bike ride', 'Treehouse', 'Buy seeds', 'Lunch', 'Walk the dog']);
  await expect(up).toBeFocused();
  await page.reload();
  await expect(titles).toHaveText(['Bike ride', 'Treehouse', 'Buy seeds', 'Lunch', 'Walk the dog']);

  // Done: the habit's own tick and the to-do's own tick say the same thing.
  await plan.getByRole('checkbox', { name: 'Bike ride' }).check();
  await expect(page.getByRole('region', { name: 'Habits', exact: true }).getByRole('checkbox', { name: 'Bike ride' })).toBeChecked();
  await plan.getByRole('checkbox', { name: 'Buy seeds' }).check();
  await expect(page.getByText('Ticked: Buy seeds')).toBeVisible();

  // Taking something out leaves the rest.
  await plan.getByRole('button', { name: 'Edit Lunch in your day' }).click();
  await plan.getByRole('button', { name: 'Take out of your day' }).click();
  await expect(titles).toHaveText(['Bike ride', 'Treehouse', 'Buy seeds', 'Walk the dog']);

  // Project time done leads into writing, already linked to the project, with the day to start from.
  await plan.getByRole('checkbox', { name: 'Treehouse' }).check();
  await plan.getByRole('link', { name: 'Write up Treehouse' }).click();
  const recap = page.getByRole('complementary', { name: 'Your day so far' });
  await expect(recap).toContainText('Bike ride');
  await expect(recap).toContainText('Walk the dog');
  await recap.getByRole('button', { name: 'Start with this' }).click();
  await expect(page.locator('#entry-text')).toHaveValue('Done today\n- Bike ride\n- Buy seeds\n- Treehouse\n\nAlso planned\n- Walk the dog\n\n');
  await expect(recap).toHaveCount(0);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Treehouse', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('time blocks: drag a habit onto the day, set a time by hand, split project time, and take a time away', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await addHabit(page, 'Push-ups');
  await addProject(page, 'Treehouse');
  await nav(page, '/');
  const plan = day(page);
  await plan.getByRole('button', { name: 'Plan your day' }).click();
  await plan.getByRole('button', { name: 'Add Treehouse to your day' }).click();
  // Changed to time blocks with the list of things to add still open: they can be dragged from then on.
  await plan.getByRole('button', { name: 'Time blocks' }).click();
  const box = plan.getByRole('group', { name: 'Time blocks', exact: true });
  await expect(box).toBeVisible();

  // The habit waits above the day until it is dragged in. `to` is how far down the visible part of the day it is let go.
  const dragTo = async (from: ReturnType<Page['locator']>, to: number): Promise<void> => {
    await box.evaluate((el) => (el.scrollTop = el.scrollHeight * (9 / 24)));
    await from.scrollIntoViewIfNeeded();
    const a = (await from.boundingBox())!;
    const b = (await box.boundingBox())!;
    await page.mouse.move(a.x + 8, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + 40, a.y + a.height / 2 + 20, { steps: 4 });
    await page.mouse.move(b.x + 120, b.y + to, { steps: 8 });
    await page.mouse.up();
  };
  await dragTo(plan.locator('.tray li', { hasText: 'Push-ups' }), 120);
  const block = box.getByRole('button', { name: /^Push-ups, / });
  await expect(block).toBeVisible();
  await expect(plan.locator('.tray li', { hasText: 'Push-ups' })).toHaveCount(0);
  await expect(plan.getByRole('checkbox', { name: 'Push-ups: done' })).not.toBeChecked();
  await plan.getByRole('button', { name: 'Finish adding' }).click();

  // By hand, with no dragging: project time at ten for an hour and a half, then cut in two.
  await plan.getByRole('button', { name: /^Treehouse, / }).click();
  await plan.getByLabel('Start time').fill('10:00');
  await plan.getByLabel('How long?').selectOption({ label: '1 h 30 min' });
  await plan.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(box.getByRole('button', { name: /^Treehouse, 10/ })).toBeFocused();
  await box.getByRole('button', { name: /^Treehouse, / }).click();
  await plan.getByRole('button', { name: 'Split in two' }).click();
  await expect(box.getByRole('button', { name: /^Treehouse, / })).toHaveCount(2);

  // Dragged up to the part with no time, it loses its time; Escape changes nothing.
  const blockBox = box.locator('.block', { hasText: 'Push-ups' });
  const waiting = plan.getByRole('group', { name: 'Any time today' });
  await blockBox.scrollIntoViewIfNeeded();
  const from = (await blockBox.boundingBox())!;
  await page.mouse.move(from.x + 12, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 12, from.y + 60, { steps: 4 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(box.getByRole('button', { name: /^Push-ups, / })).toHaveCount(1);
  await waiting.scrollIntoViewIfNeeded();
  const again = (await blockBox.boundingBox())!;
  const top = (await waiting.boundingBox())!;
  await page.mouse.move(again.x + 12, again.y + again.height / 2);
  await page.mouse.down();
  await page.mouse.move(again.x + 20, again.y - 20, { steps: 4 });
  await page.mouse.move(top.x + 60, top.y + 20, { steps: 6 });
  await page.mouse.up();
  await expect(waiting.getByRole('button', { name: /^Push-ups, / })).toBeVisible();

  // The choice of view is kept on this device.
  await page.reload();
  await expect(plan.getByRole('button', { name: 'Time blocks' })).toHaveAttribute('aria-pressed', 'true');
  await expect(box.getByRole('button', { name: /^Treehouse, / })).toHaveCount(2);
});

test('a habit\'s length and usual start come with it into the day', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'Habits', exact: true }).click();
  await page.getByLabel('What do you want to do?').fill('Reading');
  await expect(page.getByLabel('How long?')).toHaveValue('15');
  await page.getByLabel('How long?').selectOption({ label: '30 min' });
  await page.getByLabel('Usual start time (optional)').fill('19:30');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('.habit .meta')).toContainText('30 min');
  await nav(page, '/');
  await day(page).getByRole('button', { name: 'Plan your day' }).click();
  await day(page).getByRole('button', { name: 'Add Reading to your day' }).click();
  await expect(day(page).locator('.planned .about')).toContainText('30 min');
  await expect(day(page).locator('.planned .about')).toContainText(/7[:.]30|19[:.]30/);
});

test('parts of Today are hidden and brought back in Settings', async ({ page }) => {
  await firstRun(page, { name: 'Riley' });
  await nav(page, '/');
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Choose what Today shows' }).click();
  const parts = page.getByRole('group', { name: 'What Today shows' });
  await parts.getByRole('checkbox', { name: 'Projects' }).uncheck();
  await parts.getByRole('checkbox', { name: 'Habits' }).uncheck();
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
  // Seen on Today first, so both saves have landed; then again from what is stored.
  await nav(page, '/');
  for (const again of [false, true]) {
    if (again) await page.reload();
    await expect(day(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Habits', exact: true })).toHaveCount(0);
  }
  await page.getByRole('link', { name: 'Choose what Today shows' }).click();
  await parts.getByRole('checkbox', { name: 'Habits' }).check();
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
  await nav(page, '/');
  await expect(page.getByRole('heading', { name: 'Habits', exact: true })).toBeVisible();
});

test.describe('by touch', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test('a finger drags by the grip', async ({ page }) => {
    await firstRun(page, { name: 'Riley' });
    await addHabit(page, 'Push-ups');
    await nav(page, '/');
    const plan = day(page);
    await plan.getByRole('button', { name: 'Plan your day' }).click();
    await plan.getByRole('button', { name: 'Add Lunch to your day' }).click();
    await plan.getByRole('button', { name: 'Finish adding' }).click();
    await plan.getByRole('button', { name: 'Time blocks' }).click();
    const box = plan.getByRole('group', { name: 'Time blocks', exact: true });
    const grip = plan.locator('.tray li', { hasText: 'Push-ups' }).locator('.grip');
    // Near the top of the screen, so the day is on it too.
    await grip.evaluate((el) => { window.scrollBy({ top: el.getBoundingClientRect().top - 160, behavior: 'instant' }); });
    await expect.poll(async () => Math.round((await grip.boundingBox())!.y)).toBeLessThan(200);
    const a = (await grip.boundingBox())!;
    const b = (await box.boundingBox())!;
    const touch = await page.context().newCDPSession(page);
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
      touch.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const [x, y] = [a.x + a.width / 2, a.y + a.height / 2];
    await send('touchStart', x, y);
    const to = { x: b.x + 150, y: Math.min(b.y + 100, 844 - 130) };
    for (let i = 1; i <= 10; i++) await send('touchMove', x + ((to.x - x) * i) / 10, y + ((to.y - y) * i) / 10);
    if (process.env['FATHOM_SHOTS']) await page.screenshot({ path: `${process.env['FATHOM_SHOTS']}/touch-drag.png` });
    await send('touchEnd', 0, 0);
    await expect(box.getByRole('button', { name: /^Push-ups, / })).toBeVisible();
  });
});

for (const scheme of ['light', 'dark'] as const) {
  for (const size of [{ name: 'desktop', width: 1100, height: 900 }, { name: 'phone', width: 360, height: 740 }]) {
    test.describe(`axe on the day plan, ${scheme} colours, ${size.name}`, () => {
      test.use({ colorScheme: scheme, viewport: { width: size.width, height: size.height } });
      test('adding, as a list, as blocks, the edit form and the parts of Today', async ({ page }) => {
        const scan = async (label: string): Promise<void> => {
          const shot = process.env['FATHOM_SHOTS'];
          if (shot) await page.screenshot({ path: `${shot}/${label.replace(/\W+/g, '-')}-${scheme}-${size.name}.png`, fullPage: true });
          if (size.name !== 'phone') return expectNoSeriousViolations(page, `${label} (${scheme}, ${size.name})`);
          await expectNoSeriousViolationsWholePage(page, `${label} (${scheme}, ${size.name})`);
          await expectControlsClearOfBars(page, `${label} (${scheme}, ${size.name})`);
        };
        await firstRun(page, { name: 'Riley' });
        await addHabit(page, 'Bike ride', '2 days a week');
        await addHabit(page, 'Push-ups');
        await addProject(page, 'Treehouse');
        await addTodo(page, 'Buy seeds');
        await nav(page, '/');
        const plan = day(page);
        await expect(plan.getByRole('button', { name: 'Plan your day' })).toBeVisible();
        await scan('Day empty');
        await plan.getByRole('button', { name: 'Plan your day' }).click();
        for (const what of ['Bike ride', 'Treehouse', 'Lunch']) {
          await plan.getByRole('button', { name: `Add ${what} to your day` }).click();
          await expect(plan.locator('.planned .title', { hasText: what })).toBeVisible();
        }
        await scan('Day adding');
        await plan.getByRole('button', { name: 'Finish adding' }).click();
        for (const [what, at] of [['Treehouse', '09:30'], ['Lunch', '10:00']] as const) {
          await plan.getByRole('button', { name: `Edit ${what} in your day` }).click();
          await plan.getByLabel('Start time').fill(at);
          if (what === 'Lunch') await scan('Day edit form');
          await plan.getByRole('button', { name: 'Save', exact: true }).click();
          await expect(plan.getByRole('form')).toHaveCount(0);
        }
        await plan.getByRole('checkbox', { name: 'Treehouse' }).check();
        await scan('Day list');
        await plan.getByRole('button', { name: 'Time blocks' }).click();
        const box = plan.getByRole('group', { name: 'Time blocks', exact: true });
        await box.evaluate((el) => (el.scrollTop = el.scrollHeight * (9 / 24)));
        await scan('Day blocks');
        await page.getByRole('link', { name: 'Choose what Today shows' }).click();
        await expect(page.getByRole('group', { name: 'What Today shows' })).toBeVisible();
        await scan('Today parts');
      });
    });
  }
}
