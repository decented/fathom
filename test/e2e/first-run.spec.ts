import { type Locator, type Page } from '@playwright/test';
import { expect, test } from './base';
import { expectFocusVisible } from './axe';
import { handOver, addChildWithProfile, firstRun, nav, PIN, signerRequests, writeEntry } from './helpers';

/** Presses Tab until `target` has focus, at most `limit` times (a control that cannot be reached by keyboard fails the test). */
async function tabTo(page: Page, target: Locator, limit = 60): Promise<void> {
  for (let i = 0; i < limit; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
    await expectFocusVisible(page, 'Tab');
  }
  await expect(target).toBeFocused();
}

// Plan Task 21 flows: first run solo with the keyboard alone (spec 16 §9), and first run as a family with a child and the child's profile (spec 01 §5).

test('an unanswered persistent storage prompt leaves first run and writing available', async ({ page }) => {
  const errors: Error[] = [];
  page.on('pageerror', (error) => { errors.push(error); });
  // Firefox may hold this promise while a browser prompt awaits a choice.
  await page.addInitScript(() => {
    navigator.storage.persist = () => new Promise<boolean>((_resolve, reject) => {
      document.documentElement.dataset['asked'] = 'yes';
      window.addEventListener('decline-persistence', () => reject(new DOMException('Declined', 'NotAllowedError')), { once: true });
    });
  });
  await firstRun(page, { name: 'Alex' });
  await expect(page.locator('html')).toHaveAttribute('data-asked', 'yes');
  await writeEntry(page, { title: 'Beach', text: 'Found a shell.' });
  await page.evaluate(() => { window.dispatchEvent(new Event('decline-persistence')); });
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Beach/ })).toBeVisible();
  expect(errors).toHaveLength(0);
  await page.reload();
  await expect(page.getByRole('link', { name: /Beach/ })).toBeVisible();
});

test('first run, solo, by keyboard alone', async ({ page }) => {
  // Tab, the arrow keys, Enter and Space only (spec 16 §9). Wherever the keyboard lands, the focus must be drawn (WCAG 2.4.7, 2.4.11).
  const press = async (key: string): Promise<void> => {
    await page.keyboard.press(key);
    if (key === 'Tab' || key.startsWith('Arrow')) await expectFocusVisible(page, `after ${key}`);
  };

  // Welcome: the page puts focus on its heading, one Tab reaches the first choice.
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome to Fathom' })).toBeFocused();
  await press('Tab');
  await expect(page.getByRole('link', { name: 'Set up Fathom' })).toBeFocused();
  await press('Enter');

  // Used before: "No, this is new" is the first control.
  await expect(page.getByRole('heading', { level: 1, name: 'Have you used Fathom before?' })).toBeFocused();
  await press('Tab');
  await expect(page.getByRole('button', { name: 'No, this is new' })).toBeFocused();
  await press('Enter');

  // Style, name and colour: radio groups are entered once and moved with the arrow keys.
  await expect(page.getByRole('heading', { level: 1, name: 'Choose a style' })).toBeFocused();
  await press('Tab');
  await expect(page.locator('input[name=style]').first()).toBeFocused();
  await press('ArrowDown');
  await expect(page.locator('input[name=style][value=journal]')).toBeChecked();
  await press('Tab');
  await expect(page.locator('#person-name')).toBeFocused();
  await page.keyboard.type('Rowan');
  await press('Tab');
  await expect(page.locator('input[name=colour]').first()).toBeFocused();
  await press('ArrowDown');
  await expect(page.locator('input[name=colour][value=green]')).toBeChecked();
  await press('Tab');
  await expect(page.getByRole('button', { name: 'Next' })).toBeFocused();
  await press('Enter');

  // Who is it for: Just me.
  await expect(page.getByRole('heading', { level: 1, name: 'Who is Fathom for?' })).toBeFocused();
  await press('Tab');
  await expect(page.getByRole('button', { name: 'Just me' })).toBeFocused();
  await press('Enter');

  // Today, and the whole of writing an entry stays on the keyboard: the Write link, the text box, Done, Save.
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 45_000 });
  await tabTo(page, page.getByRole('link', { name: 'Write', exact: true }));
  await press('Enter');
  await expect(page).toHaveURL(/\/log\/new$/);
  await tabTo(page, page.locator('#entry-text'));
  await page.keyboard.type('Written without a mouse.');
  await tabTo(page, page.getByRole('button', { name: 'Done', exact: true }));
  await press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Ready to save?' })).toBeFocused();
  await tabTo(page, page.getByRole('button', { name: 'Save entry' }));
  await press('Enter');
  await expect(page).toHaveURL(/\/log\/[0-9a-f]+\?saved=1$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Written without a mouse.' })).toBeVisible();
});

test('first run as a family: add a child with a profile; the guardian sees the child\'s entry, the child cannot see the guardian\'s private entry', async ({ page }) => {
  await firstRun(page, { name: 'Mum', family: true });
  await expect.poll(async () => (await signerRequests(page)).includes('sign_event:4464')).toBe(true);

  const mumId = await writeEntry(page, { title: 'Mum private', text: 'Only for me.' });
  await addChildWithProfile(page, { name: 'Sam', birth: '2016-04' });
  await expect(page.locator('main')).toContainText('Child, April 2016');

  // Switch to Sam (a child profile with no lock opens at once) and write there.
  await handOver(page, 'Your Fathom locks first. Sam can then open their own.');
  await page.getByRole('button', { name: /^Sam/ }).click();
  await expect(page.getByRole('button', { name: /^Sam\. Choose whose space to show/ })).toBeVisible();
  await nav(page, '/');
  await writeEntry(page, { title: 'Sam day', text: 'We went to the park.' });

  // Sam's Log holds Sam's entry and not Mum's, and Mum's entry address answers "not found" for Sam.
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Sam day/ })).toBeVisible();
  await expect(page.getByText('Mum private')).toHaveCount(0);
  await page.evaluate((id) => {
    const a = document.createElement('a');
    a.href = `/log/${id}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, mumId);
  await expect(page.getByText('We could not find that.')).toBeVisible();
  await expect(page.getByText('Only for me.')).toHaveCount(0);

  // Back to Mum (the guardian's lock is on): the Family view shows Sam's entry and still not Mum's own private one.
  await handOver(page, 'Your Fathom closes first. No lock is set, so anyone who opens it on this device can read it.');
  await page.getByRole('button', { name: /^Mum/ }).click();
  await page.locator('#lock-secret').fill(PIN);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByRole('button', { name: /^Mum\. Choose whose space to show/ })).toBeVisible();
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Mum private/ })).toBeVisible();
  await page.getByRole('button', { name: /Choose whose space to show/ }).click();
  await page.getByRole('button', { name: 'Family', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Family journal' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Sam day/ })).toBeVisible();
  await expect(page.getByText('Mum private')).toHaveCount(0);
});

/** The test signer answers with "Allow always" off, from before the first pairing: its page handle is changed as it appears. */
async function allowAlwaysOff(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(globalThis, '__fathomTestSigner', {
      configurable: true,
      set(handle: { fake: { setAllowAlways(on: boolean): void } }) {
        handle.fake.setAllowAlways(false);
        Object.defineProperty(globalThis, '__fathomTestSigner', { value: handle, configurable: true, writable: true });
      },
    });
  });
}

test('Cancel works while "Allow always" is off, and while a check waits for a Signet that does not answer', async ({ page }) => {
  await allowAlwaysOff(page);
  await page.goto('/');
  for (const asleep of [false, true]) {
    await page.getByRole('link', { name: 'Set up Fathom' }).click();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible({ timeout: 45_000 });
    if (asleep) {
      await page.evaluate(() => { (globalThis as unknown as { __fathomTestSigner: { fake: { asleep(): void } } }).__fathomTestSigner.fake.asleep(); });
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Checking that Signet will answer' })).toBeVisible();
    }
    await page.getByRole('button', { name: /Cancel/ }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Welcome to Fathom' })).toBeVisible({ timeout: 45_000 });
    // What was made is gone, and how to disconnect it in Signet is on the screen.
    await expect(page.getByText('Set-up not finished')).toHaveCount(0);
    await expect(page.getByText(/npub1/).first()).toBeVisible();
    await expect(page.getByText('Nothing was saved')).toHaveCount(0);
  }
});

test('a set-up left half-way shows on the welcome screen, and an identity already on the device leads to the list of people', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Have you used Fathom before?' })).toBeVisible({ timeout: 45_000 });
  await page.goto('/setup');
  await expect(page.getByRole('heading', { level: 1, name: 'Welcome to Fathom' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Set-up not finished' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Remove set-up/ })).toBeVisible();
  // The same Signet signs in again.
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Already set up on this device' })).toBeVisible({ timeout: 45_000 });
  await page.getByRole('button', { name: 'Show the list of people' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Who is using Fathom?' })).toBeVisible({ timeout: 45_000 });
  await page.getByRole('button', { name: /^Continue set-up/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Have you used Fathom before?' })).toBeVisible();
});

test('"Add another device" says to turn on sync first, and leads to Storage', async ({ page }) => {
  await firstRun(page, { name: 'Rowan' });
  await nav(page, '/settings');
  await page.locator('a[href="/settings/device-setup"]').first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Add another device' })).toBeFocused();
  await expect(page.getByText('Turn on sync first, in Settings, Storage. A new device gets your data through sync.', { exact: true })).toBeVisible();
  await expect(page.getByText('Setup has paused', { exact: false })).toHaveCount(0);
  await page.locator('main a[href="/settings/storage"]').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Storage', exact: true })).toBeVisible();
});
