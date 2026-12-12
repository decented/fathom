import { type Page } from '@playwright/test';
import { expect, test } from './base';
import { firstRun, nav, PIN, setPin } from './helpers';

// Trial 38 on a Pixel 8: a to-do ticked and then undone came back ticked once, after a font-scale change that makes Android recreate the activity (the page reloads and the app asks for
// its lock again). The save model (src/lib/ui/plan/actions.svelte.ts): a tick is saved at once, a `tick` fact committed before the toast appears; the toast's Undo is a SECOND save,
// an `untick` fact; nothing waits for the ten seconds to end. So whatever the person last did is either committed or still in flight when a reload comes.
// This walks a reload, and a close-and-reopen of the page, at each moment around a tick and its Undo, with the lock on as on the phone, and asks that the stored state is what the
// person last did. "Settled" cases reload once the app has shown the result of the action. "In flight" cases cut the page off a set time after the click, while the save may still be
// running: the state shown to the person is only changed once the save has been committed, so what must hold is that a save is either whole or not there, and that from half a second on
// it is there. The one thing no page can do is finish a save when it is unloaded in the very task of the click (0 ms: nothing has been started yet); that case only has to leave a whole
// state. Measured on the desktop build, a sweep of 0, 30, 100, 300, 800 and 2000 ms (tick and Undo, reload and close) kept the person's last action at every delay but 0.

const TITLE = 'Reload to-do';
type Moment = 'right after the tick' | 'during the Undo window' | 'right after Undo';
const MOMENTS: Array<{ moment: Moment; ticked: boolean }> = [
  { moment: 'right after the tick', ticked: true },
  { moment: 'during the Undo window', ticked: true },
  { moment: 'right after Undo', ticked: false },
];

async function unlock(page: Page): Promise<void> {
  await expect(page.locator('#lock-secret')).toBeVisible();
  await page.locator('#lock-secret').fill(PIN);
  await page.locator('#lock-secret').press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Plan' })).toBeVisible({ timeout: 45_000 });
}

async function start(page: Page): Promise<void> {
  await firstRun(page, { name: 'Mum' });
  await setPin(page);
  await nav(page, '/plan');
  await page.getByRole('textbox', { name: 'To-do' }).fill(TITLE);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: TITLE })).toBeVisible();
}

/** What the person sees on Plan once the app is open again. */
async function expectStored(page: Page, ticked: boolean, where: string): Promise<void> {
  if (ticked) {
    await expect(page.getByText(/^Done \(1\)/), `${where}: the to-do is under Done`).toBeVisible();
    await expect(page.getByRole('checkbox', { name: TITLE }), `${where}: it is not open`).toHaveCount(0);
  } else {
    await expect(page.getByRole('checkbox', { name: TITLE }), `${where}: it is open`).toBeVisible();
    await expect(page.getByRole('checkbox', { name: TITLE })).not.toBeChecked();
    await expect(page.getByText(/^Done \(/), `${where}: nothing is under Done`).toHaveCount(0);
  }
}

async function comeBack(page: Page, how: 'reload' | 'close and reopen'): Promise<Page> {
  if (how === 'reload') {
    await page.reload();
    await page.goto('/plan');
    await unlock(page);
    return page;
  }
  const context = page.context();
  await page.close();
  const next = await context.newPage();
  await next.goto('/plan');
  await unlock(next);
  return next;
}

for (const how of ['reload', 'close and reopen'] as const) {
  for (const { moment, ticked } of MOMENTS) {
    test(`a to-do ticked and undone: ${how} ${moment} keeps what the person last did`, async ({ page }) => {
      await start(page);
      await page.getByRole('checkbox', { name: TITLE }).check();
      await expect(page.getByText(`Ticked: ${TITLE}`)).toBeVisible();
      if (moment === 'during the Undo window') await page.waitForTimeout(3000);
      if (moment === 'right after Undo') {
        await page.getByRole('button', { name: 'Undo' }).click();
        await expect(page.getByRole('checkbox', { name: TITLE })).toBeVisible();
      }
      const again = await comeBack(page, how);
      await expectStored(again, ticked, `${how} ${moment}`);
    });
  }

  for (const { what, ms } of [{ what: 'the tick', ms: 0 }, { what: 'the tick', ms: 500 }, { what: 'Undo', ms: 0 }, { what: 'Undo', ms: 500 }] as const) {
    test(`a to-do ticked and undone: ${how} ${ms} ms after ${what} was pressed (save in flight)`, async ({ page }) => {
      await start(page);
      if (what === 'Undo') {
        await page.getByRole('checkbox', { name: TITLE }).check();
        await expect(page.getByText(`Ticked: ${TITLE}`)).toBeVisible();
      }
      const target = what === 'the tick' ? page.getByRole('checkbox', { name: TITLE }) : page.getByRole('button', { name: 'Undo' });
      // Pressed in the page itself, so that the cut-off comes after exactly `ms` and not after the test runner's round trip.
      if (how === 'reload') {
        await target.evaluate((el, delay) => { (el as HTMLElement).click(); setTimeout(() => location.reload(), delay); }, ms);
        await page.waitForTimeout(ms + 1500);
      } else {
        await target.evaluate((el) => (el as HTMLElement).click());
        await page.waitForTimeout(ms);
      }
      const again = how === 'reload' ? page : await (async () => { const context = page.context(); await page.close(); return context.newPage(); })();
      await again.goto('/plan');
      await unlock(again);
      if (ms > 0) await expectStored(again, what === 'the tick', `${how} ${ms} ms after ${what}`);
      else {
        const open = await again.getByRole('checkbox', { name: TITLE }).count();
        const done = await again.getByText(/^Done \(1\)/).count();
        expect(open + done, 'a to-do is on Plan, open or under Done, not both and not neither').toBe(1);
      }
    });
  }
}
