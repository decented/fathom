import { writeFileSync } from 'node:fs';
import { sha256 } from '@noble/hashes/sha2.js';
import { type Page, expect, test } from '@playwright/test';
import * as nip19 from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import { type BlossomFixture, createBlossomServer } from '../e2e/fixtures/blossom-server';
import { deviceKeys } from '../e2e/fixtures/two-device';
import { firstRun, nav } from '../e2e/helpers';
import type { Desktop } from './shell';
import { Rig, TODAY, keyring, serviceName, vaultProfiles } from './device-setup-fixtures';

// An invited adult joins a family from inside the desktop app (spec 01 §6 steps 5–6, the two-step join; 02 §3 "In the desktop app"), run for real in the shell: the probe build on WebKitGTK, a private Secret Service
// (scripts/desktop-device-setup.sh), fixture relays on this machine. Rowan (A, the managing guardian) is a browser on the web build, Sam (B) the shell. The steps are those of test/e2e/two-adult.spec.ts: Rowan adds Sam in
// Settings, Family and gets an invitation; Sam pastes its code on the shell's "I've been invited" screen, signs in, joins and waits; Rowan lets Sam in and lists Sam's device; each then reads the other's shared project.
// Both signers are the build's in-page test signer (VITE_FATHOM_TEST_SIGNER=1): Rowan is its one person, Sam the person of the seed `second adult`, set in the shell's page before its scripts run.
test.setTimeout(900_000);

const PORT = 4262;
const SLOW = { timeout: 120_000 };
const SAM_SEED = 'second adult';
const SAM_SECRET = sha256(new TextEncoder().encode(`fathom test signer: ${SAM_SEED}`)), SAM = getPublicKey(SAM_SECRET);
const QUESTION = /Rowan added you to their family\. Join\?/;

// --- Rowan's browser (as in two-adult.spec.ts) ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------
async function openSettings(page: Page, section: 'storage' | 'family' | 'sync'): Promise<void> {
  await nav(page, '/settings');
  await page.locator(`a[href="/settings/${section}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
}
async function syncNow(page: Page): Promise<void> {
  await openSettings(page, 'sync');
  const button = page.getByRole('button', { name: 'Sync now', exact: true });
  await expect(button).toBeEnabled(SLOW);
  await button.click();
}
/** Presses Sync now until `dialog` shows (each press is one catch-up and inbox pass), then answers it. */
async function confirmWhenAsked(page: Page, title: RegExp, action: string): Promise<void> {
  const dialog = page.getByRole('dialog');
  page.setDefaultTimeout(8_000);
  try {
    await expect.poll(async () => {
      if (await dialog.isVisible()) return true;
      await syncNow(page).catch(() => undefined);
      return dialog.waitFor({ timeout: 3_000 }).then(() => true, () => false);
    }, { timeout: 180_000, intervals: [1_000] }).toBe(true);
  } finally {
    page.setDefaultTimeout(0);
  }
  await expect(dialog.getByRole('heading', { level: 2 })).toHaveText(title);
  await dialog.getByRole('button', { name: action }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}
async function browserKeysWaiting(page: Page): Promise<number> {
  await openSettings(page, 'sync');
  return Number(/(\d+) waiting for keys/.exec(await page.locator('main').innerText())?.[1] ?? 0);
}
async function browserUntilNoKeysWaiting(page: Page): Promise<void> {
  await expect.poll(async () => {
    await syncNow(page).catch(() => undefined);
    await page.waitForTimeout(4_000);
    return browserKeysWaiting(page);
  }, { timeout: 240_000, intervals: [1_000] }).toBe(0);
}
async function browserSharedProject(page: Page, title: string): Promise<void> {
  await nav(page, '/plan');
  await page.getByRole('link', { name: 'New project' }).first().click();
  await page.getByLabel('Project title').fill(title);
  await page.locator('#pf-share').check();
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}
async function browserReadsShared(page: Page, title: string, by: string): Promise<void> {
  await nav(page, '/plan');
  const sharedList = page.locator('section[aria-labelledby="shared-projects-h"]');
  await expect(sharedList.getByRole('heading', { name: 'Shared with you' })).toBeVisible({ timeout: 180_000 });
  const link = sharedList.getByRole('link', { name: new RegExp(`^${title}`) });
  await expect(link).toContainText(`Shared by ${by}`);
  await link.click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

// --- The shell -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const shellSettings = (section: string): string => `await desk.nav('/settings');
  (await desk.until(() => document.querySelector('a[href="/settings/${section}"]'), 'the ${section} link', 30000)).click();
  await desk.until(() => location.pathname === '/settings/${section}', 'the ${section} page', 30000);`;
/** One catch-up and inbox pass (Sync now), then how many facts the shell holds that it cannot read yet. */
const shellKeysWaiting = (shell: Desktop): Promise<number> => shell.run<number>(`${shellSettings('sync')}
  const button = await desk.until(() => { const b = desk.find('button', /^\\s*Sync now\\s*$/); return b && !b.disabled ? b : null; }, 'an enabled Sync now', 120000);
  button.click(); await desk.sleep(4000);
  ${shellSettings('sync')} await desk.sleep(500);
  return Number(/(\\d+) waiting for keys/.exec(document.querySelector('main').innerText)?.[1] ?? 0);`, 180_000);
async function shellUntilNoKeysWaiting(shell: Desktop): Promise<void> {
  await expect.poll(() => shellKeysWaiting(shell), { timeout: 300_000, intervals: [1_000], message: 'the shell reads every fact it holds' }).toBe(0);
}
async function shellSharedProject(shell: Desktop, title: string): Promise<void> {
  await shell.run(`await desk.nav('/plan');
    (await desk.until(() => desk.find('a', /New project/), 'New project', 30000)).click();
    desk.fill(await desk.until(() => document.querySelector('#pf-title'), 'the project title', 30000), ${JSON.stringify(title)});
    const share = document.querySelector('#pf-share'); if (!share) throw Error('no share box'); if (!share.checked) share.click();
    if (!share.checked) throw Error('the share box did not check');
    await desk.click('button', /^\\s*Create project\\s*$/);
    await desk.until(() => [...document.querySelectorAll('h1')].some((h) => h.textContent.trim() === ${JSON.stringify(title)}), 'the new project', 60000); return true;`, 120_000);
}
async function shellReadsShared(shell: Desktop, title: string, by: string): Promise<void> {
  await shell.run(`await desk.nav('/plan');
    const link = await desk.until(() => { const s = document.querySelector('section[aria-labelledby="shared-projects-h"]'); return s && /Shared with you/.test(s.textContent) && [...s.querySelectorAll('a')].find((a) => a.textContent.trim().startsWith(${JSON.stringify(title)})); }, 'the shared project ${title}', 180000);
    if (!link.textContent.includes(${JSON.stringify(`Shared by ${by}`)})) throw Error('the link does not say who shared it: ' + link.textContent);
    link.click();
    await desk.until(() => [...document.querySelectorAll('h1')].some((h) => h.textContent.trim() === ${JSON.stringify(title)}), 'the shared project open', 60000); return true;`, 240_000);
}
const shellMembers = (shell: Desktop, count: number): Promise<boolean> => shell.run<boolean>(`${shellSettings('family')}
  await desk.until(() => document.querySelectorAll('section[aria-labelledby="members-h"] li').length === ${count}, '${count} members', 120000); return true;`, 150_000);
/** The control a <label> with exactly this text names. */
const LABELLED = `const labelled = (text) => { const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim() === text); return l && (l.control ?? document.getElementById(l.htmlFor)); };`;
/** Presses Sync now until a dialog shows (each press is one catch-up and inbox pass), then checks its heading and presses `action` in it. */
async function shellConfirmWhenAsked(shell: Desktop, title: RegExp, action: string): Promise<void> {
  await shell.run(`const open = () => document.querySelector('dialog[open], [role="dialog"]');
    const end = Date.now() + 180000;
    while (!open()) {
      if (Date.now() > end) throw Error('no dialog after 180 s of Sync now');
      try {
        if (location.pathname !== '/settings/sync') { ${shellSettings('sync')} }
        const button = desk.find('button', /^\\s*Sync now\\s*$/); if (button && !button.disabled) button.click();
      } catch { /* a dialog opened mid-way, or the page was busy: look again */ }
      await desk.until(open, 'a dialog', 3000).catch(() => null);
    }
    const dialog = open(), heading = dialog.querySelector('h2')?.textContent.trim() ?? '';
    if (!${title}.test(heading)) throw Error('the dialog asks something else: ' + heading);
    const button = [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(action)});
    if (!button) throw Error('no ${action} in the dialog: ' + dialog.innerText);
    button.click();
    await desk.until(() => !open(), 'the dialog to close', 60000); return true;`, 240_000);
}

test('J1. an invited adult joins a family in the desktop app by pasting the invitation code (Rowan a browser, Sam the shell)', async ({ browser }) => {
  const rig = await Rig.make('join1', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  let media: BlossomFixture | null = null;
  try {
    // Rowan: a new family in a browser, syncing through the fixture relays.
    media = await createBlossomServer({ tls: rig.tls });
    const { page: a } = await rig.browserDevice('a');
    await firstRun(a, { name: 'Rowan', family: true });
    await openSettings(a, 'storage');
    await a.getByRole('button', { name: 'Turn on sync' }).click();
    await a.getByRole('textbox', { name: 'Relays', exact: true }).fill(rig.relays.map((relay) => relay.endpoint).join('\n'));
    await a.getByRole('textbox', { name: 'Media servers', exact: true }).fill(media.origin);
    await a.getByRole('button', { name: 'Review change' }).click();
    await a.getByRole('dialog').getByRole('button', { name: 'Turn on sync' }).click();
    await expect(a.getByText('Public relays and media servers', { exact: true })).toBeVisible({ timeout: 60_000 });

    // Rowan adds Sam as a guardian and gets an invitation. The web build shows it as a link; its `fathom-guardian-invite:` part is the code the Android and desktop apps show, and is what Sam pastes.
    await openSettings(a, 'family');
    await a.getByRole('textbox', { name: 'Their Signet ID' }).fill(nip19.npubEncode(SAM));
    await a.locator('#guardian-name').fill('Sam');
    await a.getByRole('button', { name: 'Add guardian', exact: true }).click();
    await a.getByRole('dialog').getByRole('button', { name: 'Add guardian' }).click();
    const link = a.locator('input.invite-link');
    await expect(link).toBeVisible(SLOW);
    const invitation = await link.inputValue();
    expect(invitation).toMatch(/\/setup\/invited#fathom-guardian-invite:/);
    const code = invitation.slice(invitation.indexOf('fathom-guardian-invite:'));
    evidence['invitationCode'] = code.slice(0, 40) + '…';
    const toSam = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === SAM);
    await expect.poll(() => rig.relays.every((relay) => relay.events().some(toSam)), SLOW).toBe(true);

    // Sam: a fresh desktop app. The welcome screen, "I've been invited", the code pasted, Open the invitation.
    const shell = rig.shell('b', PORT, { FATHOM_VAULT_SERVICE: service }, `window.__fathomTestPersonSeed = ${JSON.stringify(SAM_SEED)};`);
    await shell.start();
    await shell.run(`await desk.click('a', /Set up Fathom/);
      await desk.click('a', /^\\s*I've been invited\\s*$/);
      await desk.until(() => location.pathname === '/setup/invited', 'the invitation page', 30000);
      desk.fill(await desk.until(() => document.querySelector('#invite-link'), 'the invitation field', 30000), ${JSON.stringify(code)});
      await desk.click('button', /^\\s*Open the invitation\\s*$/);
      await desk.until(() => desk.find('button', /^\\s*Sign in with Signet\\s*$/), 'Sign in with Signet', 30000); return true;`, 120_000);
    // Sign in with Signet: the shell's build answers with its in-page test signer, as Sam (the seed set before the page's scripts). The question names the managing guardian.
    await shell.run(`await desk.click('button', /^\\s*Sign in with Signet\\s*$/);
      await desk.until(() => ${QUESTION}.test(desk.text()), 'the join question', 180000); return true;`, 200_000);
    await shell.run(`(await desk.until(() => document.querySelector('input[name=style][value=journal]'), 'the journal style', 30000)).click();
      await desk.click('button', /^\\s*Join\\s*$/);
      await desk.until(() => /Waiting for the managing guardian to let you in/.test(desk.text()), 'the wait for the managing guardian', 150000); return true;`, 180_000);

    // Rowan lets Sam in; Sam's shell finishes its set-up and opens Today.
    await confirmWhenAsked(a, /^Let Sam join\?$/, 'Let them join');
    await shell.run(`${TODAY} return location.pathname;`, 300_000);
    const samDevice = (await shell.run<string[]>('return await desk.deviceKeys();'))[0]!;
    evidence['samDevice'] = samDevice;

    // Sam's device tells Rowan about itself; Rowan lists it, and Rowan's device delivers its family tier to it.
    await confirmWhenAsked(a, /^List Sam's new device\?$/, 'List the device');
    const toSamDevice = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === samDevice);
    await expect.poll(() => rig.relays.some((relay) => relay.events().some(toSamDevice)), SLOW).toBe(true);

    // Both see both adults in the family.
    await openSettings(a, 'family');
    await expect(a.locator('section[aria-labelledby="members-h"] li')).toHaveCount(2);
    await shellMembers(shell, 2);

    // The set-up is finished in the shell: Today, one profile with nothing pending, its keys in this run's keychain item.
    const rows = await shell.run<{ id: string; pending: boolean }[]>(`const db = await new Promise((done, fail) => { const q = indexedDB.open('fathom-device'); q.onsuccess = () => done(q.result); q.onerror = () => fail(q.error); });
      try { return await new Promise((done, fail) => { const q = db.transaction('profiles').objectStore('profiles').getAll(); q.onsuccess = () => done(q.result.map((r) => ({ id: r.id, pending: Object.hasOwn(r, 'deviceSetup') }))); q.onerror = () => fail(q.error); }); } finally { db.close(); }`);
    evidence['rows'] = rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.pending).toBe(false);
    expect(vaultProfiles(shell)).toHaveLength(1);
    expect(keyring.items(service)).toHaveLength(1);
    await shell.run(`await desk.nav('/'); ${TODAY} return true;`, 300_000);

    // Keys cross both ways: each adult reads the other's shared project.
    await shellUntilNoKeysWaiting(shell);
    await browserUntilNoKeysWaiting(a);
    await browserSharedProject(a, 'Garden from Rowan');
    await shellUntilNoKeysWaiting(shell);
    await shellReadsShared(shell, 'Garden from Rowan', 'Rowan');
    await shellSharedProject(shell, 'Kitchen from Sam');
    await browserUntilNoKeysWaiting(a);
    await browserReadsShared(a, 'Kitchen from Sam', 'Sam');
    evidence['rowanDevice'] = (await deviceKeys(a))[0];
  } finally {
    writeFileSync(rig.out('evidence.json'), JSON.stringify({ ...evidence, problems: rig.problems }, null, 2));
    for (const shell of rig.shells) writeFileSync(rig.out('b-stderr.log'), shell.log.join(''));
    await rig.close();
    await media?.close();
  }
});

test('J2. a family made in the desktop app invites an adult, who joins in a browser by pasting the code (Rowan the shell, Sam a browser)', async ({ browser }) => {
  const rig = await Rig.make('join2', browser);
  const service = serviceName();
  const evidence: Record<string, unknown> = {};
  let media: BlossomFixture | null = null;
  try {
    // Rowan: a new family in a fresh desktop app (the build's in-page test signer as its one person), syncing through the fixture relays.
    media = await createBlossomServer({ tls: rig.tls });
    const shell = rig.shell('a', PORT, { FATHOM_VAULT_SERVICE: service });
    await shell.start();
    await shell.run(`await desk.click('a', /Set up Fathom/);
      await desk.click('button', /No, this is new/);
      (await desk.until(() => document.querySelector('input[name=style][value=journal]'), 'the styles', 120000)).click();
      desk.fill(await desk.until(() => document.querySelector('#person-name'), 'the name', 30000), 'Rowan');
      document.querySelector('input[name=colour][value=blue]').click();
      await desk.click('button', /^\\s*Next\\s*$/);
      await desk.click('button', /^\\s*A family\\s*$/);
      ${TODAY} return true;`, 300_000);
    await shell.run(`${LABELLED} ${shellSettings('storage')}
      await desk.click('button', /^\\s*Turn on sync\\s*$/);
      desk.fill(await desk.until(() => labelled('Relays'), 'the relays field', 30000), ${JSON.stringify(rig.relays.map((relay) => relay.endpoint).join('\n'))});
      desk.fill(labelled('Media servers'), ${JSON.stringify(media.origin)});
      await desk.click('button', /^\\s*Review change\\s*$/);
      const dialog = await desk.until(() => document.querySelector('dialog[open], [role="dialog"]'), 'the review', 30000);
      const turnOn = [...dialog.querySelectorAll('button')].find((b) => /Turn on sync/.test(b.textContent)); if (!turnOn) throw Error('no Turn on sync in the review'); turnOn.click();
      await desk.until(() => /Public relays and media servers/.test(desk.text()), 'sync on', 60000); return true;`, 120_000);

    // Rowan adds Sam as a guardian. The desktop app shows the invitation as a code to copy.
    const code = await shell.run<string>(`${LABELLED} ${shellSettings('family')}
      desk.fill(await desk.until(() => labelled('Their Signet ID'), 'the Signet ID field', 30000), ${JSON.stringify(nip19.npubEncode(SAM))});
      desk.fill(document.querySelector('#guardian-name'), 'Sam');
      await desk.click('button', /^\\s*Add guardian\\s*$/);
      const dialog = await desk.until(() => document.querySelector('dialog[open], [role="dialog"]'), 'the confirmation', 30000);
      const add = [...dialog.querySelectorAll('button')].find((b) => /Add guardian/.test(b.textContent)); if (!add) throw Error('no Add guardian in the confirmation'); add.click();
      const field = await desk.until(() => document.querySelector('input.invite-link'), 'the invitation', 120000);
      const label = document.querySelector('label[for="' + field.id + '"]')?.textContent.trim();
      return label + '\\n' + field.value;`, 180_000);
    const [label, value] = code.split('\n');
    evidence['invitationLabel'] = label;
    evidence['invitationCode'] = value!.slice(0, 40) + '…';
    expect(value).toMatch(/^fathom-guardian-invite:/);
    const toSam = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === SAM);
    await expect.poll(() => rig.relays.every((relay) => relay.events().some(toSam)), SLOW).toBe(true);

    // Sam: a browser on the web build, as the person of the seed `second adult`; the welcome screen, "I've been invited", the code pasted.
    const { page: b, context } = await rig.browserDevice('b');
    await context.addInitScript((seed: string) => { (globalThis as { __fathomTestPersonSeed?: string }).__fathomTestPersonSeed = seed; }, SAM_SEED);
    await b.goto('/setup');
    await b.getByRole('link', { name: "I've been invited", exact: true }).click();
    await b.getByRole('textbox', { name: 'Invitation link or code', exact: true }).fill(value!);
    await b.getByRole('button', { name: 'Open the invitation', exact: true }).click();
    await b.getByRole('button', { name: 'Sign in with Signet' }).click();
    await expect(b.getByText(QUESTION)).toBeVisible(SLOW);
    await b.locator('input[name=style][value=journal]').check();
    await b.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(b.getByText(/Waiting for the managing guardian to let you in/)).toBeVisible(SLOW);

    // Rowan's desktop app lets Sam in; Sam's browser opens Today; Rowan lists Sam's device and delivers the family tier to it.
    await shellConfirmWhenAsked(shell, /^Let Sam join\?$/, 'Let them join');
    await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 240_000 });
    const samDevice = (await deviceKeys(b))[0]!;
    evidence['samDevice'] = samDevice;
    await shellConfirmWhenAsked(shell, /^List Sam's new device\?$/, 'List the device');
    const toSamDevice = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === samDevice);
    await expect.poll(() => rig.relays.some((relay) => relay.events().some(toSamDevice)), SLOW).toBe(true);
    await shellMembers(shell, 2);
    await openSettings(b, 'family');
    await expect(b.locator('section[aria-labelledby="members-h"] li')).toHaveCount(2);

    // Keys cross both ways: each adult reads the other's shared project.
    await browserUntilNoKeysWaiting(b);
    await shellUntilNoKeysWaiting(shell);
    await shellSharedProject(shell, 'Garden from Rowan');
    await browserUntilNoKeysWaiting(b);
    await browserReadsShared(b, 'Garden from Rowan', 'Rowan');
    await browserSharedProject(b, 'Kitchen from Sam');
    await shellUntilNoKeysWaiting(shell);
    await shellReadsShared(shell, 'Kitchen from Sam', 'Sam');
    expect(vaultProfiles(shell)).toHaveLength(1);
    expect(keyring.items(service)).toHaveLength(1);
  } finally {
    writeFileSync(rig.out('evidence.json'), JSON.stringify({ ...evidence, problems: rig.problems }, null, 2));
    for (const shell of rig.shells) writeFileSync(rig.out('a-stderr.log'), shell.log.join(''));
    await rig.close();
    await media?.close();
  }
});
