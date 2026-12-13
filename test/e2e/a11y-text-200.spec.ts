import { type Page } from '@playwright/test';
import { expect, test } from './base';
import { expectFocusRingClearOfBars } from './axe';
import { addChildWithProfile, firstRun, nav, writeEntry } from './helpers';

// Trial 37 on a real Pixel 8 (412 by 915 CSS pixels, gesture navigation) found three layout faults the earlier checks let through:
//  1. keyboard Tab to "Done (4)" on Plan scrolled it so its box ended exactly at the top of the bottom bar, hiding the bottom of its focus ring (and "New project" did the same at
//     text 200%): the check that every control CAN be scrolled clear did not show that the focus's own scroll leaves the ring clear;
//  2. at text 200% the bottom bar's labels broke inside a word ("Captai/n's/Log");
//  3. at text 200% the "Now" flag on Today overlapped the date.
// These run at the real phone size and at a small one, at normal text and at 200%.

const SIZES = [
  { name: 'Pixel 8', width: 412, height: 915 },
  { name: 'small phone', width: 360, height: 640 },
] as const;
const SCALES = [
  { name: 'normal text', percent: 100 },
  { name: 'text at 200%', percent: 200 },
] as const;

async function setText(page: Page, percent: number): Promise<void> {
  await page.evaluate((value) => { document.documentElement.style.fontSize = `${value}%`; }, percent);
}

for (const [path, title, first] of [
  ['/setup', 'Welcome to Fathom', 'Set up Fathom'],
  ['/setup/restore', 'Restore from a file', 'Sign in with Signet'],
] as const) {
  test(`direct entry at ${path} keeps the heading focused after the first render`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(path);
    const heading = page.getByRole('heading', { level: 1, name: title });
    await expect(heading).toBeVisible();
    // On a direct visit the router can reset focus after the heading first takes it.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(heading).toBeFocused({ timeout: 2500 });
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: first, exact: true })).toBeFocused();
  });
}

test('a welcome screen with the first choice below the fold offers a keyboard shortcut without starting setup', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/setup');
  const first = page.getByRole('link', { name: 'Set up Fathom', exact: true });
  const jump = page.getByRole('button', { name: 'Jump to options' });
  await expect(first).toBeVisible();
  await setText(page, 200);
  await expect(first).not.toBeInViewport();
  await expect(jump).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(jump).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(page).toHaveURL(/\/setup$/);
  // Leave the second link at the bottom of the screen, with its description just below the fold.
  const add = page.getByRole('link', { name: 'Set up this device', exact: true });
  const hint = page.locator('#add-device-help');
  await add.evaluate(link => window.scrollBy({ top: link.getBoundingClientRect().bottom - innerHeight + 4, behavior: 'instant' }));
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(hint).not.toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(hint).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await setText(page, 100);
  await expect(jump).toHaveCount(0);
  await expect(first).toBeInViewport({ ratio: 1 });
});

test('the welcome screen explains how to add this device at 200% text on a small phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/setup');
  const add = page.getByRole('link', { name: 'Set up this device', exact: true });
  await expect(add).toBeVisible();
  await setText(page, 200);
  const hint = 'Scan the Fathom code on your other device.';
  await expect(add).toHaveAccessibleDescription(hint);
  const help = page.getByText(hint, { exact: true });
  await expect(help).toBeVisible();
  await page.getByRole('link', { name: 'Set up Fathom', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(help).toBeInViewport({ ratio: 1 });
  // Moving back from Restore must keep the whole explanation in view too, even if just the link was already visible.
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Restore from a file', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(help).toBeInViewport({ ratio: 1 });
  // When there is too little height for both, keep the focused link fully visible.
  await page.setViewportSize({ width: 320, height: 240 });
  await page.getByRole('link', { name: 'Set up Fathom', exact: true }).focus();
  await add.evaluate(link => window.scrollBy({ top: link.getBoundingClientRect().top - innerHeight + 40, behavior: 'instant' }));
  await page.keyboard.press('Tab');
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/setup\/device$/);
  await expect(page.getByRole('button', { name: 'Scan the other device’s code' })).toBeVisible();
});

test('small screens leave room to type and keep the guardian warning in a child view at 200% text', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await firstRun(page, { name: 'Alex', family: true });
  await nav(page, '/log');
  await setText(page, 200);
  const write = page.locator('a[href="/log/new"]').first();
  await write.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  const voice = page.locator('a[href="/log/new?voice=1"]').first();
  await expect(voice).toBeFocused();
  await expectFocusRingClearOfBars(page, 'Speak at 320px');
  await write.click();
  const title = page.locator('#entry-title');
  await expect(title).toBeVisible();
  const uncovered = async (target: typeof title) => {
    await target.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await expect.poll(() => target.evaluate(el => {
      const box = el.getBoundingClientRect();
      const dock = document.querySelector('.frame > .nav')!;
      const header = document.querySelector('.frame > .masthead')!;
      const top = Math.max(0, header.getBoundingClientRect().bottom);
      const bottom = Math.min(innerHeight, dock.getBoundingClientRect().top);
      return bottom - top >= innerHeight * .45 && box.left >= 0 && box.right <= innerWidth
        && [box.top + 1, box.bottom - 1].every(y => el.contains(document.elementFromPoint(box.left + box.width / 2, y)));
    })).toBe(true);
  };
  await uncovered(page.locator('#entry-date').first());
  await uncovered(title);
  await title.fill('River walk');
  await page.setViewportSize({ width: 568, height: 320 });
  await uncovered(title);
  await expect(title).toHaveValue('River walk');
  await page.setViewportSize({ width: 360, height: 640 });
  await setText(page, 100);
  await nav(page, '/plan');
  await expect(page.locator('.masthead')).toHaveCSS('position', 'sticky');
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04', colour: 'Orange' });
  await nav(page, '/');
  await page.getByRole('button', { name: /^Sam's day/ }).click();
  await nav(page, '/plan');
  await setText(page, 200);
  const warning = page.getByText("This is Alex's Fathom, not Sam's.", { exact: true });
  const project = page.getByRole('link', { name: 'New project', exact: true });
  await expect(warning).toBeVisible();
  await expect(project).toBeVisible();
  await uncovered(project);
  await expect(warning).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: 'Hand over to Sam' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(warning).toBeVisible();
});

test('large text keeps journal search, deadlines, settings and evidence files within the phone screen', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await firstRun(page, { name: 'Rowan', family: true });
  for (const [path, ready] of [
    ['/log', '#log-search'], ['/plan', '#quick-date'], ['/settings/about', '#ab-source'],
    ['/settings/me', '#timestamps-h'], ['/settings/reminders', '#reminder-lead'], ['/verify', '#verify-file'],
  ] as const) {
    await page.goto(path);
    await expect(page.locator(ready)).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const [width, height, percent] of [[320, 568, 100], [320, 568, 200], [360, 640, 200]] as const) {
      await page.setViewportSize({ width, height });
      await setText(page, percent);
      const context = path + ' at ' + width + 'px and ' + percent + '% text';
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { message: context }).toBeLessThanOrEqual(width);
      const cut = await page.locator('main').first().evaluate(main => [...main.querySelectorAll('a, button, input, select')]
        .filter(element => {
          const box = element.getBoundingClientRect();
          return box.width > 2 && (box.left < -1 || box.right > innerWidth + 1);
        }).map(element => element.id || element.tagName));
      expect(cut, context).toEqual([]);
    }
    if (path === '/plan') {
      const title = page.locator('#quick-title');
      expect((await title.boundingBox())!.width).toBeGreaterThan(150);
      await title.fill('Write a letter');
      await page.locator('#quick-date').fill('2027-01-21');
      await expect(page.locator('#quick-kind')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    }
  }
});

test('Tab shows a tall Settings link from the start when its first lines are already visible', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await firstRun(page, { name: 'Alex', family: true });
  await nav(page, '/settings');
  await setText(page, 200);
  const previous = page.locator('main a[href="/settings/reminders"]');
  const models = page.locator('main a[href="/settings/models"]');
  await expect(models).toBeVisible();
  await previous.focus();
  // Firefox can leave a tall link where it is if its first few lines are visible above the dock.
  const initial = await models.evaluate((link) => {
    const dock = document.querySelector('.frame > .nav')!;
    window.scrollBy({ top: link.getBoundingClientRect().top - dock.getBoundingClientRect().top + 150, behavior: 'instant' });
    return dock.getBoundingClientRect().top - link.getBoundingClientRect().top;
  });
  expect(Math.abs(initial - 150)).toBeLessThanOrEqual(1);
  await expect(previous).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(models).toBeFocused();
  const ring = await expectFocusRingClearOfBars(page, 'tall Model connections link');
  expect(ring.tall).toBe(true);
  const offset = await models.evaluate((link) => {
    const header = document.querySelector('.frame > .masthead')!;
    return link.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
  });
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(offset).toBeLessThanOrEqual(16);
  await page.keyboard.press('Shift+Tab');
  await expect(previous).toBeFocused();
  await expectFocusRingClearOfBars(page, 'return to Reminders');
});

// A long Plan (nine to-dos, four ticked), as the trial had it: "Done (4)" and "New project" sit at the end of the page.
async function seedPlan(page: Page): Promise<void> {
  await nav(page, '/plan');
  for (let i = 1; i <= 9; i++) {
    await page.getByRole('textbox', { name: 'To-do' }).fill(`Trial to-do ${i}`);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('checkbox', { name: `Trial to-do ${i}` })).toBeVisible();
  }
  for (const i of [1, 2, 5, 6]) await page.getByRole('checkbox', { name: `Trial to-do ${i}` }).check();
  await expect(page.getByText(/^Done \(4\)/)).toBeVisible();
}

for (const size of SIZES) {
  for (const scale of SCALES) {
    test(`on a ${size.name} (${size.width} by ${size.height}) with ${scale.name}, Tab always leaves the whole focus ring clear of the fixed bars`, async ({ page }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      await firstRun(page, { name: 'Mum', family: true });
      await writeEntry(page, { title: 'Something to list', text: 'So the Journal has a row.' });
      await seedPlan(page);
      await setText(page, scale.percent);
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
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        // Forward from the top of the page (controls arrive from below, against the bottom bar), then back with Shift+Tab from the end (controls arrive from above, against the masthead).
        const walk = async (key: 'Tab' | 'Shift+Tab'): Promise<{ stops: string[]; exempt: string[]; left: boolean }> => {
          const stops: string[] = [];
          const exempt: string[] = [];
          for (let presses = 0; presses < 150; presses++) {
            await page.keyboard.press(key);
            if (!(await page.evaluate(() => document.activeElement?.closest('main') !== null))) return { stops, exempt, left: true };
            const seen = await expectFocusRingClearOfBars(page, `${href} at ${scale.name}, ${size.name}, ${key}, stop ${stops.length + 1}`);
            stops.push(seen.name);
            if (seen.tall) exempt.push(seen.name);
          }
          return { stops, exempt, left: false };
        };
        const forward = await walk('Tab');
        expect(forward.stops.length, `${href}: the keyboard reached controls in the page`).toBeGreaterThan(0);
        expect(forward.left, `${href}: the keyboard went through every stop and out of the page (${forward.stops.length} stops), not stopped at the cap`).toBe(true);
        const backward = await walk('Shift+Tab');
        expect(backward.stops.length, `${href}: Shift+Tab came back through the same stops (${backward.stops.length} of ${forward.stops.length})`).toBeGreaterThanOrEqual(forward.stops.length - 1);
        expect(backward.left, `${href}: Shift+Tab went back out of the top of the page, not stopped at the cap`).toBe(true);
        // A stop whose ring is taller than the room between the bars cannot be clear of both (the helper only asks that one end of it is in view). At normal text there is room for every
        // control, so none may be; at 200% (the bars take most of a small window, and a link card's text wraps to many lines) the stops that are too tall are listed in the report.
        const exempt = [...new Set([...forward.exempt, ...backward.exempt])];
        if (scale.percent === 100) expect(exempt, `${href}: stops too tall for the room between the bars at ${scale.name}, ${size.name}`).toEqual([]);
        else if (exempt.length > 0) test.info().annotations.push({ type: 'too tall for the room between the bars', description: `${href} at ${scale.name}, ${size.name}: ${exempt.join('; ')}` });
        if (href === '/plan') {
          expect(forward.stops.some((s) => s.includes('Done (4)')), 'Plan: the Tab walk reached "Done (4)"').toBe(true);
          expect(forward.stops.some((s) => s.includes('New project')), 'Plan: the Tab walk reached "New project"').toBe(true);
        }
      }
    });
  }
}

// The bottom bar at text 200%: every label keeps each word whole (it may wrap between words, or be cut short with an ellipsis, never broken inside a word), and the link stays a
// target of at least 24 by 24 CSS pixels. At normal text and at 200% the whole word is also inside its link (nothing is cut). The third run adds the text spacing of WCAG 1.4.12
// (letters 0.12em apart, words 0.16em, lines 1.5), which makes every label wider whatever the font: there a word may be cut with an ellipsis, but is never broken. The three
// wordings of the log's name are the longest labels.
for (const size of SIZES) {
  for (const style of ['captain', 'journal', 'worklog'] as const) {
    test(`on a ${size.name} with text at 200%, the bottom bar's labels are never broken inside a word (${style} wording)`, async ({ page }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      await firstRun(page, { name: 'Mum', style });
      for (const [percent, spaced] of [[100, false], [200, false], [200, true]] as const) {
        await setText(page, percent);
        // A constructed style sheet: the page's policy refuses an inline <style>, not this.
        if (spaced) await page.evaluate(() => { const sheet = new CSSStyleSheet(); sheet.replaceSync('.frame > .nav * { letter-spacing: 0.12em !important; word-spacing: 0.16em !important; line-height: 1.5 !important; }'); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; });
        const found = await page.evaluate(() => {
          const out: Array<{ label: string; broken: string[]; clipped: string[]; width: number; height: number }> = [];
          for (const link of document.querySelectorAll<HTMLElement>('.frame > .nav a')) {
            if (link.checkVisibility({ checkVisibilityCSS: true }) === false) continue;
            const box = link.getBoundingClientRect();
            const label = (link.textContent ?? '').replace(/\s+/g, ' ').trim();
            const broken: string[] = [];
            const clipped: string[] = [];
            const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              const text = node.textContent ?? '';
              for (const match of text.matchAll(/\S+/g)) {
                const range = document.createRange();
                range.setStart(node, match.index ?? 0);
                range.setEnd(node, (match.index ?? 0) + match[0].length);
                const rects = [...range.getClientRects()].filter((r) => r.width > 0);
                // One line: every box of the word has the same top (to a pixel); two tops means the word was broken onto a second line.
                if (new Set(rects.map((r) => Math.round(r.top))).size > 1) broken.push(match[0]);
                // Whole inside the link: nothing of the word hangs out past the link's edge.
                if (rects.some((r) => r.left < box.left - 0.5 || r.right > box.right + 0.5)) clipped.push(match[0]);
              }
            }
            out.push({ label, broken, clipped, width: box.width, height: box.height });
          }
          return out;
        });
        expect(found.length, 'the bottom bar shows five links').toBe(5);
        for (const link of found) {
          const where = `"${link.label}" at ${percent}%${spaced ? ' with text spacing' : ''}, ${size.name}`;
          expect(link.broken, `${where}: words broken across lines`).toEqual([]);
          if (!spaced) expect(link.clipped, `${where}: words hanging out of the link`).toEqual([]);
          expect(link.width, `${where}: target width`).toBeGreaterThanOrEqual(24);
          expect(link.height, `${where}: target height`).toBeGreaterThanOrEqual(24);
        }
      }
    });
  }
}

// Today at text 200%: the "Now" flag on the day ruler never overlaps the date (or the heading above it).
for (const size of SIZES) {
  for (const scale of SCALES) {
    test(`on a ${size.name} with ${scale.name}, the "Now" flag on Today does not overlap the date`, async ({ page }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      await firstRun(page, { name: 'Mum' });
      await nav(page, '/');
      await setText(page, scale.percent);
      const flag = page.locator('.ruler .now b');
      await expect(flag).toBeVisible();
      const rects = await page.evaluate(() => {
        const box = (el: Element | null): { top: number; bottom: number; left: number; right: number } | null => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        };
        // The date's text, not the heading block's full width: the lines of the words themselves.
        const date = document.querySelector('.day-head .date');
        const lines: Array<{ top: number; bottom: number; left: number; right: number }> = [];
        if (date) {
          const range = document.createRange();
          range.selectNodeContents(date);
          for (const r of range.getClientRects()) lines.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
        }
        return { flag: box(document.querySelector('.ruler .now b')), date: lines, heading: box(document.querySelector('.day-head h1')) };
      });
      expect(rects.flag, 'the Now flag is drawn').not.toBeNull();
      expect(rects.date.length, 'the date is drawn').toBeGreaterThan(0);
      const meets = (a: { top: number; bottom: number; left: number; right: number }, b: { top: number; bottom: number; left: number; right: number }): boolean =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      for (const line of rects.date) expect(meets(rects.flag!, line), `the Now flag ${JSON.stringify(rects.flag)} overlaps the date ${JSON.stringify(line)}`).toBe(false);
      if (rects.heading) expect(meets(rects.flag!, rects.heading), 'the Now flag overlaps the Today heading').toBe(false);
    });
  }
}

// Trial 38 on the Pixel 8 at the largest font scale: the hour labels under the day ruler ran into each other ("6 am10 am", "6 pm10 pm"). The labels were hidden by a width rule in rem, but
// Android's text scale makes the letters larger without changing what rem means to a container query, so the rule never saw the large text and all five were drawn. The labels now
// hide by measuring. This asks that the labels drawn never touch each other (a gap of at least a tenth of their text size), at 200% text, with the text spacing of WCAG 1.4.12, and
// "as the phone has it": the old width rule is forced off (every label shown), as it stood on the phone, so what is left is the measuring alone.
for (const size of SIZES) {
  for (const variant of ['200% text', '200% text with text spacing', '200% text with text spacing, as the phone has it'] as const) {
    test(`on a ${size.name} with ${variant}, the hour labels under the day ruler never overlap`, async ({ page }) => {
      await page.setViewportSize({ width: size.width, height: size.height });
      await firstRun(page, { name: 'Mum' });
      await nav(page, '/');
      await setText(page, 200);
      const css = [
        variant.includes('spacing') ? '.ruler .tick { letter-spacing: 0.12em !important; word-spacing: 0.16em !important; line-height: 1.5 !important; }' : '',
        variant.includes('as the phone has it') ? '.ruler .tick { display: block !important; }' : '',
      ].join(' ');
      if (css.trim() !== '') await page.evaluate((text) => { const sheet = new CSSStyleSheet(); sheet.replaceSync(text); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; }, css);
      await expect(page.locator('.ruler .axis .tick').first()).toBeAttached();
      // Measured after the labels have settled (the page measures on a resize observer's callback).
      await expect.poll(async () => page.evaluate(() => {
        const drawn = [...document.querySelectorAll<HTMLElement>('.ruler .axis .tick')]
          .filter((el) => el.checkVisibility({ checkVisibilityCSS: true }))
          .map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent ?? '', left: r.left, right: r.right, size: parseFloat(getComputedStyle(el).fontSize) }; })
          .sort((a, b) => a.left - b.left);
        const touching: string[] = [];
        for (let i = 1; i < drawn.length; i++) {
          const a = drawn[i - 1]!;
          const b = drawn[i]!;
          if (b.left < a.right + b.size * 0.1) touching.push(`"${a.text}" [${Math.round(a.left)}, ${Math.round(a.right)}] and "${b.text}" [${Math.round(b.left)}, ${Math.round(b.right)}]`);
        }
        return { count: drawn.length, touching };
      }), { message: 'the labels drawn under the day ruler touch or overlap' }).toMatchObject({ touching: [] });
      const kept = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.ruler .axis .tick')].filter((el) => el.checkVisibility({ checkVisibilityCSS: true })).length);
      expect(kept, 'at least the first and last hour labels are drawn').toBeGreaterThanOrEqual(2);
    });
  }
}

test('the first project field and calendar action are usable with enlarged text', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await firstRun(page, { name: 'Rowan', family: true });
  for (const [route, selector] of [['/plan/project/new', '#pf-title'], ['/calendar', 'main .button.primary']] as const) {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.goto(route);
    const target = page.locator(selector).first();
    await expect(target).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await setText(page, 200);
    for (const [width, height] of [[360, 640], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => target.evaluate(el => {
        const box = el.getBoundingClientRect();
        return [box.top + 2, box.bottom - 2].every(y => el.contains(document.elementFromPoint(box.left + box.width / 2, y)));
      }), { message: route + ' at ' + width }).toBe(true);
    }
  }
});

test('a long day name stays together and story dates fit a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.clock.setFixedTime(new Date('2026-09-30T12:00:00Z'));
  await firstRun(page, { name: 'Alex' });
  await setText(page, 200);
  const day = page.locator('h2.date');
  await expect(day).toContainText('Wednesday, 30 September');
  await page.evaluate(() => document.fonts.ready);
  const broken = await day.evaluate(el => {
    const text = el.firstChild!;
    const range = document.createRange();
    return [...text.textContent!.matchAll(/\S+/g)].filter(word => {
      range.setStart(text, word.index);
      range.setEnd(text, word.index + word[0].length);
      return range.getClientRects().length > 1;
    }).map(word => word[0]);
  });
  expect(broken).toEqual([]);
  await nav(page, '/timeline');
  await expect(page.locator('#tl-from')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.locator('#tl-from').fill('2026-08-01');
  await page.locator('#tl-to').fill('2026-09-30');
  await expect(page.locator('#tl-to')).toHaveValue('2026-09-30');
});

test('large text on tablets keeps the editor and plan inside the available column', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await expect(page.locator('#entry-title')).toBeVisible();
  await setText(page, 200);
  for (const width of [896, 1024, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.locator('#log-search')).toBeHidden();
  }
  await page.locator('#entry-title').fill('River');
  await setText(page, 100);
  await expect(page.locator('#log-search')).toBeVisible();
  await expect(page.locator('#entry-title')).toHaveValue('River');
  await nav(page, '/plan');
  await setText(page, 200);
  await page.setViewportSize({ width: 896, height: 800 });
  await expect(page.locator('#quick-title')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(896);
});

test.describe('touch typing', () => {
  test.use({ hasTouch: true });

  test('the phone keyboard leaves the title and the first line of a journal entry clear at 200% text', async ({ page }) => {
    // The Android WebView resizes after the field has focus. Its own caret scroll can then leave
    // text under the sticky navigation. Do not scroll the page for the app after the resize.
    const full = { width: 393, height: 758 };
    await page.setViewportSize(full);
    await firstRun(page, { name: 'Alex' });
    await page.goto('/log/new');
    const title = page.locator('#entry-title');
    const body = page.locator('#entry-text');
    const dock = page.locator('.frame > .nav');
    await expect(title).toBeVisible();
    await setText(page, 200);
    await page.evaluate(() => document.fonts.ready);
    await expect(dock).toHaveCSS('position', 'sticky');
    await title.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await title.tap();
    await expect(title).toBeFocused();
    await page.setViewportSize({ width: full.width, height: 474 });
    await page.keyboard.type('Beach walk');
    await expect(dock).toHaveCSS('position', 'relative');
    await expect.poll(() => title.evaluate(el => {
      const b = el.getBoundingClientRect();
      return [b.top + 1, b.bottom - 1].every(y => document.elementFromPoint(b.x + b.width / 2, y) === el);
    })).toBe(true);
    await page.keyboard.press('Tab');
    await expect(body).toBeFocused();
    await page.keyboard.type('A blue stone');
    await expect(dock).toHaveCSS('position', 'relative');
    await expect.poll(() => body.evaluate(el => {
      const b = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const y = b.top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2;
      return document.elementFromPoint(b.x + b.width / 2, y) === el;
    })).toBe(true);
    await page.setViewportSize(full);
    await expect(dock).toHaveCSS('position', 'sticky');
    await expect(title).toHaveValue('Beach walk');
    await expect(body).toHaveValue('A blue stone');
  });

  test('the first keyboard opening uses the settled phone width when setup reported a wider window', async ({ page }) => {
    const full = { width: 393, height: 758 };
    await page.setViewportSize(full);
    // The first frame of the Android WebView reported 444px. Its width settled without a resize
    // event before the title received focus. The first resize event was the keyboard opening.
    await page.addInitScript(() => {
      const original = Object.getOwnPropertyDescriptor(window, 'innerWidth')!;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 444 });
      window.addEventListener('test-width-settled', () => Object.defineProperty(window, 'innerWidth', original), { once: true });
    });
    await firstRun(page, { name: 'Alex' });
    await setText(page, 200);
    await nav(page, '/log');
    await page.locator('a[href="/log/new"]').first().click();
    const title = page.locator('#entry-title');
    await expect(title).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => innerWidth)).toBe(444);
    await page.evaluate(() => window.dispatchEvent(new Event('test-width-settled')));
    expect(await page.evaluate(() => innerWidth)).toBe(full.width);
    await title.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await title.tap();
    await expect(title).toBeFocused();
    const dock = page.locator('.frame > .nav');
    await expect(dock).toHaveCSS('position', 'sticky');
    await page.setViewportSize({ width: full.width, height: 474 });
    await page.keyboard.type('Walking');
    await expect(dock).toHaveCSS('position', 'relative');
    await expect.poll(() => title.evaluate(el => {
      const b = el.getBoundingClientRect();
      return [b.top + 1, b.bottom - 1].every(y => document.elementFromPoint(b.x + b.width / 2, y) === el);
    })).toBe(true);
    await page.setViewportSize(full);
    await expect(dock).toHaveCSS('position', 'sticky');
    await expect(title).toHaveValue('Walking');
  });
});
