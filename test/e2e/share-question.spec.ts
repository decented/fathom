import { expectNoSeriousViolationsInBothSchemes } from './axe';
import { expect, test } from './base';
import { addChildWithProfile, firstRun, nav } from './helpers';

// Spec 08 §4 "The question": the one question before anything gets new readers, by keyboard and on a narrow phone. A guardian with one child shares a project, links a to-do and keeps it private, then shares that one to-do.

test('the question before sharing: by keyboard, with the focus given back, at 320 px', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true, style: 'journal' });
  await addChildWithProfile(page, { name: 'Sam', birth: '2015-01' });
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill('Garden');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
  await nav(page, '/plan');
  await page.getByRole('textbox', { name: 'To-do' }).fill('Buy seeds');
  await page.locator('#quick-project').selectOption({ label: 'Garden' });
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Buy seeds' })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  /** Nothing reaches past the side of the screen. */
  const fits = async (): Promise<void> => {
    expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('dialog[open]')].every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
  };

  // A project: its name, its reader, and what goes along. Escape gives the form back as it was.
  await page.getByRole('link', { name: /Garden/ }).first().click();
  await page.getByRole('link', { name: 'Edit', exact: true }).click();
  await page.locator('#pf-share').check();
  const save = page.getByRole('button', { name: 'Save project', exact: true }), project = page.getByRole('dialog', { name: 'Share Garden with Sam?' });
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(project.getByRole('button', { name: 'Keep it private' })).toBeFocused();
  // Nothing has changed since the press, so it doesn't say so.
  await expect(project.getByText('This changed while you were looking.')).toHaveCount(0);
  await fits();
  await expectNoSeriousViolationsInBothSchemes(page, 'the question before sharing a project');
  await page.keyboard.press('Shift+Tab');
  await expect(project.getByText('1 other thing goes too. See it')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(project.getByText('Buy seeds')).toBeVisible();
  await fits();
  await page.keyboard.press('Escape');
  await expect(project).toHaveCount(0);
  await expect(save).toBeFocused();
  await expect(page.locator('#pf-share')).toBeChecked();
  await page.keyboard.press('Enter');
  await expect(project.getByRole('button', { name: 'Keep it private' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();

  // Quick add says who will read a to-do in it; one without a project is the person's own.
  await nav(page, '/plan');
  await page.locator('#quick-project').selectOption({ label: 'Garden' });
  await expect(page.locator('#quick-readers')).toHaveText('Sam can read this.');
  await page.locator('#quick-project').selectOption({ label: 'No project' });
  await expect(page.locator('#quick-readers')).toHaveCount(0);
  await page.getByRole('textbox', { name: 'To-do' }).fill('Rake');
  await page.getByRole('button', { name: 'Add', exact: true }).click();

  // Linked, and kept private.
  const row = page.locator('li.todo', { hasText: 'Rake' }), id = await row.getAttribute('data-row');
  await row.getByRole('button', { name: /^Edit/ }).click();
  await page.locator(`#t-${id}-project`).selectOption({ label: 'Garden' });
  await page.locator(`#t-${id}-project`).press('Tab');
  await page.keyboard.press('Enter');
  const item = page.getByRole('dialog', { name: 'Share this with Sam?' });
  await expect(item.getByRole('button', { name: 'Keep it private' })).toBeFocused();
  await fits();
  await page.keyboard.press('Enter');
  await expect(item).toHaveCount(0);
  await expect(row.getByText('Garden')).toBeVisible();

  // Opened again, its row says so, and has the button that shares this one thing.
  await row.getByRole('button', { name: /^Edit/ }).click();
  await expect(page.getByText('Only you can read this.')).toBeVisible();
  const share = page.getByRole('button', { name: 'Share it with Sam', exact: true });
  await share.focus();
  await page.keyboard.press('Enter');
  await expect(item.getByRole('button', { name: 'Keep it private' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(item).toHaveCount(0);
  await expect(share).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(item.getByRole('button', { name: 'Keep it private' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Sam can read this.')).toBeFocused();
  await expect(share).toHaveCount(0);
  await fits();
});
