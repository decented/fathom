import { readFileSync } from 'node:fs';
import { expect, test } from './base';
import { firstRun, nav, signerRequests } from './helpers';

// A part of the signed-in frame that loads after the first screen can fail to load (an app left on the lock screen across a deploy finds the old chunk files gone). The frame says so once,
// with a Reload button, instead of leaving the flows that part runs to fail unseen (spec 15 §1). The service worker is blocked so that the route sees every request.
test.use({ serviceWorkers: 'block' });

/** The built file of a lazily loaded module, from the manifest the build leaves beside the client output. */
function chunkOf(source: string): string {
  const manifest = JSON.parse(readFileSync('.svelte-kit/output/client/.vite/manifest.json', 'utf8')) as Record<string, { file: string }>;
  const entry = manifest[source];
  if (entry === undefined) throw new Error(`${source} is not in the build manifest`);
  return entry.file;
}

test('two frame parts that cannot load give one line asking for a reload, and the rest of the frame works', async ({ page }) => {
  for (const source of ['src/lib/ui/stamp/StampHost.svelte', 'src/lib/ui/reminders/ReminderHost.svelte']) {
    await page.route(`**/${chunkOf(source)}`, (route) => route.abort());
  }
  await firstRun(page, { name: 'Sam' });
  const line = page.getByRole('status').filter({ hasText: "Part of Fathom didn't load. Reload to finish what you started." });
  await expect(line).toHaveCount(1);
  const reload = line.getByRole('button', { name: 'Reload' });
  await expect(reload).toBeVisible();
  // The rest of the frame is unharmed.
  await nav(page, '/log');
  await expect(page.locator('main h1').first()).toBeVisible();
  await expect(line).toHaveCount(1);
  // Reload loads the page again.
  await page.unroute('**/*');
  await Promise.all([page.waitForEvent('load'), reload.click()]);
});

// A flow that waits on a screen that cannot load ends as declined: nothing is changed, nothing is signed, and the person is told to reload.
test('a confirmation that cannot load declines the flow that waits on it, changes nothing and shows the line', async ({ page }) => {
  await page.route(`**/${chunkOf('src/lib/ui/settings/ConfirmChange.svelte')}`, (route) => route.abort());
  await firstRun(page, { name: 'Rowan' });
  const signed = async (): Promise<number> => (await signerRequests(page)).filter((r) => r === 'sign_event:4464').length;
  await nav(page, '/settings');
  await page.locator('a[href="/settings/storage"]').first().click();
  await expect(page.getByText('This device only', { exact: true })).toBeVisible();
  const before = await signed();
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  await page.getByRole('button', { name: 'Review change' }).click();
  const line = page.getByRole('status').filter({ hasText: "Part of Fathom didn't load. Reload to finish what you started." });
  await expect(line).toHaveCount(1);
  await expect(line.getByRole('button', { name: 'Reload' })).toBeVisible();
  // The flow is over, not waiting: no dialog, the storage page is as it was and its form opens again, and nothing was signed.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('This device only', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on sync' })).toBeEnabled();
  await page.getByRole('button', { name: 'Turn on sync' }).click();
  await expect(page.getByRole('button', { name: 'Review change' })).toBeEnabled();
  expect(await signed()).toBe(before);
  await expect(line).toHaveCount(1);
});
