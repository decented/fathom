import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { SYNC_TRANSPORT_OFF, type SyncTransportStatus } from '../../app/sync-status';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import DevicesStatus from './DevicesStatus.svelte';

// What the Devices screen says of the family's other devices (04 §5), rendered from an accepted family.
const family = () => { const s = scenario(); s.standardFamily(); return { s, snapshot: snapshotOf(s) }; };
const text = (snapshot: ReturnType<typeof family>['snapshot'], transport: Partial<SyncTransportStatus>): string =>
  render(DevicesStatus, { props: { snapshot, transport: { ...SYNC_TRANSPORT_OFF, ...transport } } }).body.replace(/<!--.*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('what the Devices screen says of the others', () => {
  it('names a device whose own facts are still being read, whoever it belongs to, and says nothing without one', () => {
    const { s, snapshot } = family();
    expect(text(snapshot, { readingDevices: [s.fx.devices.dadPhone.pubkey] })).toMatch(/^Still reading what Dad’s .+ has sent\. It gets no new keys from this device until that’s done\.$/);
    expect(text(snapshot, {})).toBe('');
  });
  it('names a device of which the relays can\'t give everything, without a word about keys', () => {
    const { s, snapshot } = family();
    expect(text(snapshot, { partDevices: [s.fx.devices.dadPhone.pubkey] })).toMatch(/^Your relays can’t give all of what Dad’s .+ saved in one go, so some of it may be missing here\.$/);
  });
});
