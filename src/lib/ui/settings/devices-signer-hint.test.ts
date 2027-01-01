import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceRow } from '../../views/people';

// Q10: the "this device" row of the Devices screen, when Fathom cannot name this device's connection in My Signet. Over a remote signer (NIP-46) it points at
// Connections; over My Signet on this phone (NIP-55) there is no connection for the device, so that wording would send the person to a screen that does not hold it.
// The real section is rendered with only its data sources stood in for.

const mocks = vi.hoisted(() => ({ link: 'nip46' as 'nip46' | 'nip55', rows: [] as unknown[], snap: {} as unknown, again: [] as string[], removal: null as unknown, waits: null as { what: string; reason: string; detail?: string } | null }));

vi.mock('../shell/shell.svelte', () => ({
  shell: {
    db: null, after: () => () => undefined,
    snap: {
      profile: { id: 'p', person: 'person', device: 'dev-this', role: 'guardian' },
      profiles: [],
      session: null,
      get sessionState() { return { signer: 'ok', signerLink: mocks.link, scheduler: { waiting: [] } }; },
    },
  },
}));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return mocks.snap; } }) }));
vi.mock('./family-host.svelte', () => ({
  cutId: (device: string) => `cut-${device}`,
  familyHost: { cuts: [], cutDone: [], cutting: new Set<string>(), devicesRemoved: [], removalWaits: {}, get deviceRemoval() { return mocks.removal; }, waitingFor: (id: string) => (mocks.waits?.what === id ? mocks.waits : null) },
}));
vi.mock('../../app/device-removal', () => ({ DEVICE_REMOVAL_FLOW: 'device-removal', removableDevices: () => [] }));
vi.mock('../../app/roots-after-restore', () => ({ rootsOwed: () => null, stillReading: () => new Set() }));
vi.mock('../../app/removal-signature', () => ({ countsAgain: (_snap: unknown, device: string) => mocks.again.includes(device), notHeldYet: () => [] }));
vi.mock('../../views', async (original) => ({
  ...(await original<typeof import('../../views')>()),
  members: () => [{ pubkey: 'person', npub: 'npub1person', name: 'Ann', colour: 'blue', role: 'guardian', managing: true, birth: null }],
  devices: () => mocks.rows,
}));

import DevicesSection from './DevicesSection.svelte';

const thisDevice = (over: Partial<DeviceRow> = {}): DeviceRow => ({
  device: 'dev-this', npub: 'npub1dev', label: 'Pixel', platform: 'android', session: null, status: 'active', removedBy: null, cut: null,
  selfBound: true, bindingL: 'l', bindingFactId: 'f', isThis: true, ...over,
});
/** A family of Ann and Ben, with two live devices of Ann's; the record lists `listed` for her. */
const family = (managing: string, listed: string[]): unknown => ({
  records: [{ storage: { mode: 2 }, managing, handoverTo: null, guardians: [{ pubkey: 'person', name: 'Ann' }, { pubkey: 'other', name: 'Ben' }], children: [], devices: { person: listed } }],
  ledger: { devices: new Map(['dev-this', 'dev-other'].map((device) => [device, { device, person: 'person', cut: null }])) },
});
const flat = (body: string): string => body.replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const page = (): string => flat(render(DevicesSection, { props: {} }).body);

beforeEach(() => { mocks.again = []; mocks.removal = null; mocks.waits = null; mocks.link = 'nip46'; mocks.rows = [thisDevice()]; mocks.snap = family('person', ['dev-this', 'dev-other']); });

describe('Devices screen, the hint for this device when its connection cannot be named', () => {
  it('over a remote signer (NIP-46) it still points at Connections', () => {
    mocks.link = 'nip46';
    expect(page()).toContain("My Signet lists this device's connection under Connections, as Fathom. Fathom can't tell you which one it is.");
  });

  it('over My Signet on this phone (NIP-55) it does not send the person to Connections', () => {
    mocks.link = 'nip55';
    const out = page();
    expect(out).not.toContain("lists this device's connection under Connections");
    expect(out).toContain('My Signet on this phone keeps one permission for Fathom, not a connection for each device. Fathom has no short code to show for this device.');
  });

  it('another device of the same person keeps the generic wording, because its own signer is not known here', () => {
    mocks.link = 'nip55';
    mocks.rows = [thisDevice({ device: 'dev-other', isThis: false, label: 'Tablet' })];
    expect(page()).toContain("My Signet lists this device's connection under Connections, as Fathom.");
  });
});

describe('Devices screen, a device the family record doesn\'t list yet (spec 02 §2, 04 §5)', () => {
  beforeEach(() => { mocks.rows = [thisDevice(), thisDevice({ device: 'dev-other', isThis: false, label: 'Tablet' })]; });
  it('says nothing when both are listed', () => {
    expect(page()).not.toMatch(/Not confirmed yet|This device is new/);
  });
  it('is shown to its person on their other device, with whose yes it waits for', () => {
    mocks.snap = family('other', ['dev-this']);
    expect(page()).toContain("Not confirmed yet, so it isn't sent new keys. Ben is asked in Fathom whether it belongs here. If you don't know this device, remove it.");
    mocks.snap = family('person', ['dev-this']);
    expect(page()).toContain("Not confirmed yet, so it isn't sent new keys. Fathom asks you whether it belongs here. If you don't know this device, say no and remove it.");
  });
  it('says on that device itself what it waits for', () => {
    mocks.snap = family('other', ['dev-other']);
    expect(page()).toContain('This device is new. Ben is asked in Fathom whether it belongs here.');
    mocks.snap = family('person', ['dev-other']);
    expect(page()).toContain('This device is new. Fathom asks you whether it belongs here.');
  });
});

describe('Devices screen, a device whose earlier removal doesn\'t count any more (02 §4)', () => {
  const LINE = "This device was removed earlier, but that doesn’t count any more, so it gets everything again. If it isn’t yours any more, remove it.";
  it('says so in its own row, but not while an unfinished removal says that it stays removed', () => {
    mocks.rows = [thisDevice(), thisDevice({ device: 'dev-other', isThis: false })]; expect(page()).not.toContain(LINE);
    mocks.again = ['dev-other']; expect(page().split(LINE)).toHaveLength(2);
    mocks.removal = { v: 1, device: 'dev-gone', confirmed: true, vaults: [], record: null, stay: [{ device: 'dev-other', person: 'person', cut: '0' }] }; expect(page()).not.toContain(LINE);
  });
});

describe('Devices screen, a removal whose progress can\'t be read any more (02 §4, 04 §6)', () => {
  const LINE = 'Removing a device was interrupted, and Fathom lost track of it. If the device is still in the list, remove it again.';
  it('says so above the list, for no device named, and only then', () => {
    mocks.removal = { v: 1, device: '', confirmed: true, vaults: [], record: null, stay: [] }; expect(page()).not.toContain(LINE);
    mocks.waits = { what: 'device-removal', reason: 'signer-refused', detail: 'removal-unread' }; expect(page().split(LINE)).toHaveLength(2);
    mocks.waits = { what: 'device-removal', reason: 'signer-refused', detail: 'stay-not-signed' }; expect(page()).not.toContain(LINE);
  });
});
