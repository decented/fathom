import { describe, expect, it, vi } from 'vitest';
import { memoryKeyStore } from '../core/ports';
import type { Fathom } from '../core';
import type { SessionHost } from './runtime-ports';

const signed = vi.hoisted(() => ({ calls: [] as { label: string; person: string; device: string }[] }));
// The next record version's content is its patch here: what the device list becomes is all this test reads.
vi.mock('./records', () => ({ nextRecord: (_prev: unknown, patch: unknown) => JSON.stringify(patch) }));
vi.mock('./child-profile', async (original) => {
  const actual = await original<typeof import('./child-profile')>();
  return { ...actual, signAndSaveVersion: vi.fn(async (_host: unknown, _ports: unknown, _signal: unknown, _slot: unknown, build: (prev: null, rec: unknown) => string, label: string) => {
    const content = JSON.parse(build(null, record));
    signed.calls.push({ label, person: member, device: content.devices[member].at(-1) });
    return { id: 'next-record' };
  }) };
});
import { type DeviceOffers, hasDevicesToList, runListDevices } from './list-device';

const hex = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
const manager = hex(2), member = hex(1), added = hex(3), vault = 'ab'.repeat(16);
const record = { eventId: 'record', version: 3, managing: manager, handoverTo: null, guardians: [{ pubkey: manager, name: 'Mum' }, { pubkey: member, name: 'Dad' }], children: [],
  vaults: [{ pubkey: member, vaultId: vault }], devices: { [member]: [hex(9)] } };
/** What the ledger holds now; a test changes it between the offer and the confirmation. */
const world = { cut: new Set<string>(), conflicts: new Set<string>(), bindings: undefined as Map<string, { person: string; by: string | null }> | undefined };
const host = (bound: string[] = []): SessionHost => {
  const fathom = { writable: true, snapshot: () => ({ records: [record], ledger: { devices: world.bindings ?? new Map(bound.map((device) => [device, { person: member, by: null }])), conflicts: world.conflicts, identityCuts: (device: string) => world.cut.has(device) ? ['1:x'] : [] } }) };
  return { profile: { person: manager }, fathom: () => fathom as unknown as Fathom, keyStore: memoryKeyStore() } as unknown as SessionHost;
};
const offer = (over: Partial<DeviceOffers extends Map<string, infer O> ? O : never> = {}) => ({ id: 'e1'.repeat(32), person: member, name: 'Dad', device: added, declined: false, ...over });

describe('devices offered by a hello (spec 02 §2: the managing guardian confirms in Fathom)', () => {
  const snap = (host: SessionHost) => host.fathom().snapshot();
  it('an offer is something to list, a declined one is not', () => {
    const h = host(), offers: DeviceOffers = new Map();
    expect(hasDevicesToList(snap(h), manager, new Set(), offers)).toBe(false);
    offers.set(added, offer());
    expect(hasDevicesToList(snap(h), manager, new Set(), offers)).toBe(true);
    expect(hasDevicesToList(snap(h), member, new Set(), offers), 'not the managing guardian').toBe(false);
    offers.get(added)!.declined = true;
    expect(hasDevicesToList(snap(h), manager, new Set(), offers)).toBe(false);
  });
  it('signs only after the person confirms, naming the member and the device', async () => {
    signed.calls = [];
    const offers: DeviceOffers = new Map([[added, offer()]]);
    const confirm = vi.fn(async () => false);
    expect(await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers)).toEqual({ status: 'done' });
    expect(confirm).toHaveBeenCalledWith({ kind: 'list-device', name: 'Dad', person: member, device: added }, expect.anything());
    expect(signed.calls).toEqual([]);
    expect(offers.get(added)!.declined).toBe(true);
    // Not asked again for that hello.
    expect(await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers)).toEqual({ status: 'done' });
    expect(confirm).toHaveBeenCalledTimes(1);
    // A new hello for the device is a new offer: asked again, and signed once confirmed.
    offers.set(added, offer({ id: 'e2'.repeat(32) }));
    confirm.mockResolvedValueOnce(true);
    await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(signed.calls).toEqual([{ label: 'list-device', person: member, device: added }]);
    expect(offers.has(added)).toBe(false);
  });
  it('a device both bound here and offered is asked about once, and a decline of the offer is not asked again', async () => {
    const offers: DeviceOffers = new Map([[added, offer()]]), confirm = vi.fn(async () => false);
    await runListDevices(host([added]), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(hasDevicesToList(host([added]).fathom().snapshot(), manager, new Set(), offers)).toBe(false);
  });
  it('a stale offer is not listed or asked about: its device was removed by the identity, contested, or bound to someone else', async () => {
    const snap = (h: SessionHost) => h.fathom().snapshot();
    for (const [what, change] of [
      ['removed', () => world.cut.add(added)],
      ['contested', () => world.conflicts.add(added)],
      ['someone else\'s', () => { world.bindings = new Map([[added, { person: hex(8), by: null }]]); }],
      ['removed binding', () => { world.bindings = new Map([[added, { person: member, by: 'identity' }]]); }],
    ] as const) {
      world.cut.clear(); world.conflicts.clear(); world.bindings = undefined;
      signed.calls = [];
      const offers: DeviceOffers = new Map([[added, offer()]]), confirm = vi.fn(async () => true);
      expect(hasDevicesToList(snap(host()), manager, new Set(), offers), what).toBe(true);
      change();
      expect(hasDevicesToList(snap(host()), manager, new Set(), offers), what).toBe(false);
      expect(await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers), what).toEqual({ status: 'done' });
      expect(confirm, what).not.toHaveBeenCalled();
      expect(signed.calls, what).toEqual([]);
      expect(offers.size, what).toBe(0);
    }
    world.cut.clear(); world.conflicts.clear(); world.bindings = undefined;
  });
  it('an offer that goes stale while the person is deciding is dropped, and nothing is signed', async () => {
    world.cut.clear(); world.conflicts.clear(); world.bindings = undefined;
    signed.calls = [];
    const offers: DeviceOffers = new Map([[added, offer()]]);
    // The person confirms, and in the meantime the member's identity removes the device.
    const confirm = vi.fn(async () => { world.cut.add(added); return true; });
    expect(await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers)).toEqual({ status: 'done' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(signed.calls).toEqual([]);
    expect(offers.size).toBe(0);
    world.cut.clear();
  });
});
