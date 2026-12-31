import type { TestSignerHandle } from '../fake-signer/browser';
import type { Page } from '@playwright/test';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { handOver, addChildWithProfile, firstRun, nav, PIN, writeEntry } from './helpers';

const DATE = '2026-10-20';
// The events below are at London times. Elsewhere the page also shows the time where the reader is, so a time would be found twice.
test.use({ timezoneId: 'Europe/London' });

async function openCalendar(page: Page): Promise<void> {
  await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
  await page.locator('#calendar-date').fill(DATE);
  await expect(page).toHaveURL(new RegExp(`date=${DATE}`));
}

async function newEvent(page: Page, summary: string): Promise<void> {
  await openCalendar(page);
  await page.getByRole('link', { name: 'New event', exact: true }).click();
  await page.locator('#event-summary').fill(summary);
  await expect(page.locator('#event-start-date')).toHaveValue(DATE);
  await page.locator('#event-start-time').fill('14:30');
  await page.locator('#event-zone').fill('Europe/London');
}

/** `gives`: the names of those who can newly read an event that exists, whom the question names first (08 §4). */
async function saveWithNewAudience(page: Page, role: 'solo' | 'guardian', gives?: string): Promise<string> {
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  if (gives) await page.getByRole('dialog', { name: `Share this with ${gives}?` }).getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: role === 'solo' ? 'Set up your calendar' : 'Share these events?', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Not now', exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
  return page.url();
}

/** Change user to Sam or Mum (Mum asks for her PIN). */
async function switchProfile(page: Page, name: 'Sam' | 'Mum'): Promise<void> {
  await handOver(page);
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).click();
  if (name === 'Mum') {
    await page.locator('#lock-secret').fill(PIN);
    await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  }
  await expect(page.getByRole('button', { name: new RegExp(`^${name}\\. Choose whose space to show`) })).toBeVisible();
}

function rowsOn(page: Page, date: string) {
  return page.locator('li.day').filter({ has: page.locator(`h3 time[datetime="${date}"]`) }).locator('ul.rows');
}

test('create, edit, browse all calendar views, export, and confirm cancellation or restore', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await newEvent(page, 'Dentist appointment');
  await page.locator('#event-description').fill('Bring the appointment letter.');
  await page.locator('#event-location').fill('High Street practice');
  const detailUrl = await saveWithNewAudience(page, 'solo');
  await expect(page.getByRole('heading', { level: 1, name: 'Dentist appointment', exact: true })).toBeVisible();
  // The title may appear in tabs and history outside the unlocked app. The appointment belongs in the heading only.
  await expect(page).toHaveTitle('Calendar event');
  await expect(page.getByText('Bring the appointment letter.', { exact: true })).toBeVisible();
  await expect(page.getByText(/2:30\s*pm/i)).toBeVisible();
  await page.getByRole('link', { name: 'Edit event', exact: true }).click();
  await expect(page.locator('#event-summary')).toHaveValue('Dentist appointment');
  await page.locator('#event-summary').fill('Dental check-up');
  await page.locator('#event-location').fill('New Street practice');
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page).toHaveURL(detailUrl);
  await expect(page.getByRole('heading', { level: 1, name: 'Dental check-up', exact: true })).toBeVisible();
  await expect(page.getByText('New Street practice', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to calendar', exact: true })).toHaveAttribute('href', `/calendar?view=month&date=${DATE}`);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Dental check-up', exact: true })).toBeVisible();

  await openCalendar(page);
  const views = page.getByRole('navigation', { name: 'Calendar view', exact: true });
  for (const mode of ['Month', 'Week', 'Day', 'Agenda']) {
    await views.getByRole('link', { name: mode, exact: true }).click();
    await expect(views.getByRole('link', { name: mode, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(rowsOn(page, DATE).getByRole('link', { name: /Dental check-up/ })).toBeVisible();
  }
  const agendaUrl = page.url();
  await rowsOn(page, DATE).getByRole('link', { name: /Dental check-up/ }).click();
  await page.getByRole('link', { name: 'Back to calendar', exact: true }).click();
  await expect(page).toHaveURL(agendaUrl);
  await page.getByText('Filters', { exact: true }).click();
  await expect(page.getByRole('group', { name: 'People', exact: true })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Events', exact: true }).uncheck();
  await expect(page.getByRole('link', { name: /Dental check-up/ })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Events', exact: true }).check();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export this view', exact: true }).click()]);
  expect(download.suggestedFilename()).toMatch(/\.ics$/);
  const stream = await download.createReadStream();
  expect(stream).not.toBeNull();
  const parts: Buffer[] = [];
  for await (const part of stream!) parts.push(Buffer.from(part));
  const ics = Buffer.concat(parts).toString('utf8');
  expect(ics).toContain('SUMMARY:Dental check-up');
  expect(ics).toContain('LOCATION:New Street practice');
  await rowsOn(page, DATE).getByRole('link', { name: /Dental check-up/ }).click();
  await page.getByRole('button', { name: 'Cancel event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByText('Cancelled', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel event', exact: true }).click();
  await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Restore event', exact: true }).click();
  await expect(page.getByText('Cancelled', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancel event', exact: true })).toBeVisible();
});

test('new and edit drafts survive reload, resume explicitly, and discard without changing a saved event', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await newEvent(page, 'Unfinished trip');
  await page.locator('#event-description').fill('A draft description, not an event yet.');
  await page.getByRole('checkbox', { name: 'All-day event', exact: true }).check();
  // Draft sealing is debounced by three seconds, as for entry drafts.
  await page.waitForTimeout(3500);
  await page.reload();
  await openCalendar(page);
  await expect(page.getByText('An unfinished event is saved on this device.', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /Unfinished trip/ })).toHaveCount(0);
  await page.getByRole('link', { name: 'Continue this event', exact: true }).click();
  await expect(page.locator('#event-summary')).toHaveValue('Unfinished trip');
  await expect(page.locator('#event-description')).toHaveValue('A draft description, not an event yet.');
  await expect(page.getByRole('checkbox', { name: 'All-day event', exact: true })).toBeChecked();
  const detailUrl = await saveWithNewAudience(page, 'solo');
  await openCalendar(page);
  await expect(page.getByText('An unfinished event is saved on this device.', { exact: true })).toHaveCount(0);
  await rowsOn(page, DATE).getByRole('link', { name: /Unfinished trip/ }).click();
  await page.getByRole('link', { name: 'Edit event', exact: true }).click();
  await page.locator('#event-summary').fill('Discarded edit title');
  await page.waitForTimeout(3500);
  await page.reload();
  await openCalendar(page);
  const calendarUrl = page.url();
  const resume = page.getByRole('link', { name: 'Continue this event', exact: true });
  await expect(resume).toHaveAccessibleDescription('Discarded edit title');
  await resume.click();
  await expect(page.locator('#event-summary')).toHaveValue('Discarded edit title');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('#event-summary')).toHaveValue('Discarded edit title');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page).toHaveURL(calendarUrl);
  await expect(page.getByText('An unfinished event is saved on this device.', { exact: true })).toHaveCount(0);
  await page.goto(detailUrl);
  await expect(page.getByRole('heading', { level: 1, name: 'Unfinished trip', exact: true })).toBeVisible();
});

for (const offline of [false, true]) test(`editing one repeating occurrence moves only that occurrence and keeps its original recurrence identity (${offline ? 'offline' : 'online'})`, async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await newEvent(page, 'Daily walk');
  await page.locator('#event-repeat').selectOption('DAILY');
  await page.locator('#event-repeat-end').selectOption('count');
  await page.locator('#event-count').fill('3');
  await saveWithNewAudience(page, 'solo');
  await openCalendar(page);
  await page.getByRole('navigation', { name: 'Calendar view', exact: true }).getByRole('link', { name: 'Week', exact: true }).click();
  await rowsOn(page, '2026-10-21').getByRole('link', { name: /Daily walk/ }).click();
  await expect(page).toHaveURL(/occurrence=2026-10-21$/);
  await page.getByRole('link', { name: 'Change this one', exact: true }).click();
  await expect(page.locator('#event-start-date')).toHaveValue('2026-10-21');
  await page.locator('#event-summary').fill('Later walk');
  await page.locator('#event-start-date').fill('2026-10-23');
  await page.locator('#event-start-time').fill('15:45');
  await page.getByRole('button', { name: 'Start 15 minutes later', exact: true }).click();
  await expect(page.locator('#event-start-time')).toHaveValue('16:00');
  await expect(page.getByText(/was 2:30\s*pm/i).first()).toBeVisible();
  const before = page.locator('.pre-save');
  await expect(before).toContainText(/Later walk starts at 4:00\s*pm this Friday. It was 2:30\s*pm/i);
  await expect(before).toContainText('Only you can see this event.');
  if (offline) {
    await page.context().setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  }
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
  if (offline) {
    await expect(page.getByText(/^Sent\./)).toHaveCount(0);
    await page.context().setOffline(false);
  }
  await expect(page.locator('main .change-sticker')).toContainText(/This Friday: starts .+ Usually /);
  await openCalendar(page);
  await page.getByRole('navigation', { name: 'Calendar view', exact: true }).getByRole('link', { name: 'Week', exact: true }).click();
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Daily walk/ })).toBeVisible();
  await expect(rowsOn(page, '2026-10-21').getByRole('link', { name: /walk/ })).toHaveCount(0);
  await expect(rowsOn(page, '2026-10-22').getByRole('link', { name: /Daily walk/ })).toBeVisible();
  const moved = rowsOn(page, '2026-10-23').getByRole('link', { name: /Later walk/ });
  await expect(moved.locator('.change-sticker')).toContainText(/This Friday: starts .+ Usually /);
  await moved.click();
  await expect(page).toHaveURL(/occurrence=2026-10-21$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Later walk', exact: true })).toBeVisible();
  await expect(page.getByText(/4:00\s*pm/i).first()).toBeVisible();
  await page.getByRole('button', { name: 'Cancel this one', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel this one', exact: true }).click();
  await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Entire series', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Daily walk', exact: true })).toBeVisible();
  await expect(page.getByText('Cancelled', { exact: true })).toHaveCount(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`calendar accessibility, ${scheme}`, () => {
    test.use({ colorScheme: scheme });
    test('calendar, event form, audience confirmation and detail have no serious or critical axe violations', async ({ page }) => {
      await firstRun(page, { name: 'Rowan' });
      await openCalendar(page);
      const check = (state: string): Promise<void> => expectNoSeriousViolations(page, `${state} (${scheme})`);
      await check('calendar');
      await page.getByRole('link', { name: 'New event', exact: true }).click();
      await page.locator('#event-summary').fill('Accessible appointment');
      await page.getByRole('checkbox', { name: 'End date', exact: true }).check();
      await page.locator('#event-repeat').selectOption('WEEKLY');
      await page.locator('#event-repeat-end').selectOption('count');
      await check('event form');
      await page.getByRole('button', { name: 'Save event', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await check('audience confirmation');
      await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Accessible appointment', exact: true })).toBeVisible();
      await check('event detail');
    });
  });
}

test('a child reads an explicitly shared event but cannot create or edit events or read a guardian-only audience', async ({ page }) => {
  await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await newEvent(page, 'Sam swimming');
  await page.getByRole('group', { name: 'Who is this event for?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
  await page.getByRole('group', { name: 'Who can see this event?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
  const sharedUrl = await saveWithNewAudience(page, 'guardian');
  const localPromise = page.getByText('Sam will see it the next time they open Fathom on this device.', { exact: true });
  await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
  await expect(localPromise).toHaveCount(0);
  // The phone's path (trial 23, Step 4c): a second event for the same set reuses the audience that now exists, with Sam's profile on this device. It asks
  // nothing, waits for no delivery to Sam's profile, and reaches its detail at once (calendar save stall fix; 09 §3).
  await newEvent(page, 'Reused audience visit');
  await page.getByRole('group', { name: 'Who is this event for?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
  await page.getByRole('group', { name: 'Who can see this event?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
  await newEvent(page, 'Guardian private appointment');
  await page.getByRole('group', { name: 'Who can see this event?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).uncheck();
  const privateUrl = await saveWithNewAudience(page, 'guardian');
  // Only the guardian's own profile, while it is in front, gives a child's profile the key of a new audience (m3-calendar-audiences; spec 15 section 3), and it
  // does so on the round after the save. A person who hands the phone to the child within about a second of the save can beat that give, which the app records
  // as a known limit. The child's side shows nothing to wait on, and neither does Mum's Sync panel (its "waiting for keys" counts facts this device cannot read,
  // not what the child holds), so there is no signal to wait for. The test allows the documented delay once: if the event is missing, it goes back to Mum, whose
  // opening gives the keys, and then to Sam again.
  const toProfile = (name: 'Sam' | 'Mum'): Promise<void> => switchProfile(page, name);
  const samSees = (summary: RegExp) => rowsOn(page, DATE).getByRole('link', { name: summary });
  await toProfile('Sam');
  await openCalendar(page);
  await expect(page.getByRole('link', { name: 'New event', exact: true })).toHaveCount(0);
  const arrived = await expect(samSees(/Sam swimming/)).toBeVisible({ timeout: 5_000 }).then(() => true, () => false);
  if (!arrived) {
    // Visible in the report: the direct-path case below is what shows the product gives without this detour.
    test.info().annotations.push({ type: 'child-give-fallback', description: 'Sam swimming missing 5 s after the switch; went via Mum' });
    console.warn('child-give-fallback: Sam swimming missing 5 s after the switch; went via Mum');
    await toProfile('Mum');
    await page.waitForTimeout(5_000);
    await toProfile('Sam');
    await openCalendar(page);
  }
  await expect(samSees(/Sam swimming/)).toBeVisible();
  // The reused audience is the same tier, so it reads the same way.
  await expect(samSees(/Reused audience visit/)).toBeVisible();
  await samSees(/Sam swimming/).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sam swimming', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Edit event', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cancel event', exact: true })).toHaveCount(0);
  // Follow qualified addresses through SPA navigation so the child's current profile remains open.
  for (const target of [`${sharedUrl}/edit`, privateUrl]) {
    await page.evaluate((href) => { const link = document.createElement('a'); link.href = href; document.body.append(link); link.click(); link.remove(); }, target);
    await expect(page.getByRole('heading', { level: 1, name: 'Guardian private appointment', exact: true })).toHaveCount(0);
    await expect(page.locator('#event-summary')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save event', exact: true })).toHaveCount(0);
    await expect(page.getByRole('alert').or(page.getByRole('status')).filter({ hasText: /Only guardians|find this event/ })).toBeVisible();
  }
  await toProfile('Mum');
  await newEvent(page, 'After swimming');
  await page.getByRole('group', { name: 'Who can see this event?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
  await expect(localPromise).toBeVisible();
  await toProfile('Sam');
  await openCalendar(page);
  await expect(samSees(/After swimming/)).toBeVisible();
});

test('a child reads an event saved to a new audience within seconds, with no detour through the guardian', async ({ page }) => {
  await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await newEvent(page, 'Sam swimming');
  await page.getByRole('group', { name: 'Who is this event for?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
  await page.getByRole('group', { name: 'Who can see this event?', exact: true }).getByRole('checkbox', { name: 'Sam', exact: true }).check();
  await saveWithNewAudience(page, 'guardian');
  // The guardian stays in front for 10 s, well under the 60-second rule: the child pass looks at the child on the round after the save, because the audience
  // source changed (m3-calendar-audiences). Nothing else looks inside those seconds, so without that look the event is missing here. There is no detour.
  await page.waitForTimeout(10_000);
  await switchProfile(page, 'Sam');
  await openCalendar(page);
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Sam swimming/ })).toBeVisible({ timeout: 5_000 });
});

test('a guardian stops unfinished sharing, reopens the draft and shares it with a child', async ({ page }) => {
  await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await newEvent(page, 'Museum visit');
  const readers = page.getByRole('group', { name: 'Who can see this event?', exact: true });
  await readers.getByRole('checkbox', { name: 'Sam', exact: true }).uncheck();
  const setSignerState = (state: 'asleep' | 'wake') => page.evaluate((action) => {
    (globalThis as unknown as { __fathomTestSigner: TestSignerHandle }).__fathomTestSigner.fake[action]();
  }, state);
  await setSignerState('asleep');
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Continue', exact: true }).click();
  await openCalendar(page);
  await page.getByRole('button', { name: 'Stop sharing setup', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Stop sharing setup', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop sharing setup', exact: true })).toHaveCount(0);
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Museum visit/ })).toHaveCount(0);
  await setSignerState('wake');
  await page.getByRole('link', { name: 'Continue this event', exact: true }).click();
  await expect(page.locator('#event-summary')).toHaveValue('Museum visit');
  await readers.getByRole('checkbox', { name: 'Sam', exact: true }).check();
  await saveWithNewAudience(page, 'guardian');
  // Close the guardian session immediately after the save. Opening it again must finish giving Sam the key.
  await page.reload();
  await page.getByRole('button', { name: 'Mum Locked', exact: true }).click();
  await page.locator('#lock-secret').fill(PIN);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Mum\. Choose whose space to show/ })).toBeVisible();
  await page.waitForTimeout(10_000);
  await switchProfile(page, 'Sam');
  await openCalendar(page);
  await expect(rowsOn(page, DATE).getByRole('link', { name: /Museum visit/ })).toBeVisible();
});

test.describe('phone calendar', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('defaults to agenda and keeps the event form, audience dialog and detail within the phone width', async ({ page }, testInfo) => {
    await firstRun(page, { name: 'Rowan' });
    await page.locator('nav[aria-label="Main navigation"] a[href="/calendar"]').first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Calendar', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Calendar view', exact: true }).getByRole('link', { name: 'Agenda', exact: true })).toHaveAttribute('aria-current', 'page');
    const fits = async (state: string): Promise<void> => {
      const widths = await page.evaluate(() => ({ viewport: window.innerWidth, content: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) }));
      expect(widths.content, `${state} must not scroll horizontally at375px`).toBeLessThanOrEqual(widths.viewport);
    };
    await fits('agenda');
    await page.screenshot({ path: testInfo.outputPath('calendar-phone-agenda.png'), fullPage: true });
    await page.locator('#calendar-date').fill(DATE);
    await page.getByRole('link', { name: 'New event', exact: true }).click();
    await page.locator('#event-summary').fill('An appointment entered on the phone');
    await page.locator('#event-description').fill('The full event form should remain readable without sideways scrolling.');
    await page.locator('#event-location').fill('High Street practice');
    await page.locator('#event-start-time').fill('14:30');
    await page.locator('#event-zone').fill('Europe/London');
    await page.getByRole('checkbox', { name: 'End date', exact: true }).check();
    await page.locator('#event-end-time').fill('15:30');
    await page.locator('#event-end-zone').fill('Europe/London');
    await page.locator('#event-repeat').selectOption('WEEKLY');
    await page.locator('#event-repeat-end').selectOption('count');
    await page.locator('#event-count').fill('2');
    await fits('timed event form with endpoints and recurrence');
    await page.screenshot({ path: testInfo.outputPath('calendar-phone-form.png'), fullPage: true });
    await page.getByRole('button', { name: 'Save event', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Set up your calendar', exact: true })).toBeVisible();
    await fits('audience confirmation');
    const bounds = await dialog.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(375);
    await page.screenshot({ path: testInfo.outputPath('calendar-phone-audience.png') });
    await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page).toHaveURL(/\/calendar\/event\/[0-9a-f]{64}\/[0-9a-f]{32}$/);
    await expect(page.getByRole('heading', { level: 1, name: 'An appointment entered on the phone', exact: true })).toBeVisible();
    await fits('event detail');
    await page.screenshot({ path: testInfo.outputPath('calendar-phone-detail.png'), fullPage: true });
  });
});

test('an existing event can add an audience member while every previous reader stays selected and locked', async ({ page }) => {
  await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  // A second family member needs no local profile to be selectable in an audience.
  await page.locator('#child-name').fill('Ada');
  await page.locator('#child-birth').fill('2018-06');
  await page.getByRole('checkbox', { name: /^Make a profile for them on this device now/ }).uncheck();
  await page.getByRole('button', { name: 'Add child', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Add Ada', exact: true }).click();
  await expect(page.locator('section[aria-labelledby="members-h"] li').filter({ has: page.getByText('Ada', { exact: true }) })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#child-name')).toBeVisible();

  await newEvent(page, 'Shared swimming lesson');
  const audience = page.getByRole('group', { name: 'Who can see this event?', exact: true });
  await expect(audience.getByRole('checkbox', { name: 'Sam', exact: true })).toBeChecked();
  await expect(audience.getByRole('checkbox', { name: 'Ada', exact: true })).toBeChecked();
  // Choosing a narrower audience is allowed before the event exists.
  await audience.getByRole('checkbox', { name: 'Ada', exact: true }).uncheck();
  const eventUrl = await saveWithNewAudience(page, 'guardian');
  await page.getByRole('link', { name: 'Edit event', exact: true }).click();
  await expect(audience.getByRole('checkbox', { name: 'Sam', exact: true })).toBeChecked();
  await expect(audience.getByRole('checkbox', { name: 'Sam', exact: true })).toBeDisabled();
  await expect(audience.getByRole('checkbox', { name: 'Ada', exact: true })).not.toBeChecked();
  await expect(audience.getByRole('checkbox', { name: 'Ada', exact: true })).toBeEnabled();
  await expect(audience.getByText('Removing someone from an existing event’s audience is not available yet. You can add more people.', { exact: true })).toBeVisible();
  await audience.getByRole('checkbox', { name: 'Ada', exact: true }).check();
  // Ada is new to it, so it asks first. "Go back" gives the form back as it was.
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  await page.getByRole('dialog', { name: 'Share this with Ada?' }).getByRole('button', { name: 'Go back', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save event', exact: true })).toBeFocused();
  await expect(audience.getByRole('checkbox', { name: 'Ada', exact: true })).toBeChecked();
  expect(await saveWithNewAudience(page, 'guardian', 'Ada')).toBe(eventUrl);
  await expect(page.getByRole('heading', { level: 1, name: 'Shared swimming lesson', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Edit event', exact: true }).click();
  for (const name of ['Sam', 'Ada']) {
    await expect(audience.getByRole('checkbox', { name, exact: true })).toBeChecked();
    await expect(audience.getByRole('checkbox', { name, exact: true })).toBeDisabled();
  }
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a to-do deadline on the calendar opens that to-do, and Back returns to the calendar day it was on', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await nav(page, '/plan');
  await page.getByRole('textbox', { name: 'To-do' }).fill('Return library books');
  await page.locator('#quick-date').fill(DATE);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /Return library books/ })).toBeVisible();

  await openCalendar(page);
  const calendarUrl = page.url();
  await rowsOn(page, DATE).getByRole('link', { name: /Return library books/ }).click();
  await expect(page).toHaveURL(/\/plan\/todo\/[0-9a-f]{32}\?owner=[0-9a-f]{64}/);
  await expect(page.getByRole('checkbox', { name: /Return library books/ })).toBeVisible();
  await page.getByRole('link', { name: 'Back to calendar', exact: true }).click();
  await expect(page).toHaveURL(calendarUrl);
});

test('single-entry and grouped journal markers return to the chosen calendar view', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  for (const number of [1, 2]) {
    await writeEntry(page, { title: 'Field trip ' + number, text: 'Walked around the lake.' });
    await nav(page, '/calendar');
    await page.getByRole('navigation', { name: 'Calendar view' }).getByRole('link', { name: 'Day', exact: true }).click();
    await expect(page).toHaveURL(/view=day&date=\d{4}-\d{2}-\d{2}$/);
    const calendarUrl = page.url();
    await page.getByRole('link', { name: new RegExp('Journal entries: ' + number) }).click();
    if (number === 2) {
      await expect(page.locator('.row-link')).toHaveCount(2);
      await page.locator('.row-link').first().click();
    }
    await expect(page.locator('article.entry')).toContainText('Walked around the lake.');
    if (number === 1) {
      await page.getByRole('link', { name: 'Edit entry' }).click();
      await page.locator('#entry-title').fill('Field trip notes');
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await page.locator('.actions button.primary').click();
      await expect(page.locator('article.entry')).toContainText('Field trip notes');
    }
    await page.getByRole('link', { name: 'Back to calendar', exact: true }).click();
    await expect(page).toHaveURL(calendarUrl);
  }
});

test('a failed calendar download is visible beside Export on a small phone and clears on retry', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 540 });
  await firstRun(page, { name: 'Rowan' });
  await nav(page, '/calendar');
  const save = page.getByRole('button', { name: 'Export this view', exact: true });
  await expect(save).toBeEnabled();
  await page.evaluate(() => {
    const makeUrl = URL.createObjectURL;
    URL.createObjectURL = (file) => {
      if (file instanceof Blob && file.type.startsWith('text/calendar')) {
        URL.createObjectURL = makeUrl;
        throw new DOMException('Download unavailable', 'UnknownError');
      }
      return makeUrl.call(URL, file);
    };
  });
  await save.click();
  const alert = page.getByRole('alert').filter({ hasText: /calendar could not be exported/ });
  await expect(alert).toBeVisible();
  await expect(alert).toBeInViewport({ ratio: 1 });
  const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
  expect(download.suggestedFilename()).toMatch(/^fathom-calendar-.*\.ics$/);
  await expect(alert).toHaveCount(0);
});

test('a second edit cannot overwrite an unfinished occurrence by editing the series', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await newEvent(page, 'Park trip');
  await page.locator('#event-repeat').selectOption('DAILY');
  await page.locator('#event-repeat-end').selectOption('count');
  await page.locator('#event-count').fill('3');
  await saveWithNewAudience(page, 'solo');
  const week = async () => {
    await openCalendar(page);
    await page.getByRole('navigation', { name: 'Calendar view' }).getByRole('link', { name: 'Week', exact: true }).click();
    await expect(page).toHaveURL(/view=week&date=2026-10-20/);
  };
  await week();
  await rowsOn(page, '2026-10-21').getByRole('link', { name: /Park trip/ }).click();
  await page.getByRole('link', { name: 'Change this one', exact: true }).click();
  await page.locator('#event-summary').fill('Park with friends');
  await week();
  await rowsOn(page, '2026-10-22').getByRole('link', { name: /Park trip/ }).click();
  await page.getByRole('link', { name: 'Change them all', exact: true }).click();
  const resume = page.getByRole('link', { name: 'Continue this event', exact: true });
  await expect(resume).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await resume.evaluate(link => {
    const box = link.getBoundingClientRect();
    return link.getClientRects().length === 1 && box.left >= 0 && box.right <= innerWidth && box.height >= 44;
  })).toBe(true);
  await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
  await page.setViewportSize({ width: 360, height: 640 });
  await expect(page.locator('#event-summary')).toHaveCount(0);
  await resume.click();
  await expect(page.locator('#event-summary')).toHaveValue('Park with friends');
  await expect(page.locator('#event-start-date')).toHaveValue('2026-10-21');
  const query = new URL(page.url()).searchParams;
  expect(query.get('scope')).toBe('occurrence');
  expect(query.get('occurrence')).toBe('2026-10-21');
  expect(query.get('from')).toBe('/calendar?view=week&date=2026-10-20');
  await page.getByRole('button', { name: 'Save event', exact: true }).click();
  // The editor has a link of the same name: wait for the saved event's page.
  await expect(page.getByText('Saved on this device.', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Back to calendar', exact: true }).click();
  await expect(rowsOn(page, '2026-10-21').getByRole('link', { name: /Park with friends/ })).toBeVisible();
  await expect(rowsOn(page, '2026-10-22').getByRole('link', { name: /Park trip/ })).toBeVisible();
});
