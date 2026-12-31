import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import type { DeviceRemovalProgress } from '../../app/device-removal';

// Under a device being removed: the ones it had removed, whose removal isn't confirmed yet (02 §4), each in a line of its own with the one way on.
const state = vi.hoisted(() => ({ waits: undefined as { reason: string; detail?: string } | undefined, pressed: [] as string[] }));
vi.mock('./family-host.svelte', () => ({ familyHost: { waitingFor: () => state.waits && { what: 'device-removal', ...state.waits }, confirmStaying: (device: string) => void state.pressed.push(device) } }));
const { default: StayUnconfirmed } = await import('./StayUnconfirmed.svelte');

const text = (html: string): string => html.replace(/<!--.*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const LINE = (device: string) => `“${device}” was removed earlier, but that isn’t confirmed yet. Approve it in My Signet, or press Try again.`;
/** Mum's phone removes a device of hers; two more stay removed. `signed`: those whose removal the identity has signed. */
function lines(signed: ('first' | 'one' | 'two')[], o: { confirmed?: boolean } = {}): string {
  const s = scenario(); s.standardFamily(); const { mumPhone, dadPhone, samPhone } = s.fx.devices, snapshot = snapshotOf(s), mum = s.fx.people.mum.pubkey, first = 'ab'.repeat(32), one = dadPhone.pubkey, two = samPhone.pubkey;
  const has = new Set(signed.map((x) => ({ first, one, two })[x])), ledger = { ...snapshot.ledger, identityCuts: (device: string) => (has.has(device) ? ['0'] : []) };
  const removal: DeviceRemovalProgress = { v: 1, device: first, confirmed: o.confirmed ?? true, vaults: [], record: null, stay: [one, two].map((device) => ({ device, person: mum, cut: '0' })) };
  return text(render(StayUnconfirmed, { props: { snapshot: { ...snapshot, ledger } as unknown as typeof snapshot, removal, me: mumPhone.pubkey, person: mum } }).body);
}
describe('the devices that stay removed, under the one being removed', () => {
  beforeEach(() => { state.waits = { reason: 'signer-refused', detail: 'stay-not-signed' }; });
  it('are named one by one until each is confirmed, with one press for all, while the removal stops at them or waits for anything', () => {
    const both = lines(['first']), [dads, sams] = [...both.matchAll(/“([^”]+)”/g)].map((m) => m[1]!); expect(dads).not.toBe(sams); expect(both).toBe(`${LINE(dads!)} ${LINE(sams!)} Try again`);
    expect(lines(['first', 'one'])).toBe(`${LINE(sams!)} Try again`); expect(lines(['first', 'one', 'two'])).toBe('');
    for (const reason of ['working', 'signer-asleep']) { state.waits = { reason }; expect(lines(['first', 'two'])).toBe(`${LINE(dads!)} Try again`); }
  });
  it('are not named before the first one\'s own removal is signed, before the person has said yes, or while the removal is at work', () => {
    expect(lines([])).toBe(''); expect(lines(['first'], { confirmed: false })).toBe(''); state.waits = undefined; expect(lines(['first'])).toBe('');
  });
});
