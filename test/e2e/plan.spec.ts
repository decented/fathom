import { expect, test } from './base';
import { addChildWithProfile, firstRun, nav } from './helpers';

// Plan Task 21 flow: projects and to-dos, with tick and undo (spec 08).

test('projects and to-dos: create a project, add a to-do in it, tick it, undo the tick', async ({ page }) => {
  await firstRun(page, { name: 'Mum' });
  await nav(page, '/plan');
  await expect(page.getByText('No projects yet.')).toBeVisible();
  await expect(page.getByText('No to-dos yet.')).toBeVisible();

  // A project.
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill('Garden');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
  await expect(page.getByText('Nothing open.')).toBeVisible();

  // A to-do in it, from the Plan screen's quick add.
  await nav(page, '/plan');
  await page.getByRole('textbox', { name: 'To-do' }).fill('Buy seeds');
  await page.locator('#quick-project').selectOption({ label: 'Garden' });
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const box = page.getByRole('checkbox', { name: /Buy seeds/ });
  await expect(box).toBeVisible();
  await expect(box).not.toBeChecked();
  await expect(page.getByText('No to-dos yet.')).toHaveCount(0);

  // Tick it: it moves under Done, and a toast offers Undo.
  await box.check();
  await expect(page.getByText('Ticked: Buy seeds')).toBeVisible();
  await expect(page.getByText('Done (1)')).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Buy seeds/ })).toHaveCount(0);

  // Undo puts it back, open.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('checkbox', { name: /Buy seeds/ })).not.toBeChecked();
  await expect(page.getByText('Done (1)')).toHaveCount(0);

  // The project page lists the open to-do.
  await page.getByRole('link', { name: /Garden/ }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
  await expect(page.getByText('Buy seeds')).toBeVisible();
});

test('an entry stays personal until its writer accepts the shared project link', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true, style: 'journal' });
  await addChildWithProfile(page, { name: 'Sam', birth: '2015-01' });
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill('Swimming club');
  await page.getByRole('checkbox', { name: 'Share with the family' }).check();
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: 'Swimming club' })).toBeVisible();

  await nav(page, '/');
  await page.locator('a[href="/log/new"]').first().click();
  await expect(page.getByText(/Only you can read this/)).toBeVisible();
  await page.locator('#entry-title').fill('Swimming notes');
  await page.locator('#entry-text').fill('A new swimming milestone.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const project = page.getByRole('button', { name: 'Swimming club', exact: true });
  await project.click();
  const dialog = page.getByRole('dialog', { name: 'Let the family read this entry?' });
  await expect(dialog).toContainText('Sam can read it');
  // A native modal removes the underlying chips from the accessible tree until it closes.
  await expect(page.locator('.projects button.chip').filter({ hasText: 'Swimming club' })).toHaveAttribute('aria-pressed', 'false');
  await dialog.getByRole('button', { name: 'Keep it private' }).click();
  await expect(project).toHaveAttribute('aria-pressed', 'false');
  await project.click();
  await dialog.getByRole('button', { name: 'Link it' }).click();
  await expect(project).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(page.getByRole('heading', { name: 'Swimming notes', exact: true })).toBeVisible();
  await expect(page.getByText('A new swimming milestone.', { exact: true })).toBeVisible();
  await expect(page.getByText(/Only you can read this/)).toHaveCount(0);
});
test('the Done step of a plain entry ticks an open to-do and keeps the existing untick action', async ({ page }) => {
  await firstRun(page, { name: 'Riley', style: 'journal' });
  await nav(page, '/plan');
  await page.getByRole('textbox', { name: 'To-do' }).fill('Pack goggles');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Pack goggles' })).not.toBeChecked();
  await nav(page, '/');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-text').fill('The bag is ready.');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByText('Tick a to-do from here.', { exact: true }).click();
  await page.getByRole('button', { name: 'Pack goggles', exact: true }).click();
  const untick = page.getByRole('button', { name: 'Untick', exact: true });
  await expect(untick).toBeVisible();
  await untick.click();
  await expect(untick).toHaveCount(0);
  await page.getByRole('button', { name: 'Save entry', exact: true }).click();
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await nav(page, '/plan');
  await expect(page.getByRole('checkbox', { name: 'Pack goggles' })).not.toBeChecked();
});

test('quick add starts a fresh deadline after a soft deadline is saved', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await nav(page, '/plan');
  await page.locator('#quick-title').fill('Read a book');
  await page.locator('#quick-date').fill('2026-12-22');
  await page.locator('#quick-kind').selectOption('soft');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('#quick-title')).toHaveValue('');
  await page.locator('#quick-date').fill('2026-12-23');
  await expect(page.locator('#quick-kind')).toHaveValue('hard');
});
