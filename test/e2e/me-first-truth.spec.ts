import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { makeFixture, tempDir } from './fixtures/exports';
import { addChildWithProfile, firstRun, goOnApart, nav, restoreOver, startRestore, writeEntry } from './helpers';

const sensitive = /anxious|ask coach quietly|birthday present/i;
const childWords = /only you|private|secret|just for you/i;
const soloWords = /family|guardian|child|everyone|sending/i;
const claims = /has read|was read|seen by|delivered/i;
const mainRoutes = ['/', '/log', '/plan', '/calendar', '/timeline'] as const;

const rendered: Record<typeof mainRoutes[number], string> = {
  '/': '#events-h', '/log': '.list .empty, .list section.day', '/plan': '.plan .columns',
  '/calendar': 'ol.days, main .empty', '/timeline': '.timeline .empty, .timeline .month',
};

async function mainRoute(page: Page, href: typeof mainRoutes[number]): Promise<void> {
  await page.locator(`nav[aria-label="Main navigation"] a[href="${href}"]`).first().click();
  await expect.poll(() => new URL(page.url()).pathname).toBe(href);
  await expect(page.locator('main h1').first()).toBeVisible();
  await expect(page.locator(rendered[href]).first()).toBeVisible();
  await expect(page.locator('main').getByText('Loading', { exact: true })).toHaveCount(0);
}

async function screen(page: Page, banned: RegExp, wordlessDom = false): Promise<void> {
  const read = await page.evaluate(() => {
    const body = document.body;
    const clone = body.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('script, style').forEach(node => node.remove());
    return { text: body.innerText, markup: clone.outerHTML };
  });
  expect(read.text).not.toMatch(claims);
  expect(read.text).not.toMatch(banned);
  if (wordlessDom) expect(read.markup).not.toMatch(banned);
}

async function familyDay(page: Page): Promise<void> {
  const file = await makeFixture(tempDir('personal-day'), 'two-guardians.fathom', {
    facts: 0, guardians: { manager: 'Alex', other: 'Jordan' },
  });
  await startRestore(page, file.path);
  await goOnApart(page);
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await restoreOver(page);
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
}

test('guardian writing and to-dos leave the DOM at handover and never appear in the child’s five sections', async ({ page }) => {
  await familyDay(page);
  const words = "Sam's been anxious about the deep-end test. Don't make a big deal of it; ask coach quietly.";
  await writeEntry(page, { title: 'Swimming', text: words });
  await expect(page.locator('main')).toContainText(words);
  await nav(page, '/plan');
  await page.getByRole('textbox', { name: 'To-do' }).fill("Order Ella's birthday present");
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /birthday present/ })).toBeVisible();
  await nav(page, '/');
  await expect(page.locator('.latest')).toContainText('Swimming');
  await page.getByRole('button', { name: 'Hand over', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand over this device?' });
  await expect(dialog).toContainText('Your Fathom locks first.');
  await expect(dialog).not.toContainText(/only you|private/i);
  await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Pass the device over.' })).toBeVisible();
  await expect(page.locator('.frame, #person-menu, .today')).toHaveCount(0);
  await screen(page, sensitive, true);
  await page.getByRole('button', { name: "Choose who's using Fathom" }).click();
  await page.getByRole('button', { name: /^Sam/ }).click();
  for (const route of mainRoutes) {
    await mainRoute(page, route);
    await screen(page, sensitive, true);
    await screen(page, childWords);
  }
  await mainRoute(page, '/log');
  await expect(page.locator('main')).toContainText("They can't change your words.");
  await page.locator('a[href="/log/new"]').first().click();
  const readers = 'Alex and Jordan can read what you write here.';
  await expect(page.locator('main')).toContainText(readers);
  await screen(page, childWords);
  await page.locator('#entry-text').fill('I swam two lengths.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.locator('main')).toContainText(readers);
  await screen(page, childWords);
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(page.locator('main')).toContainText(readers);
  await expect(page.locator('main')).toContainText("They can't change your words.");
  await screen(page, childWords);
  await screen(page, sensitive, true);
  await mainRoute(page, '/plan');
  await page.getByRole('link', { name: 'New project', exact: true }).first().click();
  await page.getByLabel('Project title').fill('Swimming lessons');
  await screen(page, childWords);
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Swimming lessons' })).toBeVisible();
  await expect(page.locator('main')).toContainText('To delete a project, ask Alex and Jordan.');
  await screen(page, childWords);
  await screen(page, sensitive, true);
  for (const name of ['Me', 'App lock', 'Reminders', 'About']) {
    await nav(page, '/settings');
    const link = page.locator('main nav a').filter({ has: page.locator('.index-name', { hasText: new RegExp('^' + name + '$', 'i') }) });
    await link.click();
    await expect(page.locator('main h1').first()).toBeVisible();
    await screen(page, childWords);
    await screen(page, sensitive, true);
  }
});

async function noOverflow(page: Page): Promise<void> {
  const layout = await page.evaluate(() => {
    const { scrollWidth, clientWidth } = document.documentElement;
    const overflowing = scrollWidth > clientWidth ? [...document.querySelectorAll('main *')].flatMap(element => {
      const box = element.getBoundingClientRect();
      const right = Math.round(box.right + scrollX);
      return right > clientWidth ? [element.tagName + '#' + element.id + '.' + element.getAttribute('class') + ' (' + right + ')'] : [];
    }) : [];
    return { scrollWidth, clientWidth, overflowing };
  });
  expect(layout.scrollWidth, layout.overflowing.join(', ')).toBeLessThanOrEqual(layout.clientWidth);
}

async function seeSaveTogether(page: Page): Promise<void> {
  const summary = page.locator('.pre-save');
  const button = page.getByRole('button', { name: 'Save event', exact: true });
  await expect(summary.locator('p')).toHaveCount(2);
  await expect(summary.locator('p').nth(0)).toContainText('Swim');
  await expect(summary.locator('p').nth(1)).toContainText('Only you can see this event.');
  // Scroll the summary and button into the free viewport between the header and the dock.
  await page.evaluate(() => {
    const header = document.querySelector('.masthead')!;
    const top = getComputedStyle(header).position === 'sticky' ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
    const box = document.querySelector('.pre-save')!.getBoundingClientRect();
    window.scrollBy({ top: box.top - top - 4, behavior: 'instant' });
  });
  for (const control of [summary.locator('p').nth(0), summary.locator('p').nth(1), button]) {
    await expect(control).toBeInViewport({ ratio: 1 });
    const uncovered = await control.evaluate(element => {
      const box = element.getBoundingClientRect();
      return [box.top + 1, box.bottom - 1].every(y => {
        const front = document.elementFromPoint(box.left + box.width / 2, y);
        return front !== null && element.contains(front);
      });
    });
    expect(uncovered).toBe(true);
  }
  await noOverflow(page);
}

for (const layout of [{ width: 360, height: 740, text: 200 }, { width: 1280, height: 800, text: 100 }]) {
  test(`Today, navigation and calendar pre-save at ${layout.width}px and ${layout.text}% text`, async ({ page, context }) => {
    await page.setViewportSize({ width: layout.width, height: layout.height });
    await page.emulateMedia({ colorScheme: 'light' });
    await firstRun(page, { name: 'Riley' });
    await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, layout.text);
    await expect(page.getByRole('img', { name: /^Your day,/ })).toBeVisible();
    await noOverflow(page);
    const dock = page.getByRole('navigation', { name: 'Main navigation' });
    const visible = dock.locator('a:visible');
    await expect(visible).toHaveCount(layout.width === 1280 ? 6 : 5);
    const links = await visible.all();
    const destinations = await Promise.all(links.map(link => link.getAttribute('href')));
    expect(destinations).toEqual(layout.width === 1280 ? [...mainRoutes, '/settings'] : [...mainRoutes]);
    for (const link of links) await expect(link).toBeInViewport({ ratio: 1 });
    if (layout.width === 1280) {
      await expect(dock.getByRole('link', { name: 'Settings' })).toBeVisible();
      const first = await page.locator('.day-head').boundingBox(), slip = await page.locator('.slip').boundingBox();
      expect(first!.x + first!.width).toBeLessThanOrEqual(slip!.x);
      expect(Math.abs(first!.y - slip!.y)).toBeLessThan(2);
      await expect(page.locator('.frame')).toHaveAttribute('data-colour', 'blue');
      await expect(page.locator('.frame')).toHaveCSS('background-color', 'rgb(29, 82, 196)');
    }
    await mainRoute(page, '/calendar');
    await page.getByRole('link', { name: 'New event' }).click();
    await page.locator('#event-summary').fill('Swim');
    await seeSaveTogether(page);
    await page.getByRole('button', { name: 'Save event' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
    await screen(page, soloWords);
    await page.getByRole('link', { name: 'Edit event', exact: true }).click();
    await page.locator('#event-summary').fill('Swim before lunch');
    await expect(page.locator('.pre-save')).toContainText('Swim before lunch');
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Swim before lunch' })).toBeVisible();
    await expect(page.getByText(/^Sent\./)).toHaveCount(0);
    await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
    await context.setOffline(false);
  });
}

test('both ways into a child’s day keep the open guardian’s frame and the locked handover', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04', colour: 'Orange' });
  await nav(page, '/');
  const frame = page.locator('.frame');
  await expect(frame).toHaveAttribute('data-colour', 'blue');
  await expect(page.getByRole('button', { name: /^Sam's day/ }).locator('svg')).toHaveAttribute('data-colour', 'orange');
  const colour = await frame.evaluate(element => getComputedStyle(element).backgroundColor);
  await page.getByRole('button', { name: /^Sam's day/ }).click();
  const ribbon = page.getByText("This is Alex's Fathom, not Sam's.", { exact: true });
  await expect(ribbon).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(ribbon).toBeInViewport({ ratio: 1 });
  await expect(frame).toHaveCSS('background-color', colour);
  await expect(page.locator('.brand')).toHaveText("Alex's Fathom");
  await page.getByRole('button', { name: /Choose whose space to show/ }).click();
  await page.locator('#person-menu').getByRole('button', { name: 'Alex (you)', exact: true }).click();
  await expect(ribbon).toHaveCount(0);
  await page.getByRole('button', { name: /Choose whose space to show/ }).click();
  await page.locator('#person-menu').getByRole('button', { name: 'Sam', exact: true }).click();
  await expect(ribbon).toBeVisible();
  await expect(frame).toHaveCSS('background-color', colour);
  await noOverflow(page);
  await page.getByRole('button', { name: 'Hand over to Sam' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Hand over', exact: true }).click();
  await page.getByRole('button', { name: "Choose who's using Fathom" }).click();
  await page.getByRole('button', { name: /^Alex/ }).click();
  await expect(page.locator('input[type="password"]').first()).toBeVisible();
  await expect(frame).toHaveCount(0);
});

test('a child without a profile has a Family door for their plans while the guardian’s own list stays personal', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await nav(page, '/settings');
  await page.locator('a[href="/settings/family"]').first().click();
  await page.locator('#child-name').fill('Ada');
  await page.locator('#child-birth').fill('2018-06');
  await page.getByRole('checkbox', { name: /^Make a profile for them on this device now/ }).uncheck();
  await page.getByRole('button', { name: 'Add child', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Add Ada', exact: true }).click();
  await expect(page.locator('#members-h').locator('..').getByText('Ada', { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await page.getByRole('link', { name: 'New event', exact: true }).click();
  await page.locator('#event-summary').fill('Library visit');
  await page.getByRole('checkbox', { name: 'All-day event', exact: true }).check();
  const participants = page.getByRole('group', { name: 'Who is this event for?', exact: true });
  await participants.getByRole('checkbox', { name: 'Alex', exact: true }).uncheck();
  await participants.getByRole('checkbox', { name: 'Ada', exact: true }).check();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
  await nav(page, '/');
  const door = page.getByRole('button', { name: /^Ada's things/ });
  await expect(door).toContainText('Ada has no profile yet. Until they do, their things live here, in your Fathom.');
  await expect(door).toContainText('Library visit');
  await expect(page.getByRole('region', { name: 'Still to come' })).not.toContainText('Library visit');
  await door.click();
  await expect(page.getByText("This is Alex's Fathom, not Ada's.", { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Still to come' })).toContainText('Library visit');
  await expect(page.getByRole('button', { name: 'Hand over to Ada', exact: true })).toHaveCount(0);
});

test('solo screens keep their personal wording through writing, planning, a first event and Settings', async ({ page }) => {
  await firstRun(page, { name: 'Riley', style: 'journal' });
  const titles = { '/': 'Today', '/log': 'Journal', '/plan': 'Plan', '/calendar': 'Calendar', '/timeline': 'Your story so far' };
  for (const route of mainRoutes) {
    await mainRoute(page, route);
    await screen(page, soloWords);
    await expect(page).toHaveTitle(titles[route]);
  }
  for (const [route, ready] of [
    ['/log/new', '#entry-text'], ['/plan/project/new', '#pf-title'],
    ['/calendar/new', '#event-summary'], ['/settings', '.index'],
    ['/settings/family', 'a[href="/settings/family/add"]'], ['/settings/me', 'input[name="style"]'],
    ['/settings/devices', 'main section'], ['/settings/storage', 'main section'],
    ['/settings/backup', '#backup-actions'], ['/settings/this-device', 'main section'],
    ['/settings/sync', 'main section'], ['/settings/about', 'main section'], ['/settings/reminders', 'main section'],
  ] as const) {
    await page.goto(route);
    await expect(page.locator(ready).first(), route).toBeVisible();
    await screen(page, soloWords);
  }
  await page.goto('/settings/family');
  await page.getByRole('link', { name: 'Add someone' }).click();
  await expect(page).toHaveURL(/\/settings\/family\/add$/);
  await expect(page.getByRole('heading', { name: /add a child/i })).toBeVisible();
});

test('a guardian’s unfinished writing stays in the guardian’s journal when viewing a child', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Plan a birthday present');
  await page.locator('#entry-text').fill('Choose a card');
  await nav(page, '/plan');
  await nav(page, '/log');
  const draft = page.getByText('Plan a birthday present', { exact: true });
  await expect(draft).toBeVisible();
  await page.getByRole('button', { name: /Choose whose space to show/ }).click();
  await page.locator('#person-menu').getByRole('button', { name: 'Sam', exact: true }).click();
  await expect(page.getByText("This is Alex's Fathom, not Sam's.", { exact: true })).toBeVisible();
  await expect(draft).toHaveCount(0);
  await screen(page, sensitive, true);
  await page.getByRole('button', { name: /Choose whose space to show/ }).click();
  await page.locator('#person-menu').getByRole('button', { name: 'Alex (you)', exact: true }).click();
  await expect(draft).toBeVisible();
});
