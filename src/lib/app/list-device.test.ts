import { describe, expect, it, vi } from 'vitest';
import { memoryKeyStore } from '../core/ports';
import { batchHash } from '../core/batches/batch';
import type { Fathom } from '../core';
import { DECLINED_HELLOS_NAME } from './key-names';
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
import { DECLINED_HELLOS_MAX, type DeviceOffers, hasDevicesToList, readDeclinedHellos, runListDevices, waitsForListing } from './list-device';

const hex = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
const manager = hex(2), member = hex(1), added = hex(3), vault = 'ab'.repeat(16);
const record = { eventId: 'record', version: 3, managing: manager, handoverTo: null, guardians: [{ pubkey: manager, name: 'Mum' }, { pubkey: member, name: 'Dad' }], children: [],
  vaults: [{ pubkey: member, vaultId: vault, tiers: { family: 'fa'.repeat(16) } }], storage: { mode: 2 }, devices: { [member]: [hex(9)] } as Record<string, string[]> };
/** What the ledger holds now; a test changes it between the offer and the confirmation. */
const world = { unopened: new Set<string>(), cut: new Set<string>(), conflicts: new Set<string>(), bindings: undefined as Map<string, { person: string; by: string | null; selfBound?: boolean; bindingFactId?: string }> | undefined, chains: new Map<string, unknown[]>(), told: new Set<(s: unknown) => void>() };
const host = (bound: string[] = []): SessionHost => {
  const fathom = { writable: true, subscribe: (fn: (s: unknown) => void) => { world.told.add(fn); return () => world.told.delete(fn); }, snapshot: () => ({ records: [record], ledger: { unopened: () => world.unopened, chainFor: (device: string) => world.chains.get(device) ?? [], devices: world.bindings ?? new Map(bound.map((device) => [device, { person: member, by: null }])), conflicts: world.conflicts, identityCuts: (device: string) => world.cut.has(device) ? ['1:x'] : [] } }) };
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
  it('the question says when something of that person\'s can\'t be read here yet, but not for what the new device itself wrote', async () => {
    const asks = async (unopened: string[]) => {
      world.unopened = new Set(unopened); const confirm = vi.fn(async () => false);
      try { await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), new Map([[added, offer()]])); } finally { world.unopened = new Set(); }
      return (confirm.mock.calls as unknown as [{ unread?: true }][])[0]![0].unread;
    };
    expect([await asks([]), await asks([added]), await asks([added, hex(9)])]).toEqual([undefined, undefined, true]);
  });
  it('the question says when what added the device was removed by its person\'s identity, whoever\'s device it is, and not where that one is in use', async () => {
    const adder = hex(9), asks = async (removed: boolean) => {
      const confirm = vi.fn(async () => false), h = host(), snap = h.fathom().snapshot()!; Object.assign(snap.ledger, { facts: new Map([['fact', { author: adder }]]), identityCuts: (d: string) => (removed && d === adder ? ['0'] : []), devices: new Map([[added, { person: member, by: null, bindingFactId: 'fact' }], [adder, { person: member, by: removed ? 'identity' : null, bindingFactId: 'own' }]]) });
      const fathom = { ...h.fathom(), snapshot: () => snap }; await runListDevices({ ...h, fathom: () => fathom } as never, { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), undefined);
      return (confirm.mock.calls as unknown as [{ adderRemoved?: true }][])[0]![0].adderRemoved;
    };
    expect([await asks(true), await asks(false)]).toEqual([true, undefined]);
  });
  it('a bound device the record doesn\'t list waits for whoever manages the family, by name; a listed, removed or unbound one doesn\'t', () => {
    const at = (device: string, by: { person: string; cut: string | null } | null) => waitsForListing({ records: [record], ledger: { devices: new Map(by ? [[device, by]] : []) } } as never, member, device);
    expect([at(added, { person: member, cut: null }), at(hex(9), { person: member, cut: null }), at(added, { person: member, cut: '0' }), at(added, null)]).toEqual([expect.objectContaining({ name: 'Mum' }), null, null, null]);
  });
  it('signs only after the person confirms, naming the member and the device', async () => {
    signed.calls = [];
    const offers: DeviceOffers = new Map([[added, offer()]]);
    const confirm = vi.fn(async () => false);
    expect(await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers)).toEqual({ status: 'done' });
    expect(confirm).toHaveBeenCalledWith({ kind: 'list-device', name: 'Dad', person: member, device: added, adult: true }, expect.anything());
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
  it.each([['removed by its person\'s identity', () => { world.cut.add(added); }], ['bound to nobody here any more', () => { world.bindings = new Map(); }]] as const)('an open question about a device that is %s is taken back: nothing is signed, no answer is kept, and the next one is asked about', async (_name, change) => {
    signed.calls = []; const other = hex(4); world.bindings = new Map([added, other].map((d) => [d, { person: member, by: null }])); const declined = new Set<string>(), h = host(), ended = vi.fn(), taken: string[] = [];
    // The dialog as the app has it: it closes with a no once its signal is aborted.
    const confirm = vi.fn((c: { device: string }, signal: AbortSignal) => c.device === other ? Promise.resolve(true) : new Promise<boolean>((r) => { signal.addEventListener('abort', () => { taken.push(c.device); r(false); }); }));
    try {
      const run = runListDevices(h, { confirm, clock: { nowSeconds: () => 1 }, checkpoint: () => { world.bindings!.delete(other); } } as never, new AbortController().signal, declined, undefined, { messageOf: () => 'e1'.repeat(32), ended });
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1)); for (const fn of world.told) fn(null); for (const fn of world.told) fn({}); expect(taken).toEqual([]); // nothing about it has changed
      const map = world.bindings; change(); if (world.bindings !== map) world.bindings.set(other, { person: member, by: null }); else map.delete(added); for (const fn of world.told) fn({});
      expect(await run).toEqual({ status: 'done' }); expect(confirm).toHaveBeenCalledTimes(2);
      expect(taken).toEqual([added]); expect(signed.calls.map((x) => x.device)).toEqual([other]); expect([...declined]).toEqual([]); expect(ended).not.toHaveBeenCalled(); expect(await readDeclinedHellos(h)).toEqual([]); expect(world.told.size).toBe(0);
    } finally { world.cut.clear(); world.bindings = undefined; world.told.clear(); }
  });
  it('with no room left in a person\'s list, says so and asks nothing about their devices; another person\'s are asked about and listed as ever', async () => {
    const other = hex(7), mine = record.devices;
    const run = (offers: DeviceOffers, confirm: () => Promise<boolean>) => runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers);
    try {
      record.devices = { [member]: Array.from({ length: 63 }, (_, i) => hex(100 + i)) };
      signed.calls = [];
      expect(await run(new Map([[added, offer()]]), async () => true), 'the sixty-fourth').toEqual({ status: 'done' }); expect(signed.calls).toHaveLength(1);
      record.devices = { [member]: Array.from({ length: 64 }, (_, i) => hex(100 + i)) };
      signed.calls = [];
      const confirm = vi.fn(async () => false), offers: DeviceOffers = new Map([[added, offer()], [other, offer({ device: other, person: manager, name: 'Mum' })]]);
      expect(await run(offers, confirm)).toEqual({ status: 'refused', detail: 'too-many-devices' });
      expect((confirm.mock.calls as unknown as [{ device: string }][]).map(([r]) => r.device)).toEqual([other]); expect(signed.calls).toEqual([]);
    } finally { record.devices = mine; }
  });
});

describe('a no to a message, kept on this device (spec 02 §2)', () => {
  const said = (n: number): string => n.toString(16).padStart(64, '0');
  /** A host whose key store fails the first `fails` saves, and what was known of the offer at each save. */
  const kept = (fails = 0) => {
    const h = host(), offers: DeviceOffers = new Map([[added, offer()]]), put = h.keyStore.put.bind(h.keyStore), at: (boolean | undefined)[] = [];
    vi.spyOn(h.keyStore, 'put').mockImplementation(async (...args: Parameters<typeof put>) => { at.push(offers.get(added)?.declined); if (at.length <= fails) throw new Error('no room'); return put(...args); });
    const confirm = vi.fn(async (_request: unknown) => false), ended: string[] = [];
    const run = () => runListDevices(h, { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), offers, { messageOf: () => undefined, ended: (device) => void ended.push(device) });
    return { h, offers, at, confirm, ended, run };
  };

  it('is saved, by the message\'s id, before the question counts as answered', async () => {
    const k = kept();
    expect(await k.run()).toEqual({ status: 'done' });
    expect([k.at, k.offers.get(added)!.declined, k.ended, await readDeclinedHellos(k.h)]).toEqual([[false], true, [added], ['e1'.repeat(32)]]);
    // Another message of the same device isn't answered by it.
    k.offers.set(added, offer({ id: 'e2'.repeat(32) }));
    expect(hasDevicesToList(k.h.fathom().snapshot(), manager, new Set(), k.offers)).toBe(true);
  });
  it('also where the question came from the device\'s own facts while its message still waited', async () => {
    const h = host([added]), declined = new Set<string>();
    expect(await runListDevices(h, { confirm: async () => false, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, declined, new Map(), { messageOf: (device) => device === added ? said(7) : undefined, ended: () => undefined })).toEqual({ status: 'done' });
    expect([[...declined], await readDeclinedHellos(h)]).toEqual([[added], [said(7)]]);
  });
  it('that can\'t be saved leaves the question open and says so: it is asked once more, and answered when the save works', async () => {
    const k = kept(1);
    expect(await k.run()).toEqual({ status: 'done' });
    expect(k.confirm.mock.calls.map(([request]) => (request as { unsaved?: true }).unsaved)).toEqual([undefined, true]);
    expect([k.at, k.offers.get(added)!.declined, k.ended, await readDeclinedHellos(k.h)]).toEqual([[false, false], true, [added], ['e1'.repeat(32)]]);
  });
  it('and where it still can\'t, the flow stops and says why, with the question open and nothing listed', async () => {
    const k = kept(2); signed.calls = [];
    expect(await k.run()).toEqual({ status: 'refused', detail: 'answer-not-saved' });
    expect([k.confirm.mock.calls.length, k.offers.get(added)!.declined, k.ended, signed.calls]).toEqual([2, false, [], []]);
    expect(hasDevicesToList(k.h.fathom().snapshot(), manager, new Set(), k.offers)).toBe(true);
    // Asked afresh when the person tries again.
    await k.run();
    expect([k.confirm.mock.calls.length, (k.confirm.mock.calls[2]![0] as { unsaved?: true }).unsaved, k.offers.get(added)!.declined]).toEqual([3, undefined, true]);
  });
  it('is one of 64 at most, the oldest going first; what can\'t be read counts as none', async () => {
    const h = host();
    for (let n = 0; n <= DECLINED_HELLOS_MAX; n++) await runListDevices(h, { confirm: async () => false, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), new Map([[added, offer({ id: said(n) })]]));
    const ids = await readDeclinedHellos(h);
    expect([DECLINED_HELLOS_MAX, ids.length, ids[0], ids.at(-1)]).toEqual([64, 64, said(1), said(64)]);
    for (const bad of ['not json', '{"v":2,"ids":["' + said(1) + '"]}', '{"v":1,"ids":"x"}', '{"v":1,"ids":[3,"short"]}']) {
      const other = host(); await other.keyStore.put(DECLINED_HELLOS_NAME, new TextEncoder().encode(bad));
      expect(await readDeclinedHellos(other), bad).toEqual([]);
    }
    expect(await readDeclinedHellos(host())).toEqual([]);
  });
});

describe('the newest of a person\'s own new devices is asked about first (spec 02 §2)', () => {
  const [a, b, c, d] = [hex(3), hex(4), hex(5), hex(6)], salt = 'cd'.repeat(16), fact = (device: string): string => device.replace(/^../, 'fa');
  const batch = (at: number, id = at) => ({ id: id.toString(16).padStart(64, '0'), created_at: at });
  /** An offer of a device that bound itself, whose batch the identity signed at `at`. */
  const own = (device: string, at: number, person = member, id = at) => [device, offer({ device, person, evidence: { deviceFact: { id: fact(device) }, batch: batch(at, id) } as never })] as const;
  /** A binding held here; `signed`: when the identity signed the batch that covers it, and any later batch of that device's work. */
  const bound = (device: string, signed: number | null, o: { person?: string; selfBound?: boolean; later?: number } = {}) => {
    const covers = (at: number, factId: string) => ({ salt, hashes: [batchHash(salt, factId)], event: batch(at) });
    world.chains.set(device, [...(signed === null ? [] : [covers(signed, fact(device))]), ...(o.later ? [covers(o.later, 'ee'.repeat(32))] : [])]);
    (world.bindings ??= new Map()).set(device, { person: o.person ?? member, by: null, selfBound: o.selfBound ?? true, bindingFactId: fact(device) });
  };
  const reset = (): void => { world.bindings = undefined; world.chains.clear(); world.told.clear(); };
  const ports = (confirm: unknown) => ({ confirm, clock: { nowSeconds: () => 1 } }) as never;
  const run = (h: SessionHost, confirm: unknown, offers?: DeviceOffers, declined = new Set<string>()) => runListDevices(h, ports(confirm), new AbortController().signal, declined, offers);
  /** The devices asked about, in order, when each is answered with no. */
  const asked = async (offers: DeviceOffers = new Map()): Promise<string[]> => {
    const confirm = vi.fn(async (_c: { device: string }) => false);
    try { expect(await run(host(), confirm, offers)).toEqual({ status: 'done' }); return confirm.mock.calls.map(([q]) => q.device); } finally { reset(); }
  };

  it('of offers: the newest comes first, and after it the newest of the rest', async () => {
    expect(await asked(new Map([own(a, 100), own(b, 300), own(c, 200)]))).toEqual([b, c, a]);
  });
  it('of devices bound here: by the batch that covers the binding, so an old phone still in use doesn\'t look new', async () => {
    bound(a, 100, { later: 900 }); bound(b, 200);
    expect(await asked()).toEqual([b, a]);
  });
  it('of bound and offered ones together', async () => {
    bound(a, 100); expect(await asked(new Map([own(b, 200)]))).toEqual([b, a]);
    bound(a, 200); expect(await asked(new Map([own(b, 100)]))).toEqual([a, b]);
  });
  it('between persons nothing changes', async () => {
    bound(a, 100); bound(b, 200); bound(c, 300, { person: manager }); bound(d, 400, { person: manager });
    expect(await asked()).toEqual([b, a, d, c]);
    expect(await asked(new Map([own(a, 100), own(b, 50, manager), own(c, 200)]))).toEqual([c, a, b]);
  });
  it('one added by camera comes after them, whatever its key: it may have been added by one of them, and a yes to it first would undo that one\'s own binding', async () => {
    bound(a, 900, { selfBound: false }); bound(b, 100); bound(c, 200); bound(d, 1, { person: manager, selfBound: false });
    expect(await asked()).toEqual([c, b, a, d]);
    bound(a, 900, { selfBound: false }); bound(b, 100); expect(await asked()).toEqual([b, a]);
    // With none that bound itself nothing changes.
    bound(b, 100, { selfBound: false }); bound(a, 900, { selfBound: false }); expect(await asked()).toEqual([a, b]);
  });
  it('an open question about one added by camera is taken back once one that bound itself turns up', async () => {
    const offers: DeviceOffers = new Map(), h = host(), taken: string[] = []; signed.calls = []; bound(a, 900, { selfBound: false });
    const confirm = vi.fn((q: { device: string }, signal: AbortSignal) => confirm.mock.calls.length > 1 ? Promise.resolve(q.device === b)
      : new Promise<boolean>((r) => { signal.addEventListener('abort', () => { taken.push(q.device); r(false); }); }));
    try {
      const done = run(h, confirm, offers);
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      offers.set(...own(b, 200)); for (const fn of world.told) fn({});
      expect(await done).toEqual({ status: 'done' });
      expect([taken, confirm.mock.calls.map(([q]) => q.device), signed.calls.map((x) => x.device)]).toEqual([[a], [a, b, a], [b]]);
    } finally { reset(); }
  });
  it('at the same moment the higher batch id comes first, and one whose moment is unknown comes after', async () => {
    expect(await asked(new Map([own(a, 100, member, 1), own(b, 100, member, 2)]))).toEqual([b, a]);
    bound(a, null); bound(b, 1); expect(await asked()).toEqual([b, a]);
    bound(a, null); bound(b, null); expect(await asked()).toEqual([a, b]);
  });

  it('an open question is taken back once a newer one turns up: nothing is kept, and the older is asked about afterwards', async () => {
    const offers: DeviceOffers = new Map([own(a, 100)]), declined = new Set<string>(), h = host(), taken: string[] = []; signed.calls = [];
    const confirm = vi.fn((q: { device: string }, signal: AbortSignal) => confirm.mock.calls.length > 1 ? Promise.resolve(true)
      : new Promise<boolean>((r) => { signal.addEventListener('abort', () => { taken.push(q.device); r(false); }); }));
    try {
      const done = run(h, confirm, offers, declined);
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
      offers.set(...own(b, 200)); for (const fn of world.told) fn({});
      expect(await done).toEqual({ status: 'done' });
      expect([taken, confirm.mock.calls.map(([q]) => q.device), signed.calls.map((x) => x.device)]).toEqual([[a], [a, b, a], [b, a]]);
      expect([[...declined], await readDeclinedHellos(h), world.told.size]).toEqual([[], [], 0]);
    } finally { reset(); }
  });
  it.each([['yes', true], ['no', false]] as const)('a %s given as a newer one turns up isn\'t used for the older one', async (_name, answer) => {
    const offers: DeviceOffers = new Map([own(a, 100)]), h = host(); signed.calls = [];
    const confirm = vi.fn(async (_q: { device: string }) => { if (confirm.mock.calls.length > 1) return true; offers.set(...own(b, 200)); return answer; });
    try {
      await run(h, confirm, offers);
      expect([confirm.mock.calls.map(([q]) => q.device), signed.calls.map((x) => x.device), await readDeclinedHellos(h)]).toEqual([[a, b, a], [b, a], []]);
    } finally { reset(); }
  });
  it('after a no to the newest the older one is asked about, and the declined one takes nothing back', async () => {
    const offers: DeviceOffers = new Map([own(a, 100), own(b, 200)]), h = host(); signed.calls = [];
    const confirm = vi.fn(async (q: { device: string }, signal: AbortSignal) => { for (const fn of world.told) fn({}); expect(signal.aborted).toBe(false); return q.device === a; });
    try {
      expect(await run(h, confirm, offers)).toEqual({ status: 'done' });
      expect([confirm.mock.calls.map(([q]) => q.device), signed.calls.map((x) => x.device), offers.get(b)!.declined]).toEqual([[b, a], [a], true]);
    } finally { reset(); }
  });
  it('a yes signed before anything of the newer one is here stays signed, and the newer one is asked about after it', async () => {
    const offers: DeviceOffers = new Map([own(a, 100)]), h = host(), confirm = vi.fn(async (_q: { device: string }) => true); signed.calls = [];
    try {
      await run(h, confirm, offers); offers.set(...own(b, 200)); await run(h, confirm, offers);
      expect(signed.calls.map((x) => x.device)).toEqual([a, b]);
    } finally { reset(); }
  });
  it('a newest phone whose clock was behind comes after the older one', async () => {
    // `b` joined last, but its batch carries an earlier time.
    expect(await asked(new Map([own(a, 200), own(b, 100)]))).toEqual([a, b]);
  });
});

describe('until the messages have been read since the opening (spec 02 §2)', () => {
  it('a self-bound device is not there to be asked about; one added by camera is', () => {
    const list = (selfBound: boolean): boolean[] => {
      world.bindings = new Map([[added, { person: member, by: null, selfBound, bindingFactId: 'fa'.repeat(32) }]]);
      try { const snap = host().fathom().snapshot(); return [true, false].map((waiting) => hasDevicesToList(snap, manager, new Set(), undefined, waiting)); } finally { world.bindings = undefined; }
    };
    expect([list(true), list(false)]).toEqual([[false, true], [true, true]]);
  });
  it('nor is any other device of that person, and once they have been read the one that bound itself comes first; other people\'s devices don\'t wait', async () => {
    const [phone, laptop, tablet] = [hex(4), hex(3), hex(5)], bindings = (person: string) => new Map([[phone, { person: member, by: null, selfBound: true, bindingFactId: 'fa'.repeat(32) }],
      [laptop, { person: member, by: null, selfBound: false, bindingFactId: 'fb'.repeat(32) }], [tablet, { person, by: null, selfBound: false, bindingFactId: 'fc'.repeat(32) }]]);
    const asked = async (person: string, waiting: boolean): Promise<string[]> => {
      world.bindings = bindings(person); const confirm = vi.fn(async (_q: { device: string }) => false);
      try { await runListDevices(host(), { confirm, clock: { nowSeconds: () => 1 } } as never, new AbortController().signal, new Set(), undefined, undefined, () => waiting); return confirm.mock.calls.map(([q]) => q.device); } finally { world.bindings = undefined; }
    };
    expect([await asked(member, true), await asked(member, false)]).toEqual([[], [phone, laptop, tablet]]);
    expect(await asked(manager, true)).toEqual([tablet]);
  });
});
