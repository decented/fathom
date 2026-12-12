import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { handOver, addChildWithProfile, firstRun, nav } from './helpers';

test('guided entry keeps exact answers, skips, and edits its transcript after saving', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await page.locator('a[href="/log/new?guided=1"]').click();
  await expect(page.locator('#guide-answer')).toBeFocused();
  const firstQuestion = await page.locator('#guide-question').innerText();
  await page.locator('#guide-answer').fill('  I built a bridge.\nIt held!  ');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  const skipped = await page.locator('#guide-question').innerText();
  await page.getByRole('button', { name: 'Not this time', exact: true }).click();
  await expect(page.locator('#guide-answer')).toBeFocused();
  await page.locator('#guide-answer').fill('An answer kept by Finish.');
  await page.getByRole('button', { name: 'Finish writing', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ready to save?' })).toBeVisible();
  await expect(page.getByText(firstQuestion, { exact: true })).toBeVisible();
  await page.getByLabel('Title (optional)', { exact: true }).fill('Bridge journal');
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  const article = page.locator('article.entry');
  await expect(article.getByText(skipped, { exact: true })).toBeVisible();
  await expect(article.getByText('An answer kept by Finish.', { exact: true })).toBeVisible();
  await article.getByRole('link', { name:'Edit entry', exact:true }).click();
  await page.locator('#turn-1').fill('Corrected bridge answer');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.locator('article.entry p.person').getByText('Corrected bridge answer', { exact: true })).toBeVisible();
  await expect(page.locator('article.entry').getByText(firstQuestion, { exact: true })).toBeVisible();
});

test('a guided draft resumes only by choice, including the current unsubmitted answer', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await page.locator('a[href="/log/new?guided=1"]').click();
  await page.locator('#guide-answer').fill('I learned about birds.');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  const prompt = await page.locator('#guide-question').innerText();
  await page.locator('#guide-answer').fill('This answer is still being written');
  // Wait for the three-second encrypted-draft debounce before simulating a crash/reload.
  await page.waitForTimeout(3500);
  await page.reload();
  await nav(page, '/log');
  await expect(page.locator('.draft')).toBeVisible();
  await page.locator('.draft a').click();
  await expect(page.locator('#guide-question')).toHaveText(prompt);
  await expect(page.locator('#guide-answer')).toHaveValue('This answer is still being written');
  await expect(page.getByText('I learned about birds.', { exact: true })).toBeVisible();
});

test('an explicit Yes ticks a due to-do with undo and a done-screen untick control', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/plan');
  await page.locator('#quick-title').fill('Buy seeds');
  await page.locator('#quick-date').fill('2020-01-01');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  // The guide reads the to-dos when it starts, so one still being saved isn't asked about.
  await expect(page.getByRole('checkbox', { name: /Buy seeds/ })).toBeVisible();
  await nav(page, '/');
  await page.locator('a[href="/log/new?guided=1"]').click();
  await page.locator('#guide-answer').fill('I made a planter');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  for (let i = 0; i < 12 && !(await page.locator('#guide-question').innerText({ timeout: 15_000 })).includes('Buy seeds'); i++) await page.getByRole('button', { name: 'Not this time', exact: true }).click();
  await page.locator('#guide-answer').fill('I went to the garden shop.');
  await page.getByRole('button', { name: 'Yes', exact: true }).click();
  await expect(page.getByText('Ticked: Buy seeds')).toBeVisible();
  await page.getByRole('button', { name: 'Finish writing', exact: true }).click();
  await expect(page.getByText('I went to the garden shop.\nYes', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ticked to-dos' })).toBeVisible();
  await page.getByRole('button', { name: 'Untick', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ticked to-dos' })).toHaveCount(0);
});

test('a suggested project is shown on the done screen without being selected or linked', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill('Garden');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
  await nav(page, '/');
  await page.locator('a[href="/log/new?guided=1"]').click();
  await page.locator('#guide-answer').fill('I made a planter.');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  for (let i = 0; i < 8 && !(await page.locator('.choices button').filter({ hasText: 'Garden' }).isVisible()); i++) await page.getByRole('button', { name: 'Not this time', exact: true }).click();
  await page.locator('.choices button').filter({ hasText: 'Garden' }).click();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByRole('button', { name: 'Finish writing', exact: true }).click();
  const suggestion = page.locator('button.chip').filter({ hasText: 'Garden' });
  await expect(suggestion).toHaveAttribute('aria-pressed', 'false');
  await expect(suggestion.getByText('Suggested')).toBeVisible();
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page.locator('article.entry .turn.person').getByText('Garden', { exact: true })).toBeVisible();
  await expect(page.locator('article.entry ul.chips')).toHaveCount(0);
});

// The b7 band (spec 14 §8): a child who cannot read yet gets picture choices and the question read aloud; the screens are checked in light and dark.
for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`young child's guided session, ${colorScheme}`, () => {
    test.use({ colorScheme });

    test('a young child on a shared device gets picture choices and Writing for, then a short session', async ({ page }) => {
      test.setTimeout(240_000);
      await firstRun(page, { name: 'Mum', family: true });
      await addChildWithProfile(page, { name: 'Sam', birth: '2020-06' });
      await handOver(page);
      await page.getByRole('button', { name: /^Sam/ }).click();
      await expect(page.getByRole('button', { name: /^Sam\. Choose whose space to show/ })).toBeVisible();
      await nav(page, '/');
      await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible();
      await page.locator('a[href="/log/new?guided=1"]').click();
      await expect(page.getByRole('checkbox', { name: 'Writing for Sam' })).toBeChecked();
      await expect(page.locator('#guide-question')).toContainText('Sam');
      // Spec 14 §8: the question can be read aloud, the choices have pictures, and the typed answer is there beside them.
      await expect(page.getByRole('button', { name: 'Read the question aloud', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /Made something/ }).locator('[aria-hidden="true"]')).not.toHaveText('');
      await expect(page.locator('#guide-answer')).toBeVisible();
      await expectNoSeriousViolations(page, `guided, a young child's first question with picture choices (${colorScheme})`);
      await page.getByRole('button', { name: /Made something/ }).click();
      await page.locator('#guide-answer').fill('A bridge');
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await expect(page.locator('#guide-question')).toContainText('else');
      await page.getByRole('button', { name: 'Finish log', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Ready to record, Captain', exact: true })).toBeVisible();
    });
  });
}

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`guided accessibility, ${colorScheme}`, () => {
    test.use({ colorScheme });
    test('question, transcript and done screen have no serious or critical axe violations', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await page.locator('a[href="/log/new?guided=1"]').click();
      await expect(page.locator('#guide-answer')).toBeFocused();
      for (const state of ['opening', 'followup', 'done']) {
        if (state === 'followup') {
          await page.locator('#guide-answer').fill('I made a bridge');
          await page.getByRole('button', { name: 'Next', exact: true }).click();
        } else if (state === 'done') await page.getByRole('button', { name: 'Finish writing', exact: true }).click();
        await expectNoSeriousViolations(page, `guided ${state} (${colorScheme})`);
      }
    });
  });
}
