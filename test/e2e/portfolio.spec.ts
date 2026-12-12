import { type Page } from '@playwright/test';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { firstRun, nav, png, writeEntry } from './helpers';

async function expectUsable(page: Page, label: string): Promise<void> {
  await expectNoSeriousViolations(page, label);
  // 360px wide, and no sideways scrolling (spec 14 §8).
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${label}: no sideways scroll at 360px`).toBe(true);
  await page.setViewportSize({ width: 1100, height: 900 });
}

// M7 part 1 (spec 10 §3): make a portfolio from the Timeline, open its readable document, check what is in it, and edit and delete it.
// The journal wording is the one the helpers choose. The document makes no claim of proof, and a photo is in it only when the person ticked it.

// Light and dark (spec 16 §9): the same flow runs in each colour scheme, and every screen on the way is checked by axe.
for (const scheme of ['light', 'dark'] as const) {
  test.describe(`portfolio, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('make a portfolio from the timeline, read its document, edit it and delete it', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      // The first entry carries a photo.
      await nav(page, '/log');
      await page.locator('a[href="/log/new"]').first().click();
      await page.locator('#entry-title').fill('Park day');
      await page.locator('#entry-text').fill('We went to the park.');
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
      await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: png(64, 48) });
      await expect(page.locator('ul.attached li')).toHaveCount(1);
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await page.locator('.actions button.primary').click();
      await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
      await writeEntry(page, { title: 'Reading day', text: 'Two chapters of the book.' });

      // Nothing yet on the Timeline: the list says so, and the link starts the builder.
      await nav(page, '/timeline');
      await expect(page.getByRole('heading', { level: 2, name: 'Story portfolio' })).toBeVisible();
      await expect(page.getByText('No story portfolios yet.')).toBeVisible();
      await page.getByRole('link', { name: 'Make a story portfolio' }).click();
      await expect(page).toHaveURL(/\/timeline\?portfolio=new/);

      await page.getByLabel('Title', { exact: true }).fill('Spring term');
      await page.locator('#pb-from').fill('2020-01-01');
      await page.locator('#pb-to').fill('2099-12-31');
      await page.getByRole('button', { name: 'Select everything in these dates' }).click();
      const chosen = page.locator('ol.chosen > li');
      await expect(chosen).toHaveCount(2);
      await expect(chosen.nth(0)).toContainText('Park day');
      await expect(chosen.nth(1)).toContainText('Reading day');

      // A comment on the first item, its photos in, and the order swapped.
      await chosen.nth(0).getByLabel('Comment on this item (optional)').fill('A good morning.');
      await chosen.nth(0).getByLabel(/Include its photos/).check();
      await page.getByLabel('Comment on the whole portfolio (optional)').fill('Everything from the spring.');
      await chosen.nth(0).getByRole('button', { name: /Move Park day down/ }).click();
      await expect(chosen.nth(0)).toContainText('Reading day');
      await expect(chosen.nth(1)).toContainText('Park day');
      await expectUsable(page, `portfolio builder (${scheme})`);
      await page.getByRole('button', { name: 'Make portfolio' }).click();

      // The readable document: title, name, dates, items in the chosen order, the chosen photo, comments, and no claim of proof.
      await expect(page).toHaveURL(/\/timeline\?portfolio=[0-9a-f]{32}/);
      const doc = page.locator('article.portfolio-doc');
      await expect(doc.getByRole('heading', { level: 1, name: 'Spring term' })).toBeVisible();
      await expect(doc).toContainText('Mum');
      await expect(doc).toContainText('Everything from the spring.');
      const items = doc.locator('li.doc-item');
      await expect(items).toHaveCount(2);
      await expect(items.nth(0)).toContainText('Reading day');
      await expect(items.nth(0)).toContainText('Two chapters of the book.');
      await expect(items.nth(0).getByRole('img')).toHaveCount(0);
      await expect(items.nth(1)).toContainText('Park day');
      await expect(items.nth(1)).toContainText('We went to the park.');
      await expect(items.nth(1)).toContainText('A good morning.');
      await expect(items.nth(1).getByRole('img', { name: 'Attached photo' })).toBeVisible();
      await expect(doc).toContainText('This page is not proof');
      await expect(doc).not.toContainText('left out');
      await expectUsable(page, `portfolio document (${scheme})`);
      // Print asks the platform's print dialog.
      await page.evaluate(() => {
        (window as unknown as { printed: number }).printed = 0;
        window.print = () => void ((window as unknown as { printed: number }).printed += 1);
      });
      await doc.getByRole('button', { name: 'Print' }).click();
      expect(await page.evaluate(() => (window as unknown as { printed: number }).printed)).toBe(1);

      // Its evidence file screen is opened with the portfolio's own selection: the same items in the same order, text on, photos only where the portfolio had them.
      await doc.getByRole('link', { name: 'Make an evidence file from this portfolio' }).click();
      await expect(page).toHaveURL(/\/timeline\?proof=[0-9a-f]{32}&owner=[0-9a-f]{64}$/);
      await expect(page.getByRole('heading', { level: 1, name: 'Evidence file' })).toBeVisible();
      await expect(page.getByText('Starting from the portfolio "Spring term"')).toBeVisible();
      const rows = page.locator('ul.rows > li');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText('Reading day');
      await expect(rows.nth(1)).toContainText('Park day');
      for (const n of [0, 1]) {
        await expect(rows.nth(n).getByRole('checkbox', { name: /Reading day|Park day/ })).toBeChecked();
        await expect(rows.nth(n).getByRole('checkbox', { name: 'Show its text' })).toBeChecked();
      }
      await expect(rows.nth(0).getByRole('checkbox', { name: 'Include its photos and recordings' })).not.toBeChecked();
      await expect(rows.nth(1).getByRole('checkbox', { name: 'Include its photos and recordings' })).toBeChecked();
      await expect(page.getByText(/can't be offered on this device/)).toHaveCount(0);
      // The person can still switch any off.
      await rows.nth(0).getByRole('checkbox', { name: 'Show its text' }).uncheck();
      await expect(rows.nth(0).getByRole('checkbox', { name: 'Show its text' })).not.toBeChecked();
      await expectUsable(page, `evidence file screen from a portfolio (${scheme})`);

      // The list on the Timeline shows it; edit it, then delete it.
      await nav(page, '/timeline');
      const card = page.locator('section.portfolios li.card', { hasText: 'Spring term' });
      await expect(card).toContainText('Items: 2');
      await expectUsable(page, `timeline with a portfolio (${scheme})`);
      await card.getByRole('link', { name: 'Edit' }).click();
      await page.getByLabel('Title', { exact: true }).fill('Spring term 2026');
      await page.locator('ol.chosen > li').nth(0).getByRole('button', { name: /Take Reading day out/ }).click();
      await expect(page.locator('ol.chosen > li')).toHaveCount(1);
      await page.getByRole('button', { name: 'Save portfolio' }).click();
      await expect(doc.getByRole('heading', { level: 1, name: 'Spring term 2026' })).toBeVisible();
      await expect(doc.locator('li.doc-item')).toHaveCount(1);
      await expect(doc).toContainText('A good morning.');

      await nav(page, '/timeline');
      await page.locator('section.portfolios li.card', { hasText: 'Spring term 2026' }).getByRole('button', { name: 'Delete' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectUsable(page, `portfolio, the delete question (${scheme})`);
      await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
      await expect(page.getByText('No story portfolios yet.')).toBeVisible();
      // What it pointed at is still there.
      await expect(page.locator('li.item', { hasText: 'Park day' })).toBeVisible();
    });
  });
}
