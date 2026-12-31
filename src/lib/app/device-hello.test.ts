import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { wireJson } from '../core/events/wire';
import { buildBatchTemplate } from '../core/batches/batch';
import type { VerifiedEvent } from '../core/events/event';
import { memoryKeyStore } from '../core/ports';
import type { Fathom } from '../core';
import type { SessionHost } from './runtime-ports';

import { listHelloDevice, readDevicesHello } from './device-hello';
import type { DeviceOffers } from './list-device';

const hex = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
const senderKey = generateSecretKey(), sender = getPublicKey(senderKey);
const member = hex(1), manager = hex(2), added = hex(3);
function inner(content: unknown, key = senderKey, tags: string[][] = [['p', manager]]): string {
  return wireJson(finalizeEvent({ kind: 4467, created_at: 1_700_000_000, tags, content: JSON.stringify(content) }, key));
}

describe('readDevicesHello', () => {
  it('reads a devices hello signed by its sender', () => {
    expect(readDevicesHello(inner({ kind: 'devices', member, add: [added] }), sender)).toMatchObject({ sender, member, add: added, id: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
  it('refuses anything else', () => {
    expect(readDevicesHello(inner({ kind: 'devices', member, add: [added] }), hex(9)), 'another sender').toBeNull();
    expect(readDevicesHello(inner({ kind: 'devices', member, add: [added, hex(4)] }), sender), 'two keys').toBeNull();
    expect(readDevicesHello(inner({ kind: 'devices', member, add: [sender] }), sender), 'itself').toBeNull();
    expect(readDevicesHello(inner({ kind: 'devices', member, add: [added], extra: 1 }), sender), 'an unknown field').toBeNull();
    expect(readDevicesHello(inner({ kind: 'guardian', member, add: [added] }), sender), 'a guardian hello').toBeNull();
    expect(readDevicesHello(inner({ kind: 'devices', member, add: [added] }, senderKey, []), sender), 'no p tag').toBeNull();
    expect(readDevicesHello('{"kind":4467}', sender), 'unsigned').toBeNull();
  });
});

// A self-binding device (spec 02 §2): its own `device` fact, and the identity batch covering it.
const identityKey = generateSecretKey(), identity = getPublicKey(identityKey);
const fact = finalizeEvent({ kind: 4460, created_at: 1_700_000_000, tags: [['v', 'cd'.repeat(16)]], content: 'sealed' }, senderKey);
const batchOf = (factId: string, key = identityKey, device = sender) => finalizeEvent(buildBatchTemplate({ device, n: 1, prev: null, range: [1, 1], factIds: [factId], saltHex: 'ee'.repeat(16), createdAt: 1_700_000_000 }), key);
const selfHello = (overrides: Record<string, unknown> = {}) => inner({ kind: 'devices', member: identity, add: [sender], device_fact: fact, batch: batchOf(fact.id), ...overrides });

describe('readDevicesHello, self-binding (spec 06 §5 (d))', () => {
  it('reads the device fact and the batch covering it', () => {
    const read = readDevicesHello(selfHello(), sender);
    expect(read).toMatchObject({ sender, member: identity, add: sender });
    expect(read?.selfBinding?.deviceFact.id).toBe(fact.id);
    expect(read?.selfBinding?.batch.pubkey).toBe(identity);
  });
  it('refuses a batch that does not cover the fact, a fact from another key, a batch for another device, or another device added', () => {
    expect(readDevicesHello(selfHello({ batch: batchOf('ab'.repeat(32)) }), sender), 'not covered').toBeNull();
    const other = finalizeEvent({ kind: 4460, created_at: 1_700_000_000, tags: [], content: 'x' }, generateSecretKey());
    expect(readDevicesHello(selfHello({ device_fact: other, batch: batchOf(other.id) }), sender), 'fact from another key').toBeNull();
    expect(readDevicesHello(selfHello({ batch: batchOf(fact.id, identityKey, added) }), sender), 'batch for another device').toBeNull();
    expect(readDevicesHello(selfHello({ add: [added] }), sender), 'another device').toBeNull();
    expect(readDevicesHello(selfHello({ batch: undefined }), sender), 'no batch').toBeNull();
  });
});

const offered = () => {};
const ports = { onError: () => {} };

describe('listHelloDevice, self-binding', () => {
  function selfHost(options: { listed?: string[]; earlier?: string[]; cut?: boolean | string[]; bound?: string } = {}): SessionHost {
    const record = { eventId: 'record', version: 3, managing: manager, handoverTo: null, guardians: [{ pubkey: manager, name: 'Mum' }, { pubkey: identity, name: 'Dad' }], children: [],
      vaults: [{ pubkey: identity, vaultId: 'ab'.repeat(16) }], devices: { [identity]: options.listed ?? [] } };
    const earlier = { devices: { [identity]: options.earlier ?? [] } };
    const devices = new Map(options.bound ? [[sender, { person: options.bound, by: null }]] : []);
    const cuts = (device: string) => Array.isArray(options.cut) ? (options.cut.includes(device) ? ['1:x'] : []) : options.cut ? ['1:x'] : [];
    const fathom = { writable: true, snapshot: () => ({ records: [earlier, { eventId: 'next-record', devices: {} }, record], ledger: { devices, conflicts: new Set(), identityCuts: cuts } }) };
    return { profile: { person: manager }, fathom: () => fathom as unknown as Fathom, keyStore: memoryKeyStore() } as unknown as SessionHost;
  }
  const hello = (batchKey = identityKey) => readDevicesHello(selfHello({ batch: batchOf(fact.id, batchKey) }), sender)!;
  const run = (h: SessionHost, offers: DeviceOffers = new Map(), batchKey = identityKey) => listHelloDevice(h, ports.onError, new AbortController().signal, hello(batchKey), offers, offered);

  it('offers a first device from the hello\'s own evidence, before its binding can be read here, and signs nothing', async () => {
    const offers: DeviceOffers = new Map(), seen = vi.fn(), one = hello();
    expect(await listHelloDevice(selfHost(), ports.onError, new AbortController().signal, one, offers, seen)).toEqual({ status: 'waiting' });
    expect(offers.get(sender)).toMatchObject({ person: identity, name: 'Dad', device: sender, declined: false, id: one.id });
    expect(seen).toHaveBeenCalledTimes(1);
    // The same hello again is the same offer: not shown twice, and it still waits for the person.
    expect(await listHelloDevice(selfHost(), ports.onError, new AbortController().signal, one, offers, seen)).toEqual({ status: 'waiting' });
    expect(seen).toHaveBeenCalledTimes(1);
  });
  it('offers a recovering device once every listed device was removed by the identity, and names the removals as what it waits on while nothing here binds it, so that its facts are fetched meanwhile', async () => {
    const offers: DeviceOffers = new Map(), gone = { listed: [hex(5)], cut: [hex(5)] }, asked = { status: 'waiting', on: { on: 'removals', member: identity } }, one = hello();
    const read = (h: SessionHost) => listHelloDevice(h, ports.onError, new AbortController().signal, one, offers, offered);
    expect(await read(selfHost(gone))).toEqual(asked);
    expect(offers.has(sender)).toBe(true);
    // The same hello, read again while the person hasn't answered.
    expect(await read(selfHost(gone))).toEqual(asked);
    // Once it is bound here the question comes from that, and there is nothing to fetch for.
    expect(await read(selfHost({ ...gone, bound: identity }))).toEqual({ status: 'waiting' });
    offers.get(sender)!.declined = true;
    expect(await read(selfHost(gone))).toEqual({ status: 'done' });
  });
  it('waits while an old device\'s identity removal has not reached this device, then offers once it has (knowledge not yet held is not a refusal)', async () => {
    const offers: DeviceOffers = new Map();
    // It waits on the member's identity removals, not on the record: they arrive as facts, and the inbox judges it again once one does (05 §6).
    expect(await run(selfHost({ listed: [hex(5), hex(6)], cut: [hex(5)] }), offers)).toEqual({ status: 'waiting', on: { on: 'removals', member: identity } });
    expect(offers.size).toBe(0);
    expect(await run(selfHost({ listed: [hex(5), hex(6)], cut: [hex(5), hex(6)] }), offers)).toEqual({ status: 'waiting', on: { on: 'removals', member: identity } });
    expect(offers.has(sender)).toBe(true);
  });
  it('settles without an offer: a batch not signed by the member, a device listed before, a device bound to someone else, a device the identity removed', async () => {
    const offers: DeviceOffers = new Map();
    expect(await run(selfHost(), offers, generateSecretKey())).toEqual({ status: 'done' });
    expect(await run(selfHost({ earlier: [hex(5)] }), offers)).toEqual({ status: 'done' });
    expect(await run(selfHost({ bound: hex(6) }), offers)).toEqual({ status: 'done' });
    expect(await run(selfHost({ cut: [sender] }), offers)).toEqual({ status: 'done' });
    expect(offers.size).toBe(0);
  });
  it('an offer made earlier is dropped when the hello settles: the identity then removed the device, or its binding went to someone else', async () => {
    for (const later of [{ cut: [sender] }, { bound: hex(6) }]) {
      const offers: DeviceOffers = new Map(), one = hello(), signal = new AbortController().signal;
      expect(await listHelloDevice(selfHost(), ports.onError, signal, one, offers, offered)).toEqual({ status: 'waiting' });
      expect(offers.has(sender)).toBe(true);
      expect(await listHelloDevice(selfHost(later), ports.onError, signal, one, offers, offered)).toEqual({ status: 'done' });
      expect(offers.size).toBe(0);
    }
  });
  it('a declined offer settles that hello; a new hello from the device is offered again', async () => {
    const offers: DeviceOffers = new Map(), again = hello(), signal = new AbortController().signal;
    await listHelloDevice(selfHost(), ports.onError, signal, again, offers, offered);
    offers.get(sender)!.declined = true;
    expect(await listHelloDevice(selfHost(), ports.onError, signal, again, offers, offered)).toEqual({ status: 'done' });
    expect(offers.get(sender)!.declined).toBe(true);
    const next = finalizeEvent({ kind: 4467, created_at: 1_700_000_001, tags: [['p', manager]], content: JSON.stringify({ kind: 'devices', member: identity, add: [sender], device_fact: fact, batch: batchOf(fact.id) }) }, senderKey);
    const fresh = readDevicesHello(wireJson(next), sender)!;
    expect(fresh.id).not.toBe(again.id);
    expect(await listHelloDevice(selfHost(), ports.onError, new AbortController().signal, fresh, offers, offered)).toEqual({ status: 'waiting' });
    expect(offers.get(sender)).toMatchObject({ id: fresh.id, declined: false });
  });
});

describe('listHelloDevice', () => {
  type Binding = { person: string; by: 'identity' | 'device' | null };
  function host(options: { managing?: string; listed?: string[]; bindings?: Record<string, Binding>; accepted?: boolean; cut?: string[]; conflicts?: string[]; writable?: boolean } = {}): SessionHost {
    const record = { eventId: 'record', version: 3, managing: options.managing ?? manager, handoverTo: null, guardians: [{ pubkey: member, name: 'Mum' }], children: [],
      vaults: [{ pubkey: member, vaultId: 'ab'.repeat(16) }],
      devices: { [member]: options.listed ?? [sender] } };
    const bindings = new Map(Object.entries(options.bindings ?? { [sender]: { person: member, by: null }, [added]: { person: member, by: null } }));
    const fathom = { writable: options.writable ?? true, snapshot: () => ({ records: [...(options.accepted === false ? [] : [{ eventId: 'next-record' }]), record], ledger: { devices: bindings, conflicts: new Set(options.conflicts ?? []), identityCuts: (device: string) => options.cut?.includes(device) ? ['1:x'] : [] } }) };
    return { profile: { person: manager }, fathom: () => fathom as unknown as Fathom, keyStore: memoryKeyStore() } as unknown as SessionHost;
  }
  const hello = { id: 'ee'.repeat(32), sender, member, add: added };
  const run = (h: SessionHost, offers: DeviceOffers = new Map()) => listHelloDevice(h, ports.onError, new AbortController().signal, hello, offers, offered);

  it('offers the new device when the sender and the new device are both bound to the member (spec 02 §2: the person confirms in Fathom; nothing is signed here)', async () => {
    const offers: DeviceOffers = new Map();
    expect(await run(host(), offers)).toEqual({ status: 'waiting' });
    expect(offers.get(added)).toMatchObject({ person: member, name: 'Mum', device: added, declined: false, id: hello.id });
  });
  it('waits on the binding it lacks: the sender first, then the new device', async () => {
    const offers: DeviceOffers = new Map();
    expect(await run(host({ bindings: { [added]: { person: member, by: null } } }), offers)).toEqual({ status: 'waiting', on: { on: 'sender', device: sender, vaultId: 'ab'.repeat(16) } });
    expect(await run(host({ bindings: { [sender]: { person: member, by: null } } }), offers)).toEqual({ status: 'waiting', on: { on: 'sender', device: added, vaultId: 'ab'.repeat(16) } });
    expect(offers.size).toBe(0);
  });
  it('settles without an offer: not managing, already listed, bound to someone else, removed (bound or not yet known)', async () => {
    const offers: DeviceOffers = new Map();
    expect(await run(host({ managing: hex(7) }), offers)).toEqual({ status: 'done' });
    expect(await run(host({ listed: [sender, added] }), offers)).toEqual({ status: 'done' });
    expect(await run(host({ bindings: { [sender]: { person: member, by: null }, [added]: { person: hex(8), by: null } } }), offers)).toEqual({ status: 'done' });
    expect(await run(host({ bindings: { [sender]: { person: member, by: 'identity' }, [added]: { person: member, by: null } } }), offers)).toEqual({ status: 'done' });
    expect(await run(host({ bindings: { [sender]: { person: member, by: null } }, cut: [added] }), offers)).toEqual({ status: 'done' });
    expect(offers.size).toBe(0);
  });
  it('an offer the record has since listed is dropped, and a read-only session waits', async () => {
    const offers: DeviceOffers = new Map([[added, { id: hello.id, person: member, name: 'Mum', device: added, declined: false }]]);
    expect(await run(host({ listed: [sender, added] }), offers)).toEqual({ status: 'done' });
    expect(offers.size).toBe(0);
    expect(await run(host({ writable: false }))).toEqual({ status: 'waiting' });
  });
  it('an offer the hello made does not outlive the hello: the identity removed the device, a binding became contested or went to someone else, the device was listed', async () => {
    const mine = () => new Map([[added, { id: hello.id, person: member, name: 'Mum', device: added, declined: false }]]) as DeviceOffers;
    for (const [what, world] of [
      ['removed by the identity', host({ cut: [added] })],
      ['the new device contested', host({ conflicts: [added] })],
      ['the sender contested', host({ conflicts: [sender] })],
      ['the new device bound to someone else', host({ bindings: { [sender]: { person: member, by: null }, [added]: { person: hex(8), by: null } } })],
      ['the new device removed', host({ bindings: { [sender]: { person: member, by: null }, [added]: { person: member, by: 'identity' } } })],
      ['not managing', host({ managing: hex(7) })],
      ['listed', host({ listed: [sender, added] })],
    ] as const) {
      const offers = mine();
      expect(await run(world, offers), what).toEqual({ status: 'done' });
      expect(offers.size, what).toBe(0);
    }
  });
  it('settling a hello keeps the person\'s decline of it, and leaves another hello\'s offer to that hello', async () => {
    const declined = new Map([[added, { id: hello.id, person: member, name: 'Mum', device: added, declined: true }]]) as DeviceOffers;
    expect(await run(host({ cut: [added] }), declined)).toEqual({ status: 'done' });
    expect(declined.get(added)).toMatchObject({ id: hello.id, declined: true });
    const other = new Map([[added, { id: 'ff'.repeat(32), person: member, name: 'Mum', device: added, declined: false }]]) as DeviceOffers;
    expect(await run(host({ cut: [added] }), other)).toEqual({ status: 'done' });
    expect(other.get(added)?.id).toBe('ff'.repeat(32));
  });
});
