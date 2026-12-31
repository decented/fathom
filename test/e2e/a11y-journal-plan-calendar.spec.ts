import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { firstRun, nav, png } from './helpers';

// Spec 16 §9 and spec 14 §8: axe, in light and dark, on the Journal, Plan and Calendar screens in the states a person meets them: an entry being written with its media, recording, saved,
// edited and deleted; Plan with its forms, lists, project and to-do pages; Calendar in each view with its filters, the event form and the capture-from-a-post screen. Guided
// sessions are in guidance.spec.ts, community calendars in calendar-community.spec.ts and the event form with its audience question in calendar.spec.ts.

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe on the Journal, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('an entry with a photo, a voice note and a video: writing, recording, saved, photo, edit and delete', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      // Writing by voice: Today's Speak link, a screen that also offers the typed words.
      await page.getByRole('link', { name: 'Speak', exact: true }).first().click();
      await expect(page).toHaveURL(/\/log\/new\?voice=1/);
      await expect(page.locator('#entry-text')).toBeVisible();
      await expectNoSeriousViolations(page, `New entry by voice, with the typed alternative (${scheme})`);
      // The recording is running, so leaving asks first.
      await page.getByRole('navigation', { name: 'Main navigation' }).locator('a[href="/log"]').click();
      await expect(page.locator('dialog[open]')).toBeVisible();
      await expectNoSeriousViolations(page, `New entry, leaving a recording (${scheme})`);
      await page.locator('dialog[open]').getByRole('button', { name: 'Go without it' }).click();
      await expect(page).toHaveURL(/\/log(\?.*)?$/);
      await expect(page.getByText('Nothing here yet.')).toBeVisible();
      await expectNoSeriousViolations(page, `Journal, empty (${scheme})`);
      await page.locator('a[href="/log/new"]').first().click();
      await page.locator('#entry-title').fill('Media day');
      await page.locator('#entry-text').fill('The park, with sound.');
      const attached = page.locator('ul.attached li');
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Add a photo' }).click()]);
      await chooser.setFiles({ name: 'park.png', mimeType: 'image/png', buffer: png(64, 48) });
      await expect(attached).toHaveCount(1);
      await expectNoSeriousViolations(page, `New entry, a photo attached (${scheme})`);

      await page.getByRole('button', { name: 'Record a voice note' }).click();
      await expect(page.getByRole('timer')).not.toHaveText('Recording 0:00');
      await expectNoSeriousViolations(page, `New entry, recording a voice note (${scheme})`);
      await page.getByRole('button', { name: "I'm done" }).click();
      await expect(attached).toHaveCount(2, { timeout: 20_000 });
      await page.getByRole('button', { name: 'Record a video' }).click();
      await expect(page.getByRole('timer')).not.toHaveText('Recording 0:00');
      await expectNoSeriousViolations(page, `New entry, recording a video (${scheme})`);
      await page.getByRole('button', { name: "I'm done" }).click();
      await expect(attached).toHaveCount(3, { timeout: 30_000 });
      await expectNoSeriousViolations(page, `New entry, three things attached (${scheme})`);

      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Ready to save?' })).toBeVisible();
      await page.locator('.actions button.primary').click();
      await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
      await expect(page.getByRole('button', { name: 'View photo 1 of 1' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Play' })).toHaveCount(2);
      await expectNoSeriousViolations(page, `Entry, just saved, with its media (${scheme})`);
      await page.getByRole('button', { name: 'View photo 1 of 1' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectNoSeriousViolations(page, `Entry, the photo viewer (${scheme})`);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      await page.getByRole('link', { name: 'Edit entry' }).click();
      await expect(page).toHaveURL(/\/edit(?:\?owner=[0-9a-f]{64})?$/);
      await expect(attached).toHaveCount(3);
      await expectNoSeriousViolations(page, `Edit entry (${scheme})`);
      await page.locator('#entry-text').fill('The park, with sound, edited.');
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await page.locator('.actions button.primary').click();
      await expect(page.getByText('Edited', { exact: true })).toBeVisible();
      await nav(page, '/log');
      await expectNoSeriousViolations(page, `Journal, one entry with media (${scheme})`);
      await page.getByRole('link', { name: /Media day/ }).click();
      await page.getByRole('button', { name: 'Delete entry' }).click();
      await expect(page.locator('dialog[open]')).toBeVisible();
      await expectNoSeriousViolations(page, `Entry, the delete question (${scheme})`);
      await page.locator('dialog[open]').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page).toHaveURL(/\/log\?deleted=1$/);
      await expect(page.getByText('Entry deleted.')).toBeVisible();
      await expectNoSeriousViolations(page, `Journal, after a deletion (${scheme})`);
    });
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe on Plan, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('Plan: empty, the project form, a project, a to-do, the undo toast and the edit pages', async ({ page }) => {
      await firstRun(page, { name: 'Mum' });
      await nav(page, '/plan');
      await expect(page.getByText('No projects yet.')).toBeVisible();
      await expectNoSeriousViolations(page, `Plan, empty (${scheme})`);
      await page.getByRole('link', { name: 'New project' }).first().click();
      await expect(page).toHaveURL(/\/plan\/project\/new/);
      await expectNoSeriousViolations(page, `New project (${scheme})`);
      await page.getByLabel('Project title').fill('Garden');
      await page.getByRole('button', { name: 'Create project' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
      await expectNoSeriousViolations(page, `Project, nothing open (${scheme})`);

      await nav(page, '/plan');
      await page.getByRole('textbox', { name: 'To-do' }).fill('Buy seeds');
      await page.locator('#quick-project').selectOption({ label: 'Garden' });
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      const box = page.getByRole('checkbox', { name: /Buy seeds/ });
      await expect(box).toBeVisible();
      await expectNoSeriousViolations(page, `Plan, a project and a to-do (${scheme})`);
      await box.check();
      await expect(page.getByText('Ticked: Buy seeds')).toBeVisible();
      await expectNoSeriousViolations(page, `Plan, a to-do ticked with the undo toast (${scheme})`);
      await page.getByRole('button', { name: 'Undo' }).click();

      // A to-do's own page is opened from its deadline on the Calendar.
      await page.getByRole('textbox', { name: 'To-do' }).fill('Return library books');
      await page.locator('#quick-date').fill('2026-10-20');
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(page.getByRole('checkbox', { name: /Return library books/ })).toBeVisible();
      await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
      await page.locator('#calendar-date').fill('2026-10-20');
      await page.getByRole('link', { name: /Return library books/ }).first().click();
      await expect(page).toHaveURL(/\/plan\/todo\/[0-9a-f]{32}\?owner=[0-9a-f]{64}/);
      await expect(page.getByRole('checkbox', { name: /Return library books/ })).toBeVisible();
      await expectNoSeriousViolations(page, `To-do page (${scheme})`);
      await nav(page, '/plan');
      await page.getByRole('link', { name: /Garden/ }).first().click();
      await expect(page.getByRole('heading', { level: 1, name: 'Garden' })).toBeVisible();
      await expectNoSeriousViolations(page, `Project, one open to-do (${scheme})`);
      await page.getByRole('link', { name: /Edit/ }).first().click();
      await expect(page).toHaveURL(/\/edit/);
      await expectNoSeriousViolations(page, `Edit project (${scheme})`);
    });
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`axe on Calendar, ${scheme} colours`, () => {
    test.use({ colorScheme: scheme });

    test('Calendar: each view, the filters, the event pages, cancelling, and capture from a post', async ({ page }) => {
      await firstRun(page, { name: 'Rowan' });
      await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
      await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
      await page.locator('#calendar-date').fill('2026-10-20');
      await page.getByRole('link', { name: 'New event', exact: true }).click();
      await page.locator('#event-summary').fill('Dental check-up');
      await page.locator('#event-start-time').fill('14:30');
      await page.locator('#event-zone').fill('Europe/London');
      await page.getByRole('button', { name: 'Save event', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Dental check-up', exact: true })).toBeVisible();

      await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
      await page.locator('#calendar-date').fill('2026-10-20');
      const views = page.getByRole('navigation', { name: 'Calendar view', exact: true });
      for (const mode of ['Month', 'Week', 'Day', 'Agenda']) {
        await views.getByRole('link', { name: mode, exact: true }).click();
        await expect(views.getByRole('link', { name: mode, exact: true })).toHaveAttribute('aria-current', 'page');
        await expect(page.getByRole('link', { name: /Dental check-up/ }).first()).toBeVisible();
        await expectNoSeriousViolations(page, `Calendar, ${mode} view (${scheme})`);
      }
      await page.getByText('Filters', { exact: true }).click();
      await expect(page.getByRole('checkbox', { name: 'Events', exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `Calendar, filters open (${scheme})`);
      await page.getByRole('link', { name: /Dental check-up/ }).first().click();
      await page.getByRole('button', { name: 'Cancel event', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectNoSeriousViolations(page, `Event, the cancel question (${scheme})`);
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel event', exact: true }).click();
      await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
      await expectNoSeriousViolations(page, `Event, cancelled (${scheme})`);
      await page.getByRole('link', { name: 'Edit event', exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname.endsWith('/edit')
        && url.searchParams.get('from') === '/calendar?view=agenda&date=2026-10-20');
      await expect(page.locator('#event-summary')).toHaveValue('Dental check-up');
      await expectNoSeriousViolations(page, `Edit event (${scheme})`);

      await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
      await page.getByRole('link', { name: 'From a post or poster' }).click();
      await expect(page.getByLabel('Paste a post or link')).toBeVisible();
      await expectNoSeriousViolations(page, `Capture an event from a post, empty (${scheme})`);
      await page.getByLabel('Paste a post or link').fill('Museum club\n4 December 2026 2pm to 3pm\nWhere: Library');
      await page.getByRole('button', { name: 'Review event' }).click();
      await expect(page.locator('#event-summary')).toHaveValue('Museum club');
      await expectNoSeriousViolations(page, `Capture an event from a post, reviewing (${scheme})`);
    });
  });
}
