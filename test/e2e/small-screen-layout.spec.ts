import { expect, test } from "./base";
import { addChildWithProfile, firstRun, nav, png } from "./helpers";

async function fits(page: Parameters<typeof nav>[0], label: string) {
  const result = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const offenders = [...document.querySelectorAll('body *')].filter(element => {
      const style = getComputedStyle(element), r = element.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && (r.right > width + 1 || r.left < -1) && !element.closest('svg') && !element.matches('.skip');
    }).slice(0, 12).map(element => ({ tag: element.tagName, class: element.className, text: element.textContent?.slice(0, 100), rect: element.getBoundingClientRect().toJSON() }));
    return { width, scrollWidth: document.documentElement.scrollWidth, offenders };
  });
  if (result.scrollWidth > result.width + 1) await page.screenshot({ path: test.info().outputPath(label.replaceAll('/', '_') + '.png'), fullPage: true });
  await test.info().attach(label, { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  expect(result.scrollWidth, label + ' has no page-wide horizontal overflow: ' + JSON.stringify(result.offenders)).toBeLessThanOrEqual(result.width + 1);
}

test.use({ isMobile: true, hasTouch: true });

for (const width of [320, 390]) {
 test.describe('small screen ' + width, () => {
  test.use({ viewport: { width, height: width === 320 ? 640 : 844 } });

test('daily navigation fits narrow screens and enlarged text', async ({ page }) => {
  await firstRun(page, { name: 'TEST Phone Layout Guardian' });
  await fits(page, 'initial-long-name');
  for (const largeText of [false, true]) {
    if (largeText) {
      await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe('20px');
    }
    for (const path of ['/', '/log', '/plan', '/timeline'] as const) {
      await test.step('navigate ' + path + ' text=' + largeText, async () => { await nav(page, path); }); await fits(page, path.replaceAll('/', '_') + (largeText ? '-large' : '-normal'));
    }
    await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').click();
    await expect(page.getByRole('heading', { name: 'Calendar', exact: true })).toBeVisible();
    await fits(page, 'calendar' + (largeText ? '-large' : '-normal'));
    await page.getByRole('button', { name: /Choose whose space to show/ }).click();
    await fits(page, 'profile-menu' + (largeText ? '-large' : '-normal'));
    await page.locator('#person-menu').getByRole('link', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await fits(page, 'settings' + (largeText ? '-large' : '-normal'));
  }
});

test('writing with a photo remains usable in a short viewport and saves', async ({ page }) => {
  await firstRun(page, { name: 'TEST Writer' });
  await nav(page, '/log'); await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('TEST narrow-screen photo note');
  await page.locator('#entry-text').fill('TEST writing remains visible and the save controls can be reached.');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
  await chooser.setFiles({ name: 'TEST layout.png', mimeType: 'image/png', buffer: png(64, 48) });
  await expect(page.locator('ul.attached li')).toHaveCount(1);
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 480 });
  await fits(page, 'short-composer');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ready to save?', exact: true })).toBeVisible();
  await fits(page, 'short-save-preview');
  await page.locator('.actions button.primary').click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(page.getByText('TEST writing remains visible and the save controls can be reached.', { exact: true })).toBeVisible();
  await expect.poll(() => page.getByRole('img', { name: 'Attached photo' }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(64);
  await fits(page, 'saved-photo-note');
});

test('a person mark in the Sunday column leaves the month and week no wider than the screen', async ({ page }) => {
  await firstRun(page, { name: 'TEST Sunday' });
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').click();
  await page.locator('#calendar-date').fill('2030-06-16'); // a Sunday, the last column of the week
  await expect(page).toHaveURL(/date=2030-06-16/);
  await page.getByRole('link', { name: 'New event', exact: true }).click();
  await page.locator('#event-summary').fill('TEST Sunday lunch');
  await page.locator('#event-zone').fill('Europe/London');
  await page.getByRole('group', { name: 'Who is this event for?' }).getByRole('checkbox', { name: 'TEST Sunday' }).check();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'TEST Sunday lunch', exact: true })).toBeVisible();
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').click();
  await page.locator('#calendar-date').fill('2030-06-16');
  const views = page.getByRole('navigation', { name: 'Calendar view', exact: true });
  for (const mode of ['Month', 'Week']) {
    await views.getByRole('link', { name: mode, exact: true }).click();
    await expect(views.getByRole('link', { name: mode, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.days .calendar-row')).toHaveCount(1);
    const size = await page.evaluate(() => ({ width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    expect(size.scrollWidth, mode + ' does not widen the page').toBeLessThanOrEqual(size.width + 1);
  }
});

test('calendar creation and view controls fit narrow screens', async ({ page }) => {
  await firstRun(page, { name: 'TEST Calendar' });
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').click();
  await page.locator('#calendar-date').fill('2030-06-11');
  await expect(page).toHaveURL(/date=2030-06-11/);
  await page.getByRole('link', { name: 'New event', exact: true }).click();
  await page.locator('#event-summary').fill('TEST narrow-screen appointment');
  await page.locator('#event-description').fill('TEST calendar description.');
  await page.locator('#event-start-time').fill('14:30');
  await page.locator('#event-zone').fill('Europe/London');
  await fits(page, 'calendar-form');
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Set up your calendar', exact: true })).toBeVisible();
  await fits(page, 'calendar-audience-dialog');
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'TEST narrow-screen appointment', exact: true })).toBeVisible();
  await fits(page, 'calendar-detail');
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').click();
  await page.locator('#calendar-date').fill('2030-06-11');
  await expect(page).toHaveURL(/date=2030-06-11/);
  const views = page.getByRole('navigation', { name: 'Calendar view', exact: true });
  for (const mode of ['Month', 'Week', 'Day', 'Agenda']) {
    await views.getByRole('link', { name: mode, exact: true }).click();
    await expect(views.getByRole('link', { name: mode, exact: true })).toHaveAttribute('aria-current', 'page');
    await fits(page, 'calendar-' + mode);
  }
});

 });
}

// Spec15 sections remain readable when enlarged text reduces available content width.
const name = 'TEST' + 'W'.repeat(36); // exactly the public name field's 40-character limit
for (const width of [320, 900, 1100]) for (const textPercent of [100, 200]) {
  test.describe(`${width}px, ${textPercent}% text`, () => {
    test.use({ viewport: { width, height: 800 }, isMobile: width < 600, hasTouch: width < 600 });
    test('maximum-length name stays readable in the person menu', async ({ page }) => {
      await firstRun(page, { name });
      await page.evaluate(size => { document.documentElement.style.fontSize = size + '%'; }, textPercent);
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(textPercent === 200 ? '32px' : '16px');
      // Font changes can settle size queries before their next painted frame.
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await fits(page, 'Today at maximum name and enlarged text');
      const headings = await page.locator('.columns section h2').evaluateAll(elements => elements.map(e => {
        const range = document.createRange(); range.selectNodeContents(e);
        return { box: e.getBoundingClientRect().toJSON(), text: range.getBoundingClientRect().toJSON() };
      }));
      for (const heading of headings) {
        expect(heading.text.left).toBeGreaterThanOrEqual(heading.box.left - 1);
        expect(heading.text.right).toBeLessThanOrEqual(heading.box.right + 1);
      }
      for (let a = 0; a < headings.length; a++) for (let b = a + 1; b < headings.length; b++) {
        const one = headings[a]!.text, two = headings[b]!.text;
        expect(one.right <= two.left || two.right <= one.left || one.bottom <= two.top || two.bottom <= one.top, 'Today section headings remain separate').toBe(true);
      }
      await page.getByRole('button', { name: name + '. Choose whose space to show', exact: true }).click();
      const menu = page.locator('#person-menu');
      await expect(menu.getByRole('button', { name: name + ' (you)', exact: true })).toBeVisible();
      const geometry = await menu.evaluate(element => {
        const label = element.querySelector('.name')!;
        return { rect: element.getBoundingClientRect().toJSON(), width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, labelWidth: label.clientWidth, labelScrollWidth: label.scrollWidth, labelHeight: label.clientHeight, labelScrollHeight: label.scrollHeight };
      });
      await test.info().attach('maximum-name-geometry', { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' });
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
      expect(geometry.rect.left).toBeGreaterThanOrEqual(0);
      expect(geometry.rect.right).toBeLessThanOrEqual(geometry.width + 1);
      expect(geometry.labelScrollWidth).toBeLessThanOrEqual(geometry.labelWidth + 1);
      expect(geometry.labelScrollHeight).toBeLessThanOrEqual(geometry.labelHeight + 1);
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await test.info().attach('maximum-name-menu', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
      await menu.getByRole('link', { name: 'Settings', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
      await page.locator('nav[aria-label="Main navigation"] a[href="/"]').first().click();
      await expect(page.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
    });
  });
}

for (const { width, height } of [{ width: 320, height: 480 }, { width: 390, height: 640 }]) {
  for (const textPercent of [100, 200]) {
    test(`guardian can reach Settings at ${width}x${height} with ${textPercent}% text`, async ({ page }) => {
      // The shared child setup fixture enters Settings through the desktop sidebar.
      await page.setViewportSize({ width: 1100, height: 900 });
      await firstRun(page, { name, family: true });
      await addChildWithProfile(page, { name: 'TEST Child', birth: '2016-04' });
      await nav(page, '/');
      await page.setViewportSize({ width, height });
      await page.evaluate(size => { document.documentElement.style.fontSize = size + '%'; }, textPercent);
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(textPercent === 200 ? '32px' : '16px');
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

      await page.getByRole('button', { name: name + '. Choose whose space to show', exact: true }).tap();
      const menu = page.locator('#person-menu');
      await expect(menu.getByRole('button', { name: 'TEST Child', exact: true })).toBeVisible();
      const settings = menu.getByRole('link', { name: 'Settings', exact: true });
      await expect(menu).toBeInViewport({ ratio: 1 });
      if (await menu.evaluate(element => element.scrollHeight > element.clientHeight)) {
        await menu.hover();
        await page.mouse.wheel(0, height * 2);
        await expect.poll(() => menu.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      }
      await expect(settings).toBeInViewport({ ratio: 1 });
      await test.info().attach('short-guardian-menu', { body: await page.screenshot(), contentType: 'image/png' });
      await settings.tap();
      await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    });
  }
}
