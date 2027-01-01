import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './base';
import { expectNoSeriousViolations } from './axe';
import { makeFixture, tempDir } from './fixtures/exports';
import { handOver, addChildWithProfile, firstRun, goOnApart, nav, signerRequests, startRestore } from './helpers';

async function openFamily(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.locator('a[href="/settings/family"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Family', exact: true })).toBeVisible();
}

async function openMe(page: Page): Promise<void> {
  await nav(page, '/settings');
  await page.getByRole('link', { name: /^Me / }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Me', exact: true })).toBeVisible();
}

function memberRow(page: Page, name: string): Locator {
  return page.locator('section[aria-labelledby="members-h"] li, .me-person').filter({ has: page.getByText(name, { exact: true }) });
}

function colourControl(page: Page, row: Locator): Locator {
  return new URL(page.url()).pathname === '/settings/me'
    ? row.getByRole('button', { name: 'Name and colour', exact: true })
    : row.getByRole('button', { name: /^Edit .*name and colour$/ });
}

async function editMember(page: Page, name: string, nextName: string, colour: string): Promise<void> {
  const row = memberRow(page, name);
  await colourControl(page, row).click();
  await row.getByRole('textbox', { name: 'Name', exact: true }).fill(nextName);
  await row.getByRole('radio', { name: colour, exact: true }).check();
  await row.getByRole('button', { name: 'Review changes' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
}

const recordsSigned = async (page: Page): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4464').length;

test('a solo adult changes their own name and colour only after confirmation; the chip and reload use the accepted name', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await openMe(page);
  const before = await recordsSigned(page);
  await editMember(page, 'Rowan', 'Ro', 'Orange');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Change Rowan’s name and colour?' })).toBeVisible();
  await expect(dialog).toContainText('Change Rowan (Blue) to Ro (Orange) in your settings.');
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  expect(await recordsSigned(page)).toBe(before);
  await expect(memberRow(page, 'Rowan').locator('.row-main')).toHaveAttribute('data-colour', 'blue');
  await dialog.getByRole('button', { name: 'Save name and colour' }).click();
  await expect(memberRow(page, 'Ro').locator('.row-main')).toHaveAttribute('data-colour', 'orange');
  await expect(page.getByRole('button', { name: /^Ro\. Choose whose space to show/ })).toHaveAttribute('data-colour', 'orange');
  await expect.poll(() => recordsSigned(page)).toBe(before + 1);
  await page.reload();
  await expect(page.getByRole('button', { name: /^Ro\. Choose whose space to show/ })).toHaveAttribute('data-colour', 'orange');
  await expect(memberRow(page, 'Ro')).toBeVisible();
  await expect(memberRow(page, 'Rowan')).toHaveCount(0);
});

test('cancelling the editor and declining its confirmation preserve the accepted name and colour', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await openMe(page);
  const before = await recordsSigned(page);
  let row = memberRow(page, 'Rowan');
  await colourControl(page, row).click();
  await row.getByRole('textbox', { name: 'Name', exact: true }).fill('Discarded draft');
  await row.getByRole('radio', { name: 'Orange', exact: true }).check();
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(row.getByRole('textbox')).toHaveCount(0);
  await editMember(page, 'Rowan', 'Declined change', 'Orange');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  row = memberRow(page, 'Rowan');
  await expect(colourControl(page, row)).toBeEnabled();
  await expect(row.locator('.row-main')).toHaveAttribute('data-colour', 'blue');
  await expect(page.getByRole('button', { name: /^Rowan\. Choose whose space to show/ })).toBeVisible();
  expect(await recordsSigned(page)).toBe(before);
  await page.reload();
  await expect(memberRow(page, 'Rowan').locator('.row-main')).toHaveAttribute('data-colour', 'blue');
  await expect(page.getByText('Declined change', { exact: true })).toHaveCount(0);
});

test('a guardian edits a child; member, space and profile labels agree, and the child has no family editing controls', async ({ page }) => {
  await firstRun(page, { name: 'Mum', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  const oldColour = await memberRow(page, 'Sam').locator('.row-main').getAttribute('data-colour');
  expect(oldColour).toBeTruthy();
  await editMember(page, 'Sam', 'Samuel', 'Purple');
  const oldLabel = oldColour![0]!.toUpperCase() + oldColour!.slice(1);
  await expect(page.getByRole('dialog')).toContainText(`Change Sam (${oldLabel}) to Samuel (Purple) in the family record.`);
  await page.getByRole('dialog').getByRole('button', { name: 'Save name and colour' }).click();
  await expect(memberRow(page, 'Samuel').locator('.row-main')).toHaveAttribute('data-colour', 'purple');
  await expect(memberRow(page, 'Samuel').getByText('Changed.', { exact: true })).toBeVisible();
  await expect(memberRow(page, 'Samuel')).toContainText("Samuel's Fathom shows it the next time it opens on this device.");
  await expect(page.getByRole('button', { name: "Remove Samuel's profile from this device", exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Choose whose space to show/ }).click();
  await expect(page.locator('#person-menu').getByRole('button', { name: 'Samuel', exact: true })).toHaveAttribute('data-colour', 'purple');
  await page.locator('#person-menu').getByRole('button', { name: 'Samuel', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Samuel\. Choose whose space to show/ })).toHaveAttribute('data-colour', 'purple');
  await handOver(page, 'Your Fathom locks first. Samuel can then open their own.');
  await expect(page.getByText("Samuel's Fathom has their own day and what the family shares with them.", { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^Samuel/ }).click();
  await expect(page.getByRole('button', { name: /^Samuel\. Choose whose space to show/ })).toHaveAttribute('data-colour', 'purple');
  await nav(page, '/settings');
  await expect(page.locator('a[href="/settings/family"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Edit .*name and colour$/ })).toHaveCount(0);
  // A manually followed family address is held to the same child permissions as the navigation.
  await page.evaluate(() => {
    const a = document.createElement('a');
    a.href = '/settings/family';
    document.body.append(a);
    a.click();
    a.remove();
  });
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('button', { name: /^Edit .*name and colour$/ })).toHaveCount(0);
});

test('an ordinary guardian can see members but has no name or colour editing controls', async ({ page }) => {
  const file = await makeFixture(tempDir('member-permissions'), 'ordinary-guardian.fathom', { facts: 1, otherManager: { name: 'Casey' } });
  await startRestore(page, file.path);
  await goOnApart(page);
  await expect(page.getByRole('heading', { name: 'Is this the right guardian?' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Yes, that is right' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await openFamily(page);
  await expect(memberRow(page, 'Casey')).toBeVisible();
  await expect(page.getByText('The managing guardian can change names and colours for everyone in the family.')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Edit .*name and colour$/ })).toHaveCount(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test.describe(`member editing accessibility, ${scheme}`, () => {
    test.use({ colorScheme: scheme });

    test('family editor and confirmation have no serious or critical axe violations', async ({ page }) => {
      await firstRun(page, { name: 'Rowan' });
      await openMe(page);
      const row = memberRow(page, 'Rowan');
      await colourControl(page, row).click();
      await expect(row.getByRole('textbox', { name: 'Name', exact: true })).toBeVisible();
      const check = (state: string): Promise<void> => expectNoSeriousViolations(page, `${state} (${scheme})`);
      await check('member editor');
      await row.getByRole('textbox', { name: 'Name', exact: true }).fill('Ro');
      await row.getByRole('radio', { name: 'Orange', exact: true }).check();
      await row.getByRole('button', { name: 'Review changes' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await check('member confirmation');
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    });
  });
}

test('reloading the cover does not reopen the page that was handed over', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await nav(page, '/plan');
  await page.getByRole('button', { name: 'Hand over', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Hand over', exact: true }).click();
  await expect(page.getByRole('button', { name: "Choose who's using Fathom", exact: true })).toBeEnabled();
  await expect(page.locator('.frame, .plan, dialog')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: /^Sam/ }).or(page.locator('#lock-secret'))).toBeVisible();
  await expect(page.locator('.frame, .plan, dialog')).toHaveCount(0);
});

test('the Family panel previews a duplicate colour, confirms the signed change and shows it on the child’s next open', async ({ page }) => {
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04', colour: 'Orange' });
  await nav(page, '/');
  const panel = page.getByRole('region', { name: 'Family', exact: true });
  await panel.getByRole('button', { name: "Sam's colour", exact: true }).click();
  const picker = panel.getByRole('group', { name: "Sam's colour", exact: true });
  await expect(picker.getByRole('radio')).toHaveCount(8);
  await picker.getByRole('radio', { name: /Blue.*Alex's colour/ }).check();
  await expect(picker).toContainText("Alex uses blue too. Sam's things and theirs will look alike.");
  await expect(picker.locator('.preview')).toHaveAttribute('data-colour', 'blue');
  await panel.getByRole('button', { name: 'Review changes', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Change Sam (Orange) to Sam (Blue) in the family record.');
  await dialog.getByRole('button', { name: 'Save name and colour', exact: true }).click();
  await expect(panel.getByText('Changed.', { exact: true })).toBeVisible();
  await expect(panel).toContainText("Sam's Fathom shows it the next time it opens on this device.");
  await handOver(page);
  await page.getByRole('button', { name: /^Sam/ }).click();
  await expect(page.getByRole('button', { name: /^Sam\. Choose whose space to show/ })).toBeVisible();
  await expect(page.locator('.frame')).toHaveAttribute('data-colour', 'blue');
  await openMe(page);
  await expect(page.getByText('Alex looks after colours.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Name and colour', exact: true })).toHaveCount(0);
  await expect(page.getByRole('radio', { name: 'Blue', exact: true })).toHaveCount(0);
});

test('a profile left by an add that was not finished stands beside the child\'s own in the picker and in Settings, told apart in each', async ({ page }) => {
  test.setTimeout(120_000);
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2017-04' });
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((done, fail) => { const q = indexedDB.open('fathom-device'); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
    const tx = db.transaction('profiles', 'readwrite'), all = tx.objectStore('profiles');
    all.getAll().onsuccess = (e) => { for (const row of (e.target as IDBRequest<{ role: string }[]>).result) if (row.role === 'child') all.put({ ...row, id: 'cd'.repeat(16), device: 'ab'.repeat(32), unlisted: true }); };
    await new Promise<void>((done, fail) => { tx.oncomplete = () => done(); tx.onerror = () => fail(tx.error); });
    db.close();
  });
  await page.reload();
  const sams = page.getByRole('main').getByRole('listitem').filter({ has: page.getByRole('button', { name: /^Sam/ }) });
  await expect(sams).toHaveCount(2);
  const left = sams.filter({ hasText: "The family doesn't have this profile." });
  await expect(left).toHaveCount(1);
  await expect(left.getByRole('button', { name: /^Sam\s+Not in the family/ })).toBeVisible();
  await expect(sams.filter({ hasText: "Sam's Fathom has their own day" })).toHaveCount(1);
  await expectNoSeriousViolations(page, 'the picker with an unfinished profile');
  await page.getByRole('button', { name: /^Alex/ }).first().click();
  await page.locator('#lock-secret').fill('123456');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await openFamily(page);
  const members = page.locator('section[aria-labelledby="members-h"]');
  await expect(members.getByText("The family doesn't have this profile of Sam's.")).toHaveCount(1);
  await expect(members.getByText('Sam has a profile on this device.')).toHaveCount(1);
  await expect(members.getByRole('button', { name: "Remove Sam's profile from this device" })).toHaveCount(2);
});

test('a profile left by an add that was not finished is listed as one, and is deleted only after a yes that says so', async ({ page }) => {
  test.setTimeout(120_000);
  await firstRun(page, { name: 'Alex', family: true });
  await addChildWithProfile(page, { name: 'Sam', birth: '2017-04' });
  // The state such an add leaves: a child profile whose device the family knows nothing of.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((done, fail) => { const q = indexedDB.open('fathom-device'); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
    const tx = db.transaction('profiles', 'readwrite'), all = tx.objectStore('profiles');
    all.getAll().onsuccess = (e) => { for (const row of (e.target as IDBRequest<{ role: string; device: string }[]>).result) if (row.role === 'child') all.put({ ...row, device: 'ab'.repeat(32), unlisted: true }); };
    await new Promise<void>((done, fail) => { tx.oncomplete = () => done(); tx.onerror = () => fail(tx.error); });
    db.close();
  });
  await page.reload();
  const pick = page.getByRole('button', { name: /^Alex/ }).first();
  await expect(pick.or(page.locator('#lock-secret')).first()).toBeVisible();
  if (await pick.isVisible()) await pick.click();
  await page.locator('#lock-secret').fill('123456');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await openFamily(page);
  const left = page.locator('section[aria-labelledby="members-h"] li').filter({ hasText: "The family doesn't have this profile of Sam's." });
  await expect(left).toHaveCount(1);
  await expect(page.getByText('Sam has a profile on this device.')).toHaveCount(0);
  const remove = left.getByRole('button', { name: "Remove Sam's profile from this device" });
  await remove.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('what is written in it may be only on this device');
  await expectNoSeriousViolations(page, 'removing an unfinished add');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(left).toHaveCount(1);
  await remove.click();
  await dialog.getByRole('button', { name: 'Remove the profile', exact: true }).click();
  await expect(left).toHaveCount(0);
});
