import { expectNoSeriousViolationsInBothSchemes } from './axe';
import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { appOriginUse } from './fixtures/app-origin';
import { tempDir } from './fixtures/exports';
import { createRelay } from './fixtures/relay';
import { makeSyncFamilyFixture } from './fixtures/sync-family';
import { addDeviceByCamera, authRelay, createHarness } from './fixtures/two-device';
import { nav, writeEntry } from './helpers';

// Spec 02 §3, 06 §5 (a), 01 §10 (M4 task 6), the add-a-device hello over relays: device A (a solo adult in mode 2 on two fixture relays) shows its setup code;
// a new browser B scans it (its camera is a canvas stream of A's rendered code), signs in as the same person (the signer's NIP-46 relays are answered in
// Node, as the camera harness's controlled Signet socket does), and sends its hello to the relays the code names. A's hello collector reads it from those
// relays, both screens show the same four check words, and A links the device. A sends the setup data over the same relays (facts, wraps to B's device key,
// the packet's index), B receives it (its own device AUTH), installs, and opens the family; A lists B in the next record version, and an entry saved on A
// reaches B live. Nothing is pasted between the two browsers. The flow runs on plain relays and again on relays that demand AUTH (spec 02 §3, 05 §6).
// A non-managing adult adding a device (the managing guardian lists it from the `devices` hello) needs two adults: task 11.
test.use(appOriginUse);
test.describe.configure({ mode: 'serial' });

const harness = createHarness();
const { tls } = harness;

test.beforeAll(async () => { await harness.start(); });
test.afterAll(async () => { await harness.stop(); });
test.afterEach(async ({}, info) => { await harness.finish(info); });

for (const mode of ['plain', 'auth'] as const) test(`add a device over ${mode === 'auth' ? 'relays that demand AUTH' : 'relays'}: B installs the family and syncs live`, async ({ browser }) => {
  test.setTimeout(480_000);
  const relays = harness.track([await createRelay({ tls, ...(mode === 'auth' ? authRelay : {}) }), await createRelay({ tls, ...(mode === 'auth' ? authRelay : {}) })]);
  const { page: a } = await harness.openDevice(browser, 'A-' + mode);
  await a.goto('/');
  await a.getByRole('link', { name: 'Set up Fathom' }).click();
  await a.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(a.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir('device-add-' + mode);
  mkdirSync(dir, { recursive: true });
  const { path: seed, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), facts: 1 });
  const [chooser] = await Promise.all([a.waitForEvent('filechooser'), a.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(seed);
  await a.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(a.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect(a.getByText(/Finishing your restore|could not be finished/)).toHaveCount(0, { timeout: 60_000 });
  // B gets the family's history by catch-up from the relays only (the packet names just the device, batch and vault.config facts), so the seed entry
  // ("Seed entry 1", a fact in the person's private tier) must be on every relay before set-up begins.
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[0] === 'v' && event.tags[0]?.[1] === privateTier)),
    { timeout: 60_000 }).toBe(true);

  const { b } = await addDeviceByCamera(harness, browser, a, relays, mode, {
    // Spec 16 §9: the code to scan and the words to compare, in light and dark.
    async codeShowing(page) {
      await expect(page.locator('svg.qr')).toBeVisible({ timeout: 60_000 });
      await expectNoSeriousViolationsInBothSchemes(page, 'add a device, the setup code');
    },
    // The hello went out on a connection of its own, never authenticated as A or as an identity; A's read was on A's device-authenticated connection.
    async afterWords({ aDevice, bDevice, b }) {
      await expectNoSeriousViolationsInBothSchemes(b, 'add a device, the words on the new device');
      // Receive pressed before the source has sent: the screen says what to do next, not just that nothing came.
      await b.getByRole('button', { name: 'Receive setup data', exact: true }).click();
      await expect(b.locator('#device-setup-target-input')).toHaveText('No setup data has arrived yet. On the other device, confirm that the words match so it sends the data. When it says sending finished, press Receive setup data again.', { timeout: 60_000 });
      const toA = (event: { kind: number; tags: string[][] }) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === aDevice);
      for (const relay of relays) {
        const hello = relay.events().find(toA)!;
        const helloConnections = relay.connections.filter((connection) => connection.events.includes(hello.id));
        const readers = relay.connections.filter((connection) => connection.reads.some((read) => read.filters.some((filter) => filter['#p']?.includes(aDevice))));
        expect(helloConnections.length).toBeGreaterThan(0); expect(readers.length).toBeGreaterThan(0);
        for (const connection of helloConnections) {
          expect(readers.some((reader) => reader.id === connection.id)).toBe(false);
          expect([...connection.authenticated].every((key) => key === bDevice)).toBe(true);
        }
        // Every connection that read wraps addressed to A authenticated only as A's device key (an ordinary-lane connection retired mid-AUTH authenticated as no
        // one), and, where the relay demands AUTH, at least one did authenticate.
        expect(readers.every((reader) => [...reader.authenticated].every((key) => key === aDevice))).toBe(true);
        if (mode === 'auth') {
          expect(readers.some((reader) => reader.authenticated.has(aDevice))).toBe(true);
          // The relay asked for AUTH: the hello was sent again on a connection authenticated as the new device's own key.
          expect(helloConnections.some((connection) => connection.authenticated.has(bDevice))).toBe(true);
        }
      }
    },
    // A's packet send went out on its device-authenticated connection: authenticated, when asked, as A's device key and never as any other key (an identity's).
    async afterSent({ aDevice, bDevice }) {
      for (const relay of relays) {
        const toB = new Set(relay.events().filter((event) => event.kind === 1059 && event.tags.some((tag) => tag[0] === 'p' && tag[1] === bDevice)).map((event) => event.id));
        const senders = relay.connections.filter((connection) => connection.events.some((id) => toB.has(id)));
        expect(senders.length).toBeGreaterThan(0);
        for (const connection of senders) expect([...connection.authenticated].every((key) => key === aDevice)).toBe(true);
        if (mode === 'auth') expect(senders.every((connection) => connection.authenticated.has(aDevice))).toBe(true);
      }
    },
    // Signet asleep while the new device finishes: after a short wait the screen says what it is waiting for, and it carries on when Signet answers.
    async beforeFinish(b, signer) {
      signer.sleep();
      await b.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(b.locator('#device-setup-pending-slow')).toHaveText('Waiting for Signet to answer. In Signet, open Bunker and turn on serving. Fathom keeps trying and nothing is lost.', { timeout: 60_000 });
      signer.wake();
    },
    async afterReceived({ bDevice }) {
      if (mode !== 'auth') return;
      for (const relay of relays) {
        const readers = relay.connections.filter((connection) => connection.reads.some((read) => read.filters.some((filter) => filter['#p']?.includes(bDevice) || filter.ids && !filter.authors)));
        expect(readers.length).toBeGreaterThan(0);
        expect(readers.every((reader) => reader.authenticated.has(bDevice) && [...reader.authenticated].every((key) => key === bDevice))).toBe(true);
      }
    },
  });

  // An entry saved on A reaches B live.
  await nav(b, '/log');
  await expect(b.getByRole('link', { name: /Seed entry 1/ })).toBeVisible({ timeout: 120_000 });
  await nav(a, '/log');
  await writeEntry(a, { title: 'Live entry after setup', text: 'Written on the first device.' });
  await expect(b.getByRole('link', { name: /Live entry after setup/ })).toBeVisible({ timeout: 120_000 });
// B's Today never says entries may be on their way: that was said once, where the setup data was saved (fixtures/two-device.ts).
  await nav(b, '/');
  await expect(b.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  await expect(b.getByText(/on their way/)).toHaveCount(0);
  expect(harness.unexpectedProblems()).toEqual([]);
});
