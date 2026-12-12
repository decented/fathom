import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Page, expect, test } from '@playwright/test';
import { nav, writeEntry } from '../e2e/helpers';
import { PERSON } from '../e2e/fixtures/sync-family';
import { cameraShowing, deviceKeys } from '../e2e/fixtures/two-device';
import { pairingUriFromQr } from '../e2e/fixtures/pairing-uri';
import { Desktop } from './shell';
import {
  Rig, SLOW, TODAY, shellRestores, shellSignInUri, WRITE_ENTRY, SHOWS_ENTRY, browserDeclinesOffer, browserListsNewDevice, browserReceives, browserSends, browserShowsCode, entriesBothWays, keyring, serviceName,
  shellPickerOffersSetup, shellPressesOnPicker, shellConfirmsRemove, idbCounts, vaultLog, shellDeclinesOffer, shellListsNewDevice, shellReceives, shellScans, shellSends, shellShowsCode, shellFactIds, browserFactIds, stampOf, vaultImage, vaultProfiles, profileRows, wrappingKeys, WORDS,
} from './device-setup-fixtures';

// The desktop app's device set-up, run for real in the shell (docs/m5-desktop-device-setup.md): the probe build on WebKitGTK, the Web Locks, a private Secret Service (scripts/desktop-device-setup.sh), a stand-in camera that
// shows the other device's code, fixture relays and a fixture signer relay on this machine. Test identities only, no real camera, no phone, no public relay. Each case makes its assertions on what the person sees and on the data underneath.
test.setTimeout(900_000);

const PORTS = { one: 4262, two: 4263 };
const evidenceOf = (rig: Rig, evidence: Record<string, unknown>): void => writeFileSync(rig.out('evidence.json'), JSON.stringify({ ...evidence, problems: rig.problems }, null, 2));

// The probe handler writes the refusal file before replying. A synchronous page request closes the post-to-file race without replacing Tauri's read-only invoke or answering a vault call.
const REFUSAL_HANDSHAKE = `window.__armVaultRefusal = () => {
  const request = new XMLHttpRequest(); request.open('POST', '/__probe?name=refuse', false);
  request.send(JSON.stringify({ at: Date.now() }));
  if (request.status !== 200) throw Error('the native refusal hook could not be armed: ' + request.status);
};`;

test('1. the desktop is the new device, a browser the existing one (keychain profile)', async ({ browser }) => {
  const rig = await Rig.make('case1', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const code = await browserShowsCode(a.page);
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
    await shell.start();
    const words = await shellScans(rig, shell, code);
    await a.page.screenshot({ path: rig.out('a-words.png') });
    await browserSends(a.page, words);
    await shellReceives(shell);
    await browserListsNewDevice(a.page);
    await shellDeclinesOffer(shell);
    evidence['words'] = words;

    // The data underneath: one profile, in the keychain; its image carries the device set-up stamp; the desktop has the same record and facts both ways.
    const profiles = vaultProfiles(shell);
    expect(profiles).toHaveLength(1);
    const profile = profiles[0]!;
    expect(keyring.items(service)).toHaveLength(1);
    expect(await stampOf(shell, profile, true)).toBe('v1');
    const rows = await profileRows(shell);
    evidence['rows'] = rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.pending).toBe(false);
    await shell.run(SHOWS_ENTRY('Seed entry 1'));
    await entriesBothWays(rig, a.page, shell, 'one');

    // The stamp holds after a restart of the shell, and the profile opens from the keychain with its entries.
    await shell.stop();
    await shell.start(true);
    expect(await stampOf(shell, profile, true)).toBe('v1');
    await shell.run(`${TODAY} return true;`);
    await shell.run(SHOWS_ENTRY('Desktop entry one'));
    expect(keyring.items(service)).toHaveLength(1);
    evidence['imageSlots'] = Object.keys((await vaultImage(shell, profile)).slots).sort();
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

for (const list of [true, false]) test(`2${list ? '' : 'b'}. the desktop is the existing device, a browser the new one (${list ? 'lists' : 'declines'} the device, keychain profile)`, async ({ browser }) => {
  const rig = await Rig.make(list ? 'case2' : 'case2b', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
    await shell.start();
    const seed = await rig.seedFile('seed');
    await shellRestores(shell, seed);
    await rig.seedOnEveryRelay();
    // How many device rows the desktop shows for the person this device is. They come from binding facts, not the record: this says only that the new browser's binding has reached the desktop.
    const listedDevices = (): Promise<number> => shell.run<number>(`await desk.nav('/settings'); (await desk.until(() => document.querySelector('a[href="/settings/devices"]'), 'devices link', 20000)).click();
      await desk.until(() => [...document.querySelectorAll('ul.rows li')].some((li) => /This device/.test(li.textContent)), 'the device rows', 30000); await desk.sleep(1500);
      return [...document.querySelectorAll('ul.rows li')].find((li) => /This device/.test(li.textContent)).parentElement.querySelectorAll(':scope > li').length;`);
    const listedBefore = await listedDevices();
    const code = await shellShowsCode(rig, shell);
    const { page: c, context, signer } = await rig.browserDevice('c', true);
    await cameraShowing(context, code);
    await c.goto('/setup/device');
    await c.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
    signer!.authorize(await pairingUriFromQr(c, 90_000));
    const cWords = c.locator(WORDS);
    await expect(cWords).toBeVisible({ timeout: 120_000 });
    const words = (await cWords.textContent())!.trim();
    const cDevice = (await deviceKeys(c))[0]!;
    await shellSends(shell, words);
    await browserReceives(c);
    // Require the actual sealed family record containing this device. A held batch or a ceremony's binding can arrive on Back too, even from this author in the family tier.
    const records = () => rig.listedRecordFacts(PERSON.pubkey, cDevice);
    expect(records(), 'no record lists the new device before the offer').toEqual([]);
    if (list) {
      await shellListsNewDevice(shell);
      await expect.poll(records, { message: 'the verified family record listing the new device reaches a relay', timeout: 90_000, intervals: [500] }).not.toEqual([]);
    } else {
      await shell.run(`await desk.click('button', /^\\s*Back\\s*$/);
        const offer = await desk.until(() => { const d = document.querySelector('dialog[open], [role="dialog"]'); return d && /List the device/.test(d.textContent) ? d : null; }, 'the offer to list the device', 120000);
        const cancel = [...offer.querySelectorAll('button')].find((b) => /^\\s*Cancel\\s*$/.test(b.textContent));
        if (!cancel) throw Error('the list offer has no Cancel'); cancel.click();
        await desk.until(() => !document.querySelector('dialog[open], [role="dialog"]'), 'the declined offer to close', 60000); return true;`, 240_000);
      // Keep sync running long enough for deferred batch/session/binding facts to reach the relays; none may count as a listing.
      await new Promise((done) => setTimeout(done, 5000));
      expect(records(), 'declining the offer sends no family record listing the device').toEqual([]);
    }
    evidence['listingRecords'] = records();
    await browserDeclinesOffer(c);
    evidence['words'] = words; evidence['cDevice'] = cDevice;

    // The new browser has the family's seeded entry; entries both ways; the desktop's image is still sound across a restart.
    await nav(c, '/log');
    await expect(c.getByRole('link', { name: /Seed entry 1/ })).toBeVisible(SLOW);
    await entriesBothWays(rig, c, shell, 'two');
    const profiles = vaultProfiles(shell);
    expect(profiles).toHaveLength(1);
    expect(keyring.items(service)).toHaveLength(1);
    const before = await vaultImage(shell, profiles[0]!);
    await shell.stop();
    await shell.start(true);
    await shell.run(`${TODAY} return true;`);
    // The offer stands only while `record.devices` lacks it (`nextToList`, app/list-device.ts), and a declined one is forgotten across this restart (it is kept in memory), so it would come back.
    // The declined case also proves the offer returns across a restart when no record listed the device.
    const offerCameBack = await shell.run<boolean>(`return await desk.until(() => [...document.querySelectorAll('dialog[open], [role="dialog"]')].some((d) => /List the device/.test(d.textContent)), 'the offer', 45000).then(() => true, () => false);`, 60_000);
    evidence['offerAfterRestart'] = offerCameBack;
    expect(offerCameBack, 'after restart the offer returns exactly when the device was not listed').toBe(!list);
    if (!list) await shellDeclinesOffer(shell);
    await shell.run(SHOWS_ENTRY('Browser entry two'));
    const after = await vaultImage(shell, profiles[0]!);
    evidence['imageSlots'] = Object.keys(after.slots).sort();
    expect(Object.keys(after.slots).sort()).toEqual(Object.keys(before.slots).sort());
    // Precondition: the new browser's binding is here, so if the record did not list the device, the offer to list it would stand.
    const listedAfter = await listedDevices();
    evidence['listedDevices'] = { before: listedBefore, after: listedAfter };
    expect(listedAfter, 'the new device\'s binding has reached the desktop').toBe(listedBefore + 1);
    evidence['desktopDevicesText'] = await shell.run<string>(`return desk.text();`);
  } finally { evidence['signerMethods'] = rig.signer.methods; evidenceOf(rig, evidence); await rig.close(); }
});

test('3. desktop to desktop: two shells, two data folders, two probe ports', async ({ browser }) => {
  const rig = await Rig.make('case3', browser);
  const evidence: Record<string, unknown> = {};
  try {
    const [serviceA, serviceB] = [serviceName(), serviceName()];
    const one = rig.shell('one', PORTS.one, { FATHOM_VAULT_SERVICE: serviceA });
    const two = rig.shell('two', PORTS.two, { FATHOM_VAULT_SERVICE: serviceB });
    await one.start(); await two.start();
    expect(one.data).not.toBe(two.data);
    const seed = await rig.seedFile('seed');
    await shellRestores(one, seed);
    const code = await shellShowsCode(rig, one);
    const words = await shellScans(rig, two, code);
    await shellSends(one, words);
    await shellReceives(two);
    await shellListsNewDevice(one);
    await shellDeclinesOffer(two);
    evidence['words'] = words;
    // Each has its own profile and keychain item; the second has the family's seeded entry; entries both ways.
    const [profileOne, profileTwo] = [vaultProfiles(one), vaultProfiles(two)];
    expect(profileOne).toHaveLength(1); expect(profileTwo).toHaveLength(1);
    expect(profileOne[0]).not.toBe(profileTwo[0]);
    expect(keyring.items(serviceA)).toHaveLength(1); expect(keyring.items(serviceB)).toHaveLength(1);
    expect(await stampOf(two, profileTwo[0]!, true)).toBe('v1');
    expect(await stampOf(one, profileOne[0]!, true)).toBeNull();
    await two.run(SHOWS_ENTRY('Seed entry 1'));
    await one.run(WRITE_ENTRY('Entry from one', 'Written on the first shell.'));
    await two.run(SHOWS_ENTRY('Entry from one'), 200_000);
    await two.run(WRITE_ENTRY('Entry from two', 'Written on the second shell.'));
    await one.run(SHOWS_ENTRY('Entry from two'), 200_000);
    expect((await profileRows(one))[0]!.device).not.toBe((await profileRows(two))[0]!.device);
    await two.stop(); await two.start(true);
    expect(await stampOf(two, profileTwo[0]!, true)).toBe('v1');
    await two.run(`${TODAY} return true;`);
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('4. no keychain: the new device, end to end', async ({ browser }) => {
  const rig = await Rig.make('case4', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const code = await browserShowsCode(a.page);
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service, FATHOM_VAULT_KEYCHAIN: 'off' });
    await shell.start();
    const words = await shellScans(rig, shell, code);
    await browserSends(a.page, words);
    await shellReceives(shell);
    await browserListsNewDevice(a.page);
    await shellDeclinesOffer(shell);
    // No vault file and no keychain item: the keys are in the page's own storage, with the stamp.
    expect(vaultProfiles(shell)).toHaveLength(0);
    expect(keyring.items(service)).toHaveLength(0);
    const rows = await profileRows(shell);
    expect(rows).toHaveLength(1);
    const profile = rows[0]!.id;
    expect(await stampOf(shell, profile, false)).toBe('v1');
    evidence['wrappingKeys'] = await wrappingKeys(shell, profile);
    await shell.run(SHOWS_ENTRY('Seed entry 1'));
    await entriesBothWays(rig, a.page, shell, 'four');
    await shell.stop(); await shell.start(true);
    expect(await stampOf(shell, profile, false)).toBe('v1');
    await shell.run(`${TODAY} return true;`);
    await shell.run(SHOWS_ENTRY('Desktop entry four'));
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('8. a refused camera is told, and Try again asks again', async ({ browser }) => {
  const rig = await Rig.make('case8', browser);
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const code = await browserShowsCode(a.page);
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: serviceName() });
    await shell.start();
    await shell.run(`window.__cam.code = ${JSON.stringify(code.toString('base64'))}; window.__cam.refuse = 1;
      await desk.click('a', /Set up Fathom/); await desk.click('a', /^\\s*Set up this device\\s*$/); await desk.click('button', /Scan the other device’s code/);
      await desk.until(() => /wasn't allowed to use the camera/.test(desk.text()), 'the refusal sentence', 60000); return true;`);
    const refused = await shell.run<{ text: string; calls: number; buttons: string[]; rows: number }>(`return { text: desk.text(), calls: window.__cam.calls, buttons: [...document.querySelectorAll('button')].map((b) => b.textContent.trim()), rows: 0 };`);
    evidence['refused'] = refused;
    expect(refused.text).toContain("Fathom wasn't allowed to use the camera. Adding this computer needs it, to read the code on your other device.");
    expect(refused.calls).toBe(1);
    expect(refused.buttons).toContain('Try again');
    expect(vaultProfiles(shell)).toHaveLength(0); // a refusal made no profile
    // Try again: the camera now answers; the scan reads the code and the sign-in goes on to the check words.
    await shell.run(`window.__video0 = document.querySelector('video'); await desk.click('button', /^\\s*Try again\\s*$/); return true;`);
    const after = await shell.run<{ text: string; calls: number; qr: boolean; sameVideo: boolean; firstVideoConnected: boolean }>(
      `await desk.until(() => document.querySelector('svg.qr') || /Setup has paused/.test(desk.text()), 'the sign-in code or a pause', 60000);
       return { text: desk.text().slice(0, 400).replace(/\\s+/g, ' '), calls: window.__cam.calls, qr: !!document.querySelector('svg.qr'), sameVideo: document.querySelector('video') === window.__video0, firstVideoConnected: window.__video0.isConnected };`);
    evidence['afterTryAgain'] = after;
    evidence['errors'] = await shell.run(`return (window.__errors || []).slice(-25);`);
    expect(after.qr, `after Try again the screen says: ${after.text} (the first video element is ${after.firstVideoConnected ? 'still' : 'no longer'} in the page; camera asked ${after.calls} times)`).toBe(true);
    const uri = await shellSignInUri(shell);
    await rig.signer.authorize(uri);
    const words = await shell.run<string>(`const w = await desk.until(() => document.querySelector('${WORDS}'), 'the check words', 150000); return w.textContent.trim();`, 180_000);
    expect(await shell.run<number>(`return window.__cam.calls;`)).toBe(2);
    expect(await shell.run<boolean>(`return !/wasn't allowed to use the camera/.test(desk.text());`)).toBe(true);
    await browserSends(a.page, words);
    await shellReceives(shell);
    evidence['words'] = words;
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('8b. after a refused camera, Back and the steps again go through (the way on that 8 shows Try again does not give)', async ({ browser }) => {
  const rig = await Rig.make('case8b', browser);
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const code = await browserShowsCode(a.page);
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: serviceName() });
    await shell.start();
    await shell.run(`window.__cam.code = ${JSON.stringify(code.toString('base64'))}; window.__cam.refuse = 1;
      await desk.click('a', /Set up Fathom/); await desk.click('a', /^\\s*Set up this device\\s*$/); await desk.click('button', /Scan the other device’s code/);
      await desk.until(() => /wasn't allowed to use the camera/.test(desk.text()), 'the refusal sentence', 60000); return true;`);
    await shell.run(`await desk.click('a', /^\\s*Back\\s*$/).catch(async () => { await desk.click('button', /^\\s*Back\\s*$/); });
      await desk.click('a', /^\\s*Set up this device\\s*$/); await desk.click('button', /Scan the other device’s code/); return true;`);
    await rig.signer.authorize(await shellSignInUri(shell));
    const words = await shell.run<string>(`const w = await desk.until(() => document.querySelector('${WORDS}'), 'the check words', 150000); return w.textContent.trim();`, 180_000);
    evidence['words'] = words;
    await browserSends(a.page, words);
    await shellReceives(shell);
    expect(await shell.run<number>(`return window.__cam.calls;`)).toBe(2);
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('10. the child routes show their note in the real shell, with no camera asked and no pending set-up', async ({ browser }) => {
  const rig = await Rig.make('case10', browser);
  const evidence: Record<string, unknown> = {};
  try {
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: serviceName() });
    await shell.start();
    const NOTE = "Adding a child's device is not available in the desktop app yet.";
    // Before a profile: the new child device's route.
    await shell.goto('/setup/child-device');
    await shell.run(`await desk.until(() => location.pathname === '/setup/child-device' && document.body.innerText.includes(${JSON.stringify(NOTE)}), 'the note', 60000); return true;`);
    expect(await shell.run<boolean>(`return !document.querySelector('video') && !/Loading/.test(desk.text());`)).toBe(true);
    // With a profile: the guardian's route, from the shell's own Settings.
    const seed = await rig.seedFile('seed');
    await shell.goto('/');
    await shell.run(`await desk.until(() => /Set up Fathom/.test(desk.text()), 'the welcome', 60000); return true;`);
    await shellRestores(shell, seed);
    await shell.goto('/settings/child-device-setup');
    await shell.run(`await desk.until(() => location.pathname === '/settings/child-device-setup' && document.body.innerText.includes(${JSON.stringify(NOTE)}), 'the note', 90000); return true;`, 120_000);
    evidence['text'] = await shell.run<string>(`return desk.text();`);
    // Nothing started: no camera asked for, no pending set-up.
    expect(await shell.run<number>(`return window.__cam?.calls ?? 0;`)).toBe(0);
    expect((await profileRows(shell)).filter((r) => r.pending)).toHaveLength(0);
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

/** The new device up to its check words, on a keychain profile, with its pending row made; returns what the data underneath holds then. */
async function pendingAfterWords(rig: Rig, shell: Desktop, a: Page, service: string, keychain = true): Promise<{ words: string; profile: string }> {
  const code = await browserShowsCode(a);
  await shell.start();
  const words = await shellScans(rig, shell, code);
  // The hello is on the relays before anything is done to the shell (a kill earlier would leave the existing device nothing to confirm).
  const aDevice = (await deviceKeys(a))[0]!;
  await expect.poll(() => rig.relays.every((relay) => relay.events().some((e) => e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === aDevice))), { timeout: 60_000 }).toBe(true);
  const rows = await profileRows(shell);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.pending).toBe(true);
  const profile = rows[0]!.id;
  if (keychain) { expect(vaultProfiles(shell)).toEqual([profile]); expect(keyring.items(service)).toHaveLength(1); }
  return { words, profile };
}
const gone = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('5a. killed part-way, the new device carries on from its pending row', async ({ browser }) => {
  const rig = await Rig.make('case5a', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
    const { words, profile } = await pendingAfterWords(rig, shell, a.page, service);
    evidence['stampAtKill'] = await stampOf(shell, profile, true);
    // The shell is killed by its own process id after the registry reservation, before anything finished; the existing device then sends to a device that is not running.
    const pid = shell.pid;
    await shell.kill();
    expect(gone(pid)).toBe(true);
    await browserSends(a.page, words);
    await shell.start(true);
    evidence['picker'] = await shellPickerOffersSetup(shell);
    expect(evidence['picker']).toContain('Waiting for confirmation and data from the other device.');
    expect(await profileRows(shell)).toHaveLength(1);
    await shellPressesOnPicker(shell, /^\s*Continue\s*$/);
    await shellReceives(shell);
    await browserListsNewDevice(a.page);
    await shellDeclinesOffer(shell);
    // It finished as the same profile: the row is no longer pending, the one keychain item and the stamp are as an uninterrupted set-up leaves them, and the family's data is there both ways.
    const rows = await profileRows(shell);
    expect(rows).toHaveLength(1); expect(rows[0]!.id).toBe(profile); expect(rows[0]!.pending).toBe(false);
    expect(keyring.items(service)).toHaveLength(1);
    expect(await stampOf(shell, profile, true)).toBe('v1');
    await shell.run(SHOWS_ENTRY('Seed entry 1'));
    await entriesBothWays(rig, a.page, shell, 'five');
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('5b. killed part-way, Remove finishes it', async ({ browser }) => {
  const rig = await Rig.make('case5b', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
    const { profile } = await pendingAfterWords(rig, shell, a.page, service);
    const pid = shell.pid;
    await shell.kill();
    expect(gone(pid)).toBe(true);
    await shell.start(true);
    evidence['picker'] = await shellPickerOffersSetup(shell);
    await shellPressesOnPicker(shell, /Remove set-up/);
    await shellConfirmsRemove(shell);
    await shell.run(`await desk.until(() => /The saved setup has been removed from this device\\./.test(desk.text()), 'the removal to finish', 120000); return true;`, 150_000);
    evidence['afterRemove'] = await shell.run<string>(`return desk.text();`);
    evidence['vaultLog'] = vaultLog(shell);
    // The row is gone, and so is the wrapping: what is left is the stamp the id stays consumed by.
    expect(await profileRows(shell)).toHaveLength(0);
    evidence['vaultFiles'] = vaultProfiles(shell);
    evidence['keychainItems'] = keyring.items(service).length;
    evidence['stamp'] = vaultProfiles(shell).length > 0 ? await stampOf(shell, profile, true).catch((e: Error) => `(${e.message})`) : '(no vault file)';
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

/** Everything the page's localStorage keeps for a profile, as name -> value for the two slots this case is about (the stamp and the method), and just the names for the rest. */
async function storageOf(shell: Desktop, profile: string): Promise<{ stamp: string | null; method: string | null; names: string[]; ownRows: number }> {
  return shell.run(`const prefix = ${JSON.stringify(`fathom-${profile}.`)};
    return { stamp: localStorage.getItem(prefix + 'deviceSetupIncarnation'), method: localStorage.getItem(prefix + 'method'), names: Object.keys(localStorage).filter((k) => k.startsWith(prefix)).sort(), ownRows: localStorage.length };`);
}

test('7a. a kill on a no-keychain profile while the set-up is pending: what is left, and what the person can do', async ({ browser }) => {
  const rig = await Rig.make('case7a', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service, FATHOM_VAULT_KEYCHAIN: 'off' });
    const { words, profile } = await pendingAfterWords(rig, shell, a.page, service, false);
    const before = await storageOf(shell, profile);
    evidence['beforeKill'] = before;
    await shell.kill();
    await shell.start(true);
    const after = { text: (await shellPickerOffersSetup(shell)).slice(0, 600).replace(/\s+/g, ' ') };
    evidence['afterRestartScreen'] = after.text;
    const kept = await storageOf(shell, profile);
    evidence['afterKill'] = kept;
    evidence['rowsAfter'] = await profileRows(shell).catch((e: Error) => `(${e.message})`);
    // What the kill left: the stamp and the method are there as they were, and the picker offers the pending set-up. A failure to find its text is a failure of this case.
    expect(before.stamp).toBe('v1'); expect(before.method).not.toBeNull();
    expect(kept.stamp, 'the stamp after the kill').toBe(before.stamp); expect(kept.method, 'the method after the kill').toBe(before.method);
    expect(after.text).toContain('Finish setting up this device');
    // What the person can do: finish it, and it finishes.
    await browserSends(a.page, words);
    await shellPressesOnPicker(shell, /^\s*Continue\s*$/);
    await shellReceives(shell);
    evidence['finished'] = true;
    evidence['stampAfterFinish'] = await stampOf(shell, profile, false);
    expect(evidence['stampAfterFinish']).toBe('v1');
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('7b. a kill on a no-keychain profile just after the set-up finished: what is left, and what the person can do', async ({ browser }) => {
  const rig = await Rig.make('case7b', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const code = await browserShowsCode(a.page);
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service, FATHOM_VAULT_KEYCHAIN: 'off' });
    await shell.start();
    const words = await shellScans(rig, shell, code);
    await browserSends(a.page, words);
    await shellReceives(shell);
    const profile = (await profileRows(shell))[0]!.id;
    const before = await storageOf(shell, profile);
    evidence['beforeKill'] = before;
    expect(before.stamp).toBe('v1');
    await shell.kill();
    await shell.start(true);
    const screen = await shell.run<string>(`await desk.sleep(4000); return desk.text().slice(0, 600).replace(/\\s+/g, ' ');`);
    evidence['afterRestartScreen'] = screen;
    evidence['afterKill'] = await storageOf(shell, profile).catch((e: Error) => `(${e.message})`);
    evidence['rowsAfter'] = await profileRows(shell).catch((e: Error) => `(${e.message})`);
    await shell.run(`${TODAY} return true;`, 120_000);
    evidence['storesAfterRestart'] = await idbCounts(shell);
    // What the kill could lose is what the new device had stored: every fact that is on the relays is held by it again (whatever it had not fetched yet is fetched by catch-up). The facts on the
    // relays are all the existing device had sent; what it had not sent goes when it leaves its set-up screens (02 §3), which is the next step and is case 11's subject.
    const missing = async (): Promise<number> => { const held = new Set(await shellFactIds(shell)); return [...new Set(rig.relays.flatMap((relay) => relay.events().filter((event) => event.kind === 4460).map((event) => event.id)))].filter((id) => !held.has(id)).length; };
    await expect.poll(async () => { try { return await missing(); } catch { return -1; } }, { message: 'facts on the relays that the new device does not hold after the kill', timeout: 180_000, intervals: [1000] }).toBe(0);
    evidence['factsHeldAfterKill'] = (await shellFactIds(shell)).length;
    await a.page.getByRole('button', { name: 'Back', exact: true }).click();
    try { await shell.run(SHOWS_ENTRY('Seed entry 1'), 200_000); }
    catch (error) {
      // The entry the family seeded did not come back after the kill: what the page holds and says is kept.
      evidence['entryMissing'] = { error: String(error).slice(0, 300), screen: await shell.run<string>(`return desk.text().replace(/\\s+/g, ' ').slice(0, 600);`).catch((e: Error) => `(${e.message})`), stores: await idbCounts(shell).catch((e: Error) => `(${e.message})`), vault: vaultLog(shell).length };
      throw error;
    }
    expect((await storageOf(shell, profile)).stamp).toBe('v1');
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

/** An entry the existing device had not sent when its set-up screen opened (written with the relays down, so it was still queued). While the existing device stays on its set-up screens its ordinary sync is stopped
 * (setup-lifecycle.ts), so the entry is not on a relay and the new device cannot have it; once the existing device presses Back it sends it, and the new device gets it by catch-up (02 §3, docs/m5-desktop-device-setup.md).
 * The first half is a bounded wait for something not to happen (45 s): it shows the entry did not arrive in that time, not that it never would. The product is not changed by this case, so it passed when written. */
test('11. an entry the existing device had not sent reaches the new device once the existing device presses Back, not before', async ({ browser }) => {
  const rig = await Rig.make('case11', browser);
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    // Everything it holds is on both relays (browserFamily waits for that); then the relays go away and the person writes an entry.
    for (const relay of rig.relays) await relay.goOffline('closed');
    await writeEntry(a.page, { title: 'Unsent entry', text: 'Written offline, before Add a device.' });
    const code = await browserShowsCode(a.page);
    for (const relay of rig.relays) await relay.goOnline();
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: serviceName(), FATHOM_VAULT_KEYCHAIN: 'off' });
    await shell.start();
    await browserSends(a.page, await shellScans(rig, shell, code));
    // The new device says once, where the setup data is saved and before Continue, that some things may still be on their way (it cannot see when the other device has finished); Today says nothing of it.
    const savedScreen = await shellReceives(shell);
    expect(savedScreen).toContain("Some things may still be on their way from your other device. If it's still showing set-up, press Back or Reload on it.");
    expect(savedScreen.indexOf('is saved on this device')).toBeLessThan(savedScreen.indexOf('Some things may still be on their way'));
    expect(await shell.run<boolean>(`return !document.querySelector('#today-entries-on-the-way') && !/on their way/.test(desk.text());`)).toBe(true);
    // The family's history that was on the relays comes by ordinary catch-up.
    await shell.run(SHOWS_ENTRY('Seed entry 1'), 90_000);
    // The existing device is still on "Sending finished", holding the entry: it does not reach the new device in that time.
    expect(await shell.run<boolean>(`const end = Date.now() + 45000; while (Date.now() < end) { if (desk.text().includes('Unsent entry')) return true; await desk.sleep(500); } return false;`, 90_000),
      'the entry the existing device had not sent, on the new device while the existing device is still on its set-up screen').toBe(false);
    const unsent = async (): Promise<number> => { const onRelays = new Set(rig.relays.flatMap((relay) => relay.events().map((event) => event.id))); return (await browserFactIds(a.page)).filter((id) => !onRelays.has(id)).length; };
    expect(await unsent(), 'facts the existing device holds that are on no relay while it stays on its set-up screen').toBeGreaterThan(0);
    evidence['absentWhileOnTheScreen'] = true;
    // Back: the existing device's sync resumes and sends it.
    await a.page.getByRole('button', { name: 'Back', exact: true }).click();
    await shell.run(SHOWS_ENTRY('Unsent entry'), 200_000);
    await expect.poll(unsent, { message: 'facts the existing device holds that are on no relay after Back', timeout: 60_000 }).toBe(0);
    evidence['arrivedAfterBack'] = true;
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('7c. how soon a localStorage write survives a kill of the shell (WebKitGTK), the question under 7a and 7b', async ({ browser }) => {
  const rig = await Rig.make('case7c', browser);
  const evidence: Record<string, unknown> = {};
  try {
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: serviceName(), FATHOM_VAULT_KEYCHAIN: 'off' });
    await shell.start();
    const trials: { delayMs: number; survived: boolean }[] = [];
    for (const delayMs of [0, 50, 500, 2000]) {
      const key = `kill-probe-${delayMs}`;
      await shell.run(`localStorage.setItem(${JSON.stringify(key)}, 'written'); return true;`);
      await new Promise((done) => setTimeout(done, delayMs));
      await shell.kill();
      await shell.start(true);
      trials.push({ delayMs, survived: (await shell.run<string | null>(`return localStorage.getItem(${JSON.stringify(key)});`)) === 'written' });
    }
    evidence['trials'] = trials;
    expect(trials, 'a localStorage write survives a kill of the shell, however soon after it').toEqual([0, 50, 500, 2000].map((delayMs) => ({ delayMs, survived: true })));
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

// The new-device screen's way on is Back and the steps again; the paused screen's, with the keychain away, is the Continue beside it (02 §3).
const KEYCHAIN_SAID = "Fathom couldn't reach this computer's keychain. Unlock it, press Back, then start this step again.";
const KEYCHAIN_SAID_RELOAD = "Fathom couldn't reach this computer's keychain. Unlock it, press Reload, then start this step again.";
const KEYCHAIN_SAID_CONTINUE = "Fathom couldn't reach this computer's keychain. Unlock it, then press Continue.";
const notStorage = (text: string): void => { expect(text).not.toContain('full or blocked'); expect(text).not.toContain('could not carry on'); expect(text).not.toContain('Setup has paused'); };
const screen = (shell: Desktop): Promise<{ text: string; buttons: string[] }> => shell.run(`return { text: desk.text().replace(/\\s+/g, ' ').slice(0, 700), buttons: [...document.querySelectorAll('button')].map((b) => b.textContent.trim()) };`);
const apostrophes = (text: string): string => text.replace(/\u2019/g, "'");

for (const delayMs of [300, 2500]) {
  test(`5c. killed ${delayMs} ms into Receive setup data, the new device carries on from its pending row`, async ({ browser }) => {
    const rig = await Rig.make(`case5c-${delayMs}`, browser);
    const service = serviceName();
    const evidence: Record<string, unknown> = {};
    try {
      const a = await rig.browserFamily('a');
      const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
      const { words, profile } = await pendingAfterWords(rig, shell, a.page, service);
      await browserSends(a.page, words);
      await shell.run(`setTimeout(() => [...document.querySelectorAll('button')].find((b) => /^\\s*Receive setup data\\s*$/.test(b.textContent))?.click(), 10); return true;`);
      await new Promise((done) => setTimeout(done, delayMs));
      evidence['screenAtKill'] = await screen(shell).catch((e: Error) => `(${e.message})`);
      await shell.kill();
      await shell.start(true);
      evidence['picker'] = await shellPickerOffersSetup(shell);
      await shellPressesOnPicker(shell, /^\s*Continue\s*$/);
      const afterPicker = await shell.run<string>(`await desk.until(() => /Receive setup data|Press Continue to try again|is saved on this device/.test(desk.text()), 'the pending screen', 60000); return desk.text().replace(/\\s+/g, ' ').slice(0, 400);`);
      evidence['afterContinueOnPicker'] = afterPicker;
      expect(afterPicker, 'after a kill during Receive, Continue on the picker').not.toContain('Press Continue to try again');
      await shellReceives(shell);
      expect(await stampOf(shell, profile, true)).toBe('v1');
    } finally { evidenceOf(rig, evidence); await rig.close(); }
  });
}

test('9a. the keychain is locked when the scan starts: the person sees the keychain sentence, and once it is unlocked the set-up goes through', async ({ browser }) => {
  const rig = await Rig.make('case9a', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const code = await browserShowsCode(a.page);
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
    await shell.start();
    keyring.lock();
    expect(keyring.locked()).toBe(true);
    try {
      await shell.run(`window.__cam.code = ${JSON.stringify(code.toString('base64'))};
        await desk.click('a', /Set up Fathom/); await desk.click('a', /^\\s*Set up this device\\s*$/); await desk.click('button', /Scan the other device’s code/); return true;`);
      await shell.run(`await desk.until(() => /keychain/.test(desk.text()) || document.querySelector('svg.qr') || /Setup has paused|full or blocked/.test(desk.text()), 'the keychain sentence or the sign-in code', 120000); return true;`, 150_000);
      evidence['sentenceBeforeSignIn'] = await shell.run<boolean>(`return !document.querySelector('svg.qr');`);
      const said = await screen(shell);
      evidence['whileLocked'] = said;
      expect(apostrophes(said.text)).toContain(KEYCHAIN_SAID);
      notStorage(said.text);
      expect(vaultProfiles(shell)).toHaveLength(0);
    } finally { await keyring.start(); }
    expect(keyring.locked()).toBe(false);
    // Unlocked: the screen's own way on is used, Try again if it offers one, else Back and the same steps.
    const back = await screen(shell);
    evidence['whenUnlocked'] = back;
    const again = back.buttons.includes('Try again')
      ? `await desk.click('button', /^\\s*Try again\\s*$/);`
      : `await desk.click('button', /^\\s*Back\\s*$/); await desk.click('a', /^\\s*Set up this device\\s*$/); await desk.click('button', /Scan the other device’s code/);`;
    evidence['wayOn'] = back.buttons.includes('Try again') ? 'Try again' : 'Back, then the steps again';
    await shell.run(`${again} return true;`);
    await rig.signer.authorize(await shellSignInUri(shell));
    const words = await shell.run<string>(`const w = await desk.until(() => document.querySelector('${WORDS}'), 'the check words', 150000); return w.textContent.trim();`, 180_000);
    await browserSends(a.page, words);
    await shellReceives(shell);
    expect(keyring.items(service)).toHaveLength(1);
    expect(await stampOf(shell, vaultProfiles(shell)[0]!, true)).toBe('v1');
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('9b. the keychain locks after the words: the shell waits for the unlock the keychain asks for and tells nothing false; Continue with the keychain away says so', async ({ browser }) => {
  const rig = await Rig.make('case9b', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
    const { words, profile } = await pendingAfterWords(rig, shell, a.page, service);
    await browserSends(a.page, words);
    evidence['itemsBeforeLock'] = keyring.items(service).length;
    keyring.lock();
    expect(keyring.locked()).toBe(true);
    try {
      await shell.run(`await desk.click('button', /^\\s*Receive setup data\\s*$/); await desk.sleep(20000); return true;`, 60_000);
      const waiting = await screen(shell);
      evidence['whileLocked'] = waiting;
      notStorage(waiting.text);
      expect(waiting.text).not.toMatch(/is saved on this device/);
    } finally { await keyring.start(); }
    expect(keyring.locked()).toBe(false);
    evidence['itemsAfterUnlock'] = keyring.items(service).length;
    // The keychain is back. Whether the receive that was waiting carries on by itself is recorded; this private session has no prompt for a person to answer, so the waiting call is the one the service's own restart cut off.
    const resumed = await shell.run<string>(`await desk.sleep(15000); return desk.text().replace(/\\s+/g, ' ').slice(0, 300);`, 40_000);
    evidence['fifteenSecondsAfterUnlock'] = resumed;
    notStorage(resumed);
    // What a restarted shell makes of this profile after the service's restart. In the last run its vault_load answered `unavailable` from the restarted private service (evidence.imageAfterRestart) although the service
    // listed the item and the login collection unlocked. That is unexplained, so it is a stand-in for a keychain that is away and not a result about the shell, and the part below depends on it: a run where the service answers
    // fails on the precondition's own message. A person's own unlock prompt, which this session cannot answer, is what 9b leaves unrun.
    await shell.kill();
    await shell.start(true);
    await shellPickerOffersSetup(shell);
    evidence['imageAfterRestart'] = await shell.run(`try { const i = await window.__TAURI_INTERNALS__.invoke('vault_load', { profile: ${JSON.stringify(profile)} }); return { ok: true, slots: Object.keys(i.slots) }; } catch (e) { return { ok: false, error: String(e && e.message || e) }; }`);
    expect(vaultProfiles(shell)).toEqual([profile]);
    expect(keyring.items(service)).toHaveLength(1);
    // With the keychain not answering (vault_load above said so), Continue on the saved set-up says that, with the Continue beside it to try again: not "Setup has paused", and not storage.
    expect((evidence['imageAfterRestart'] as { ok: boolean }).ok, 'the keychain is not answering after the service restart (vault_load refused above)').toBe(false);
    await shellPressesOnPicker(shell, /^\s*Continue\s*$/);
    await shell.run(`await desk.until(() => /couldn.t reach this computer.s keychain|Setup has paused|full or blocked/.test(desk.text()), 'the keychain sentence or a pause', 150000); return true;`, 180_000);
    const said = await screen(shell);
    evidence['continueWithTheKeychainAway'] = said;
    expect(apostrophes(said.text)).toContain(KEYCHAIN_SAID_CONTINUE);
    notStorage(said.text);
    expect(said.buttons).toContain('Continue');
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('12. the keychain refuses after the words match: the existing device says Reload and draws only it, and Reload in the shell carries the step on to finished', async ({ browser }) => {
  const rig = await Rig.make('case12', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    // The refusal is the shell's own probe hook (FATHOM_PROBE_VAULT_REFUSE): while the named file exists, `vault_load` answers what a keychain that did not answer answers, and the page tells it as `KeychainUnavailable`.
    // It is not the private Secret Service refusing (a locked one waits on its prompt, a restarted one was seen to go on refusing: case 9b, neither of which a reload clears), so what this case does not say is how the
    // shell's keychain code itself refuses; the page's side of the refusal, the screens, the frame's Reload and the shell's own page load are the real ones.
    // The file is one the page itself makes (`post`, which the shell writes to `<out>/<name>.json`): the refusal has to start when the delivery screen opens, after the ceremony has staged and before the reader's key
    // read, which a round trip through this driver cannot hit. A refusal that starts earlier lands on the ceremony's screen as an ordinary hold (Back drawn, "press Back"), which is not the latched path.
    const refuse = join(rig.out('shell'), 'refuse.json');
    rmSync(refuse, { force: true });
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service, FATHOM_PROBE_VAULT_REFUSE: refuse });
    await shell.start();
    const seed = await rig.seedFile('seed');
    await shellRestores(shell, seed);
    const code = await shellShowsCode(rig, shell);
    const { page: c, context, signer } = await rig.browserDevice('c', true);
    await cameraShowing(context, code);
    await c.goto('/setup/device');
    await c.getByRole('button', { name: 'Scan the other device’s code', exact: true }).click();
    signer!.authorize(await pairingUriFromQr(c, 90_000));
    const cWords = c.locator(WORDS);
    await expect(cWords).toBeVisible({ timeout: 120_000 });
    const words = (await cWords.textContent())!.trim();
    // The words are on the shell; the keychain is set to stop answering the moment the delivery screen opens, and the person says the words match.
    await shell.run(`${REFUSAL_HANDSHAKE}
      await desk.until(() => document.querySelector('#source-words')?.textContent.trim() === ${JSON.stringify(words)}, 'the same words', 150000);
      const refuse = () => { if (document.getElementById('device-setup-source-delivery-title')) { watch.disconnect(); window.__armVaultRefusal(); } };
      const watch = new MutationObserver(refuse); watch.observe(document.body, { childList: true, subtree: true }); refuse(); return true;`, 180_000);
    await shell.run(`await desk.click('button', /The words match/); return true;`);
    await shell.run(`await desk.until(() => /press Reload/.test(desk.text()), 'the Reload words', 120000); return true;`, 150_000);
    const latched = await screen(shell);
    evidence['latched'] = latched;
    expect(existsSync(refuse), 'the refusal hook is armed: its file exists').toBe(true);
    expect(vaultLog(shell).some((line) => line.startsWith('vault_load ')), 'the shell received a vault load; the Reload words below prove its refusal').toBe(true);
    expect(latched.buttons, 'only Reload is drawn: no Back, no Send').toEqual(['Reload']);
    expect(apostrophes(latched.text), 'the keychain\'s own words, with Reload').toContain(KEYCHAIN_SAID_RELOAD);
    expect(apostrophes(latched.text)).toMatch(/press Reload, then start this step again\./);
    expect(latched.text).not.toMatch(/Press Back|full or blocked/);
    // The keychain answers again, then Reload, in the shell: a new document, and the step is there to do again. The step that presses Reload does not wait for its own answer (the page is going away).
    rmSync(refuse);
    await shell.run(`setTimeout(() => { for (const b of document.querySelectorAll('button')) if (/^\\s*Reload\\s*$/.test(b.textContent)) { b.click(); break; } }, 100); return true;`);
    await new Promise((done) => setTimeout(done, 1500));
    await shell.settle();
    evidence['firstScreenAfterReload'] = await screen(shell);
    await shell.run(`(await desk.until(() => document.querySelector('main li button'), 'the saved preparation', 120000)).click(); return true;`, 150_000);
    await shell.run(`await desk.until(() => /Sending finished/.test(document.querySelector('#device-setup-source-delivery')?.textContent ?? ''), 'the sending to finish', 240000); return true;`, 260_000);
    evidence['afterReload'] = await screen(shell);
    await browserReceives(c);
    // The existing device presses Back as the screen instructs: ordinary sync resumes and sends any queued facts (case 11, 7b). The missing seed entry is inferred to have been queued; the earlier counts did not establish its presence or readability. Key deliveries are in the setup packet itself.
    await shellListsNewDevice(shell);
    await browserDeclinesOffer(c);
    // Finished on the new device: the family's seeded entry is there.
    await nav(c, '/log');
    try { await expect(c.getByRole('link', { name: /Seed entry 1/ })).toBeVisible(SLOW); } catch (error) {
      // What the new device and the relays hold when the seeded entry is not there.
      const held = await browserFactIds(c); const there = new Set(rig.relays.flatMap((relay) => relay.events().filter((event) => event.kind === 4460).map((event) => event.id)));
      evidence['newDeviceLog'] = (await c.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600);
      evidence['newDeviceHolds'] = { facts: held.length, ofThoseOnRelays: held.filter((id) => there.has(id)).length, onRelays: there.size };
      throw error;
    }
    evidence['words'] = words;
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('12b. the shell is the new device by the camera: a Receive whose key read is refused after data came in says Reload, and Reload loads the first screen, which is the saved set-up, not the scan', async ({ browser }) => {
  const rig = await Rig.make('case12b', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    // The refusal is the shell's own probe hook (FATHOM_PROBE_VAULT_REFUSE), started by the page when its set-up Worker first returns a fact (kind 4460), as the browser spec does for its stand-in: after the data is in, so the
    // controller latches. The camera route's Reload is `location.replace('/')` (`reloadTo`), the one full load the app makes by `replace`, here on WebKitGTK.
    const refuse = join(rig.out('shell'), 'refuse.json');
    rmSync(refuse, { force: true });
    const a = await rig.browserFamily('a');
    const code = await browserShowsCode(a.page);
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service, FATHOM_PROBE_VAULT_REFUSE: refuse });
    await shell.start();
    const words = await shellScans(rig, shell, code);
    await browserSends(a.page, words);
    await shell.run(`${REFUSAL_HANDSHAKE}
      const receive = await desk.until(() => { const b = desk.find('button', /^\\s*Receive setup data\\s*$/); return b && !b.disabled ? b : null; }, 'an enabled Receive setup data', 120000);
      const carries = (data, depth = 0) => {
        if (typeof data === 'string') return /"kind"\\s*:\\s*4460(?![0-9])/.test(data);
        if (typeof data !== 'object' || data === null || depth > 6) return false;
        if (data.kind === 4460) return true;
        return Object.values(data).some((value) => carries(value, depth + 1));
      };
      const Real = window.Worker; let armed = false;
      window.Worker = class extends Real { constructor(url, options) { super(url, options); this.addEventListener('message', (event) => { if (!armed && carries(event.data)) { armed = true; window.__armVaultRefusal(); } }); } };
      receive.click(); return true;`, 150_000);
    await shell.run(`await desk.until(() => /press Reload/.test(desk.text()), 'the Reload words', 120000); return true;`, 150_000);
    const latched = await screen(shell);
    evidence['latched'] = latched; evidence['path'] = await shell.run<string>(`return location.pathname;`);
    expect(existsSync(refuse), 'the refusal hook is armed: its file exists').toBe(true);
    expect(vaultLog(shell).some((line) => line.startsWith('vault_load ')), 'the shell received a vault load; the Reload words below prove its refusal').toBe(true);
    expect(evidence['path'], 'the camera route').toBe('/setup/device');
    expect(latched.buttons, 'only Reload is drawn').toEqual(['Reload']);
    expect(apostrophes(latched.text)).toContain(KEYCHAIN_SAID_RELOAD);
    rmSync(refuse);
    await shell.run(`setTimeout(() => { for (const b of document.querySelectorAll('button')) if (/^\\s*Reload\\s*$/.test(b.textContent)) { b.click(); break; } }, 100); return true;`);
    await new Promise((done) => setTimeout(done, 1500));
    await shell.settle();
    await shell.run(`await desk.until(() => /Finish setting up this device|Scan the other device/.test(desk.text()), 'the first screen', 60000); return true;`, 90_000);
    const first = await screen(shell);
    evidence['firstScreenAfterReload'] = first; evidence['pathAfterReload'] = await shell.run<string>(`return location.pathname;`);
    expect(evidence['pathAfterReload'], 'Reload loaded `/`').toBe('/');
    expect(first.text).toContain('Finish setting up this device'); expect(first.text).not.toContain('Scan the other device');
    expect(first.buttons).toEqual(['Continue', 'Remove set-up']);
    await shell.run(`await desk.click('button', /^\\s*Continue\\s*$/); return true;`);
    await shellReceives(shell);
    await browserListsNewDevice(a.page);
    await shellDeclinesOffer(shell);
    evidence['words'] = words;
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});

test('6. a removal stopped part-way in the real shell: after Remove is committed and its keys erased, before the wrapping is gone; Remove finishes it', async ({ browser }) => {
  const rig = await Rig.make('case6', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  try {
    const a = await rig.browserFamily('a');
    const shell = rig.shell('shell', PORTS.one, { FATHOM_VAULT_SERVICE: service });
    const { words, profile } = await pendingAfterWords(rig, shell, a.page, service);
    // The set-up data is received and saved before the shell is killed, so the removal has keys to erase.
    await browserSends(a.page, words);
    await shell.run(`await desk.click('button', /^\\s*Receive setup data\\s*$/);
      await desk.until(() => /Setup data (from your other device )?is saved on this device/.test(desk.text()), 'the saved setup data', 240000); return true;`, 300_000);
    const stored = await idbCounts(shell);
    evidence['storesBeforeKill'] = stored;
    expect(stored['fathom-keys']!['values']).toBeGreaterThan(0); expect(stored['fathom-keys']!['grace']).toBeGreaterThan(0);
    await shell.kill();
    // The shell starts again and is told to wait for good in its second vault commit: the first is Remove's durable mark (the stamp becomes removing-v1), the second takes the wrapping's last slot (method) away.
    shell.env['FATHOM_PROBE_VAULT_STALL'] = 'vault_commit:2';
    const logBefore = vaultLog(shell).length;
    await shell.start(true);
    await shellPickerOffersSetup(shell);
    await shellPressesOnPicker(shell, /Remove set-up/);
    await shellConfirmsRemove(shell);
    await expect.poll(() => vaultLog(shell).some((l) => l.startsWith('STALLED vault_commit')), { timeout: 60_000 }).toBe(true);
    const during = vaultLog(shell).slice(logBefore);
    evidence['commandsDuringRemove'] = during;
    // The commit the shell stopped in is the one that leaves the stamp alone; the one before it carried both slots (the removing mark and the method).
    expect(during.filter((l) => l.startsWith('vault_commit'))).toEqual([
      `vault_commit ${profile} fathom-${profile}.deviceSetupIncarnation,fathom-${profile}.method`,
      `vault_commit ${profile} fathom-${profile}.deviceSetupIncarnation`,
    ]);
    const pid = shell.pid;
    const stopped = await idbCounts(shell);
    evidence['storesWhenStopped'] = stopped;
    // The keys are erased by now (every value row and the grace handle), and the profile's own database holds nothing but the removal's receipt: the stop is where W1 said it is.
    expect(stopped['fathom-keys']).toEqual({ grace: 0, values: 0 });
    expect(Object.entries(stopped).filter(([name]) => name !== 'fathom-device' && name !== 'fathom-keys').map(([, stores]) => Object.entries(stores).filter(([, n]) => n > 0).map(([store]) => store))).toEqual([['device-setup-removal']]);
    await shell.kill();
    expect(gone(pid)).toBe(true);
    delete shell.env['FATHOM_PROBE_VAULT_STALL'];

    // After the restart: the stamp says removing, the method slot is still in the image (the commit never ran), and the picker offers only the removal to finish.
    await shell.start(true);
    const picker = await shellPickerOffersSetup(shell);
    evidence['pickerAfterStop'] = picker;
    expect(picker).toContain('Removal has started. Continue removing this saved setup to finish.');
    const image = await vaultImage(shell, profile);
    evidence['imageAfterStop'] = Object.keys(image.slots).sort();
    expect(image.slots[`fathom-${profile}.deviceSetupIncarnation`]).toBe('removing-v1');
    expect(Object.keys(image.slots)).toContain(`fathom-${profile}.method`);
    expect(await shell.run<boolean>(`return [...document.querySelectorAll('.pending-setup button')].every((b) => !/^\\s*Continue\\s*$/.test(b.textContent));`)).toBe(true);
    // Watched from here to the end: a row already marked for removal is committed, so no Keep it is ever drawn and nothing says "Nothing is lost" (02 §3).
    await shell.run(`window.__sawBad = false; new MutationObserver(() => { const text = document.body.innerText; if (/Nothing is lost/.test(text) || [...document.querySelectorAll('button')].some((b) => /^\\s*Keep it\\s*$/.test(b.textContent))) window.__sawBad = true; }).observe(document.body, { subtree: true, childList: true, characterData: true }); return true;`);
    await shellPressesOnPicker(shell, /Remove set-up/);
    await shell.run(`await desk.until(() => /Remove this set-up\\?/.test(desk.text()), 'the confirmation', 30000); return true;`);
    const coldOpen = await screen(shell);
    evidence['coldOpenOfTheMarkedRow'] = coldOpen;
    expect(coldOpen.buttons).toEqual(expect.arrayContaining(['Remove set-up'])); expect(coldOpen.buttons).not.toContain('Keep it'); expect(coldOpen.buttons).not.toContain('Continue'); expect(coldOpen.text).not.toContain('Nothing is lost');
    await shellConfirmsRemove(shell);
    await shell.run(`await desk.until(() => /The saved setup has been removed from this device\\./.test(desk.text()), 'the removal to finish', 120000); return true;`, 150_000);
    expect(await shell.run<boolean>(`return window.__sawBad;`), 'Keep it or "Nothing is lost" drawn at some point on the screen of a row marked for removal').toBe(false);

    // Finished: the row is gone, the wrapping's method slot is gone, and the stamp is kept for good, so the id is never made again.
    expect(await profileRows(shell)).toHaveLength(0);
    const finished = await idbCounts(shell);
    evidence['storesAfterRemove'] = finished;
    expect(finished['fathom-keys']).toEqual({ grace: 0, values: 0 });
    expect(finished['fathom-device']!['profiles']).toBe(0);
    const last = await vaultImage(shell, profile);
    evidence['imageAfterRemove'] = Object.keys(last.slots).sort();
    expect(Object.keys(last.slots)).toEqual([`fathom-${profile}.deviceSetupIncarnation`]);
    expect(last.slots[`fathom-${profile}.deviceSetupIncarnation`]).toBe('removing-v1');
    expect(vaultProfiles(shell)).toEqual([profile]);
    expect(keyring.items(service)).toHaveLength(1);
    evidence['afterRemoveScreen'] = await shell.run<string>(`return desk.text();`);
    await shell.stop(); await shell.start(true);
    expect(await profileRows(shell)).toHaveLength(0);
    expect((await vaultImage(shell, profile)).slots[`fathom-${profile}.deviceSetupIncarnation`]).toBe('removing-v1');
  } finally { evidenceOf(rig, evidence); await rig.close(); }
});
