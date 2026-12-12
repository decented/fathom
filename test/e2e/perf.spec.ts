import { existsSync, statSync } from 'node:fs';
import { expect, test } from './base';
import { makeFixture, tempDir } from './fixtures/exports';
import { PIN, restoreFile, setPin } from './helpers';

// Plan Task 21 round 2: opening a profile with 5,000 facts (the `perf` project, tag @perf; `npm run e2e:perf`). The profile is made the way the plan says: a 5,000-fact export file is
// made in Node (test/e2e/fixtures/exports.ts: a real first run and 5,000 saves over the real core and the fake My Signet, into a temp directory, nothing committed), restored in
// Chromium, given a PIN, and then reopened: the time from pressing Unlock to Today showing its content (not "Loading") is the number.
//
// Threshold. The spec states none (spec 16 §9 and 14 have no timing for an open). This test records the number and holds it to a generous ceiling, chosen here, for spec 16 §9 to adopt:
// OPEN_CEILING_MS, 10 seconds, median of three. Measured on a laptop: about 1.3 s. It is a regression alarm against something an order of magnitude off, not a promise: a CI runner is slower and noisier.
//
// `FATHOM_PERF_FIXTURE=/path/to/file.fathom` skips making the file (for iterating on this test); the file must be a 5,000-fact one made by this module.

const FACTS = 5000;
/** Unlock to Today rendered, with 5,000 facts, in Chromium on a CI runner. See the threshold note above. */
const OPEN_CEILING_MS = 10_000;
const RUNS = 3;

test('@perf opening a profile with 5,000 facts: unlock to Today rendered', async ({ page }, testInfo) => {
  test.setTimeout(30 * 60_000);
  const given = process.env['FATHOM_PERF_FIXTURE'];
  let file: string;
  if (given !== undefined && given !== '' && existsSync(given)) {
    file = given;
  } else {
    const made = await makeFixture(tempDir('perf'), 'facts-5000.fathom', { facts: FACTS });
    file = made.path;
    testInfo.annotations.push({ type: 'fixture', description: `${FACTS} facts, ${made.bytes} bytes, made in ${made.tookMs} ms` });
  }
  testInfo.annotations.push({ type: 'fixture size', description: `${statSync(file).size} bytes` });

  const restoreBegan = Date.now();
  await restoreFile(page, file);
  const restoreMs = Date.now() - restoreBegan;
  testInfo.annotations.push({ type: 'restore', description: `${restoreMs} ms` });

  await setPin(page);

  const opens: number[] = [];
  for (let run = 1; run <= RUNS; run++) {
    await page.goto('/');
    await expect(page.locator('#lock-secret')).toBeVisible();
    await page.locator('#lock-secret').fill(PIN);
    const began = Date.now();
    await page.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
    // Today shows "Loading" until the profile's view is built; its content is what "rendered" means.
    await expect(page.locator('#due-h')).toBeVisible({ timeout: 120_000 });
    opens.push(Date.now() - began);
  }
  const sorted = [...opens].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  testInfo.annotations.push({ type: 'open', description: `unlock to Today rendered, ${RUNS} runs: ${opens.join(', ')} ms (median ${median} ms, ceiling ${OPEN_CEILING_MS} ms)` });
  console.log(`PERF restore ${restoreMs} ms; open (unlock to Today rendered) ${opens.join(', ')} ms; median ${median} ms; ceiling ${OPEN_CEILING_MS} ms`);

  // The data really is all there: the Log lists entries from the file, and the last of the 5,000 is found by search.
  await page.locator('nav[aria-label="Main navigation"] a[href="/log"]').first().click();
  await expect(page.getByRole('link', { name: /Fixture entry/ }).first()).toBeVisible();
  await page.getByLabel('Search your journal').fill(`Fixture entry ${FACTS}`);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByRole('link', { name: new RegExp(`Fixture entry ${FACTS}$`) })).toBeVisible();
  expect(median, `median open time of ${RUNS} runs`).toBeLessThan(OPEN_CEILING_MS);
});
