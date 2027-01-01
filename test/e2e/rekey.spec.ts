import { expect, test } from './base';
import { addChildWithProfile, firstRun, fullestDatabase, nav, PIN, plantBlobsIn, plantRotted, profileDatabases, setPin, writeEntry } from './helpers';

// Plan Task 21 round 2: the forgotten app lock (spec 15 §4). The PIN is set, the app locked, "Forgotten your PIN?" taken, and the person signs in again with Signet: Fathom makes a new profile,
// moves everything across and removes the old one. Entries come across; drafts started but not saved stay under the old lock, and the person is told.

async function draftAndLock(page: import('@playwright/test').Page): Promise<void> {
  await firstRun(page, { name: 'Mum' });
  await writeEntry(page, { title: 'Before the lock', text: 'Saved before the PIN was forgotten.' });
  await setPin(page);
  // A started, unsaved entry: written to a draft 3 seconds after the last change (plan Global Constraints); it cannot move.
  await nav(page, '/log');
  await page.locator('a[href="/log/new"]').first().click();
  await page.locator('#entry-title').fill('Never finished');
  await page.locator('#entry-text').fill('Left as a draft.');
  await page.waitForTimeout(3500);
  // The lock stands from the next open: a reload asks for the PIN.
  await page.reload();
  await expect(page.locator('#lock-secret')).toBeVisible();
}

test('forgotten PIN: sign in again, everything comes across, the old profile is gone, the unsaved draft is not carried', async ({ page }) => {
  await draftAndLock(page);
  const profilesBefore = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).sort());

  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in again' })).toBeVisible();
  await expect(page.getByText('One thing cannot move: drafts you started but did not save.')).toBeVisible();
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();

  await expect(page.getByText('You are signed in again. What was kept here has been moved across.')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('Drafts you had started but not saved could not be moved.')).toBeVisible();
  const profilesAfter = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).sort());
  // The old profile's database is deleted and a new one stands in its place.
  const profileDbs = (names: (string | undefined)[]): string[] => names.filter((n): n is string => n !== undefined && /^fathom-[0-9a-f]{16}$/.test(n));
  expect(profileDbs(profilesBefore)).toHaveLength(1);
  expect(profileDbs(profilesAfter)).toHaveLength(1);
  expect(profileDbs(profilesAfter)[0]).not.toBe(profileDbs(profilesBefore)[0]);
  await page.getByRole('button', { name: 'Back to Fathom' }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible();
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Before the lock/ })).toBeVisible();
  await expect(page.getByText('Never finished')).toHaveCount(0);

  // The new profile has no lock (the old PIN is the one thing that cannot move), so a reload opens it straight away, and there is one person to open, not two.
  await page.reload();
  await expect(page.getByRole('button', { name: /^Mum\. Choose whose space to show/ })).toBeVisible();
  await expect(page.locator('#lock-secret')).toHaveCount(0);
  await nav(page, '/settings');
  await page.locator('a[href="/settings/this-device"]').first().click();
  await expect(page.getByText(/^No lock is set/)).toBeVisible();
});

// spec 15 §4 (decided 2026-11-01): a forgotten PIN and one bad photo don't lock the person out. The rows are written straight into the old profile's database, one whole and one whose bytes don't match its name.
test('forgotten PIN with a damaged photo: the re-key finishes, carries what could be read, and says how many could not be carried over', async ({ page }) => {
  await draftAndLock(page);
  const profileDb = (names: (string | undefined)[]): string => names.find((n): n is string => n !== undefined && /^fathom-[0-9a-f]{16}$/.test(n))!;
  const blobKeys = async (): Promise<string[]> =>
    page.evaluate(async (pick) => {
      const name = (await indexedDB.databases()).map((d) => d.name).find((n) => n !== undefined && new RegExp(pick).test(n))!;
      const db = await new Promise<IDBDatabase>((done, fail) => {
        const q = indexedDB.open(name);
        q.onsuccess = () => done(q.result);
        q.onerror = () => fail(q.error);
      });
      const keys = await new Promise<string[]>((done, fail) => {
        const q = db.transaction('blobs').objectStore('blobs').getAllKeys();
        q.onsuccess = () => done(q.result as string[]);
        q.onerror = () => fail(q.error);
      });
      db.close();
      return keys;
    }, '^fathom-[0-9a-f]{16}$');
  const before = profileDb(await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name)));
  const [whole, rotted] = await page.evaluate(async (name) => {
    const hash = async (b: Uint8Array): Promise<string> => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const good = new TextEncoder().encode('a whole photo');
    const rows = [
      { sha256: await hash(good), bytes: good, servers: {} },
      { sha256: await hash(new TextEncoder().encode('what the photo was')), bytes: new TextEncoder().encode('a photo that has rotted'), servers: {} },
    ];
    const db = await new Promise<IDBDatabase>((done, fail) => {
      const q = indexedDB.open(name);
      q.onsuccess = () => done(q.result);
      q.onerror = () => fail(q.error);
    });
    const tx = db.transaction(['blobs', 'blob-meta'], 'readwrite');
    for (const r of rows) {
      tx.objectStore('blobs').put(r);
      tx.objectStore('blob-meta').put({ sha256: r.sha256, size: r.bytes.byteLength, servers: {} });
    }
    await new Promise<void>((done, fail) => {
      tx.oncomplete = () => done();
      tx.onerror = () => fail(tx.error);
    });
    db.close();
    return rows.map((r) => r.sha256);
  }, before);
  expect((await blobKeys()).sort()).toEqual([whole!, rotted!].sort());

  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(page.getByText('You are signed in again. Everything that could still be read is here.')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText(/couldn't be carried over\. Not carried over: 1\. An older export may still hold them\./)).toBeVisible();
  await expect(page.getByText('Everything is still here.')).toHaveCount(0);
  expect(profileDb(await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name)))).not.toBe(before);
  expect(await blobKeys()).toEqual([whole]);
  await page.getByRole('button', { name: 'Back to Fathom' }).click();
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Before the lock/ })).toBeVisible();
});

// spec 15 §4: a reader bug must not be able to wipe a family's photos as damage. While the re-key can still be given up, more than five asks first.
test('forgotten PIN with many damaged photos: it asks first, asks again after a reload, and carrying on finishes without them', async ({ page }) => {
  await draftAndLock(page);
  await plantRotted(page, 6);
  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(page.getByText(/Can't be read: 6\./)).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole('button', { name: 'Carry on without them' })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /Continue|Carry on|Sign in with Signet/ }).first().click();
  await expect(page.getByText(/Can't be read: 6\./)).toBeVisible({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Carry on without them' }).click();
  await expect(page.getByText(/Not carried over: 6\./)).toBeVisible({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Back to Fathom' }).click();
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Before the lock/ })).toBeVisible();
});

test('forgotten PIN with many damaged photos: giving up leaves the old profile as it was', async ({ page }) => {
  await draftAndLock(page);
  await plantRotted(page, 6);
  const dbs = async (): Promise<(string | undefined)[]> => page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name).filter((n) => n !== undefined && /^fathom-[0-9a-f]{16}$/.test(n)).sort());
  const before = await dbs();
  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(page.getByText(/Can't be read: 6\./)).toBeVisible({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Give this attempt up' }).click();
  await expect(page.getByText(/Your old profile is untouched/)).toBeVisible();
  expect(await dbs()).toEqual(before);
});

// spec 15 §4 (ruled 2026-11-01): at the last step the old key has gone, so the question offers no giving up. Six are left out at the import; one more, wrong only in the new profile, takes the count above what was agreed.
test('forgotten PIN, more damaged at the last step than agreed: it asks, says what each answer means, keeps the old database until it is answered, and carrying on finishes', async ({ page }) => {
  await draftAndLock(page);
  await plantRotted(page, 6);
  const dbs = async (): Promise<number> => page.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name !== undefined && /^fathom-[0-9a-f]{16}$/.test(d.name)).length);
  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(page.getByText(/Can't be read: 6\./)).toBeVisible({ timeout: 90_000 });
  await plantRotted(page, 1, { into: 'new', seed: 'only in the new profile' });
  await page.getByRole('button', { name: 'Carry on without them' }).click();

  const asked = async (): Promise<void> => {
    await expect(page.getByText(/Can't be read: 7\./)).toBeVisible({ timeout: 90_000 });
    await expect(page.getByText(/Your old copy hasn't been deleted\./)).toBeVisible();
    await expect(page.getByText(/those photos and recordings are lost for good/)).toBeVisible();
    await expect(page.getByText(/the old copies stay on this device/)).toBeVisible();
    await expect(page.getByText(/Giving up isn't offered here, because the old key has gone/)).toBeVisible();
    await expect(page.getByText(/kept your old profile/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Carry on without them' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Give this attempt up' })).toHaveCount(0);
    expect(await dbs()).toBe(2);
  };
  await asked();
  // Trying again keeps the old database, and asks the same.
  await page.getByRole('button', { name: 'Try again' }).click();
  await asked();
  // So does a reload: the question stays until it is answered.
  await page.reload();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await asked();

  await page.getByRole('button', { name: 'Carry on without them' }).click();
  await expect(page.getByText(/Not carried over: 7\./)).toBeVisible({ timeout: 90_000 });
  expect(await dbs()).toBe(1);
  await page.getByRole('button', { name: 'Back to Fathom' }).click();
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Before the lock/ })).toBeVisible();
});

// spec 15 §4, M5 final check: a guardian with a child profile sets a new lock during the re-key, so a run that stops and goes on asks for its PIN on the way. The answer to the question, and Finish
// anyway, must survive that. (A person with no child profile never meets this, which is how it went unseen.)
async function guardianWithChildLocked(page: import('@playwright/test').Page): Promise<{ old: string }> {
  await firstRun(page, { name: 'Mum', family: true });
  await writeEntry(page, { title: 'Before the lock', text: 'Saved before the PIN was forgotten.' });
  await addChildWithProfile(page, { name: 'Sam', birth: '2018-03' });
  const old = await fullestDatabase(page, await profileDatabases(page));
  // Two profiles now, so a reload shows the picker: the guardian's is locked, the child's has no lock.
  await page.reload();
  await page.getByRole('button', { name: /^Mum/ }).click();
  await expect(page.locator('#lock-secret')).toBeVisible();
  return { old };
}
/** The re-key asks for a lock for the new profile (a guardian with a child), and for a child's PIN, which the person doesn't know. */
async function answerLockAsks(page: import('@playwright/test').Page): Promise<void> {
  await expect(async () => {
    if (await page.getByRole('button', { name: 'I do not know it' }).isVisible()) await page.getByRole('button', { name: 'I do not know it' }).click();
    await expect(page.locator('#rekey-new')).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 90_000, intervals: [250, 500, 1000] });
  await page.locator('#rekey-new').fill(PIN);
  await page.locator('#rekey-again').fill(PIN);
  await page.getByRole('button', { name: 'Set the lock' }).click();
}
async function enterNewPin(page: import('@playwright/test').Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Enter your new lock' })).toBeVisible({ timeout: 90_000 });
  await page.locator('#new-pin').fill(PIN);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
}

test('forgotten PIN, a guardian with a child, more damaged at the last step than agreed: carrying on asks for the new lock once and finishes', async ({ page }) => {
  const { old } = await guardianWithChildLocked(page);
  await plantBlobsIn(page, old, { count: 6, seed: 'what photo' });
  const before = await profileDatabases(page);
  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(page.getByText(/Can't be read: 6\./)).toBeVisible({ timeout: 90_000 });
  const fresh = (await profileDatabases(page)).find((n) => !before.includes(n))!;
  await plantBlobsIn(page, fresh, { count: 1, seed: 'only in the new profile' });
  await page.getByRole('button', { name: 'Carry on without them' }).click();
  await answerLockAsks(page);
  await expect(page.getByText(/Can't be read: 7\./)).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole('button', { name: 'Give this attempt up' })).toHaveCount(0);
  // The answer, then the new lock's PIN on the way: the run must go on, not ask the same question again.
  await page.getByRole('button', { name: 'Carry on without them' }).click();
  await enterNewPin(page);
  await expect(page.getByText(/Not carried over: 7\./)).toBeVisible({ timeout: 90_000 });
  expect((await profileDatabases(page)).filter((n) => n === old)).toHaveLength(0);
});

test('forgotten PIN, a guardian with a child, the old profile changed at the last step: Finish anyway asks for the new lock once and finishes', async ({ page }) => {
  const { old } = await guardianWithChildLocked(page);
  await plantBlobsIn(page, old, { count: 6, seed: 'what photo' });
  const before = await profileDatabases(page);
  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();
  await expect(page.getByText(/Can't be read: 6\./)).toBeVisible({ timeout: 90_000 });
  const fresh = (await profileDatabases(page)).find((n) => !before.includes(n))!;
  await plantBlobsIn(page, fresh, { count: 1, seed: 'only in the new profile' });
  await page.getByRole('button', { name: 'Carry on without them' }).click();
  await answerLockAsks(page);
  await expect(page.getByText(/Can't be read: 7\./)).toBeVisible({ timeout: 90_000 });
  // A stray change in the old profile now, after it was copied.
  await plantBlobsIn(page, old, { count: 1, seed: 'a stray change', whole: true });
  await page.getByRole('button', { name: 'Carry on without them' }).click();
  await enterNewPin(page);
  await expect(page.getByRole('button', { name: 'Finish anyway' })).toBeVisible({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Finish anyway' }).click();
  await page.getByRole('button', { name: 'Finish anyway' }).click();
  await enterNewPin(page);
  // The damage is above what was agreed on this path too, so it asks once more; the answer stands across the PIN as well.
  await expect(async () => {
    if (await page.getByRole('button', { name: 'Carry on without them' }).isVisible()) {
      await page.getByRole('button', { name: 'Carry on without them' }).click();
      await enterNewPin(page);
    }
    await expect(page.getByText(/Not carried over: 7\./)).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 120_000, intervals: [500, 1000] });
  expect((await profileDatabases(page)).filter((n) => n === old)).toHaveLength(0);
});

test('a reload in the middle of the re-key: the picker offers "Continue", and it finishes from there', async ({ page }) => {
  await draftAndLock(page);
  await page.getByRole('link', { name: /Forgotten your PIN/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in again' })).toBeVisible();
  // The fake Signet answers the pairing after 20 seconds, so the re-key is certainly under way (its new profile made, waiting for the person) when the page goes away. The signer
  // handle is made when the sign-in first needs it, so the delay is put on it as it is made.
  await page.evaluate(() => {
    let handle: unknown;
    Object.defineProperty(globalThis, '__fathomTestSigner', {
      configurable: true,
      get: () => handle,
      set: (h: { approveAfterMs: number }) => {
        h.approveAfterMs = 20_000;
        handle = h;
      },
    });
  });
  await page.getByRole('button', { name: 'Sign in with Signet' }).click();
  // The pairing link is shown once the new profile exists and the re-key is saved, which is what a reload has to find; the status line alone comes a moment earlier.
  await expect(page.locator('svg.qr')).toBeVisible();
  // The same-phone link is Android's only (14 §10); the web build shows the code alone.
  await expect(page.getByRole('link', { name: 'Open with Signet', exact: true })).toHaveCount(0);
  await page.reload();
  // The page comes back to the same route and says a sign-in is under way; the person then leaves for the start page, where the picker lists the re-key, not the locked profile.
  await expect(page.getByText('A sign-in is already under way for this profile. Carry on to finish it.')).toBeVisible();
  await page.goto('/');

  // The old profile is not offered as someone to open; the re-key is, as a set-up that carries on.
  await expect(page.getByRole('heading', { level: 1, name: 'Who is using Fathom?' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Locked/ })).toHaveCount(0);
  await expect(page.getByText('Signing in again after a forgotten lock. Carry on to finish.')).toBeVisible();
  await page.getByRole('button', { name: 'Continue set-up for Mum' }).click();
  await expect(page).toHaveURL(/\/setup\/forgotten\?profile=/);
  await expect(page.getByText('A sign-in is already under way for this profile. Carry on to finish it.')).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page.getByText('You are signed in again. What was kept here has been moved across.')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('Drafts you had started but not saved could not be moved.')).toBeVisible();
  await page.getByRole('button', { name: 'Back to Fathom' }).click();
  await nav(page, '/log');
  await expect(page.getByRole('link', { name: /Before the lock/ })).toBeVisible();
});
