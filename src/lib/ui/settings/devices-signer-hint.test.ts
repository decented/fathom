import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceRow } from '../../views/people';

// Q10: the "this device" row of the Devices screen, when Fathom cannot name this device's connection in My Signet. Over a remote signer (NIP-46) it points at
// Connections; over My Signet on this phone (NIP-55) there is no connection for the device, so that wording would send the person to a screen that does not hold it.
// The real section is rendered with only its data sources stood in for.

const mocks = vi.hoisted(() => ({ link: 'nip46' as 'nip46' | 'nip55', rows: [] as unknown[] }));

vi.mock('../shell/shell.svelte', () => ({
  shell: {
    db: null,
    snap: {
      profile: { id: 'p', person: 'person', device: 'dev-this', role: 'guardian' },
      profiles: [],
      session: null,
      get sessionState() { return { signer: 'ok', signerLink: mocks.link }; },
    },
  },
}));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ value: {} }) }));
vi.mock('./family-host.svelte', () => ({
  cutId: (device: string) => `cut-${device}`,
  familyHost: { cuts: [], cutDone: [], cutting: new Set<string>(), devicesRemoved: [], deviceRemoval: null, waitingFor: () => null },
}));
vi.mock('../../app/device-removal', () => ({ DEVICE_REMOVAL_FLOW: 'device-removal', removableDevices: () => [] }));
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
const flat = (body: string): string => body.replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const page = (): string => flat(render(DevicesSection, { props: {} }).body);

beforeEach(() => { mocks.link = 'nip46'; mocks.rows = [thisDevice()]; });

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
