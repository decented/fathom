import { describe, expect, it } from 'vitest';
import type { FamilyRecord, Snapshot, Storage } from '../core';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { syncAgain } from '../core';
import { readsIdentity, relaysToLookAt, storageView } from './storage';

const mum = '11'.repeat(32), dad = '22'.repeat(32), child = '33'.repeat(32);
function snapshot(storage: Storage, handoverTo: string | null = null): Snapshot {
  // Projection consumes an already-authenticated accepted record; signature/chain validation stays in core tests.
  const record = { eventId: 'aa'.repeat(32), storage, managing: mum, handoverTo, guardians: [{ pubkey: mum }, { pubkey: dad }], children: [{ pubkey: child }] } as FamilyRecord;
  return { records: [record], ledger: { record } } as unknown as Snapshot;
}
describe('read-only storage projection', () => {
  it('keeps mode 1 inert, including for the managing solo-adult representation', () => {
    const codec = { normalize() { throw Error('must not normalize mode 1'); } };
    expect(storageView(snapshot({ mode: 1 }), mum, codec)).toMatchObject({ mode: 1, canManage: true, changesAvailable: true, relays: [], media: [] });
  });
  it('requires accepted management and no handover, independently of any registry role', () => {
    const snap = snapshot({ mode: 1 });
    expect(storageView(snap, dad, browserEndpointCodec)).toMatchObject({ canManage: false, heldBy: 'another-managing-guardian' });
    expect(storageView(snap, child, browserEndpointCodec).canManage).toBe(false);
    expect(storageView(snap, dad, browserEndpointCodec).changesAvailable).toBe(false);
    expect(storageView(snapshot({ mode: 1 }, dad), mum, browserEndpointCodec).changesAvailable).toBe(false);
    expect(storageView(snapshot({ mode: 1 }, dad), mum, browserEndpointCodec)).toMatchObject({ canManage: false, heldBy: 'handover' });
  });
  it('shows canonical aliases once and retains meaningful relay paths/query bytes', () => {
    const p = storageView(snapshot({ mode: 2, relays: ['wss://EXAMPLE.com:443/', 'wss://example.com', 'wss://example.com/room?a=1&b=2', 'wss://example.com/room?b=2&a=1'], media: [] }), mum, browserEndpointCodec);
    expect(p.relays.map((value) => value.address)).toEqual(['wss://example.com', 'wss://example.com/room?a=1&b=2', 'wss://example.com/room?b=2&a=1']);
    expect(p.relays[0]!.aliases).toHaveLength(2);
    expect(p.relays.every((value) => value.connection === 'not-running')).toBe(true);
    expect(p.publicMediaConsent).toBe('unknown');
  });
  it('does not hide configured invalid addresses or media paths/credentials', () => {
    const p = storageView(snapshot({ mode: 2, relays: ['wss://user:secret@example.com'], media: ['https://media.example/path', 'https://media.example'] }), mum, browserEndpointCodec);
    expect(p.relays).toMatchObject([{ address: 'wss://user:secret@example.com', id: null, problem: 'invalid-address' }]);
    expect(p.media.filter((value) => value.problem === null).map((value) => value.address)).toEqual(['https://media.example']);
    expect(p.media.filter((value) => value.problem === 'invalid-address')).toHaveLength(1);
  });
  it('retains lists when a broken codec throws or omits an endpoint, without changing permissions', () => {
    const snap = snapshot({ mode: 2, relays: ['wss://one', 'wss://two'], media: ['https://one'] });
    for (const codec of [{ normalize() { throw Error('broken'); } }, { normalize() { return { mode: 2 as const, relays: [{ id: 'wss://one', url: 'wss://one', aliases: ['wss://one'] }], media: [], invalid: [] }; } }]) {
      const p = storageView(snap, mum, codec);
      expect(p.relays).toHaveLength(2); expect(p.media).toHaveLength(1);
      expect(p.relays.every((value) => value.problem === 'invalid-address')).toBe(true);
      expect(p.changesAvailable).toBe(true);
    }
  });
  it('shows a mode-3 backend as unsupported without applying the mode-2 codec', () => {
    const p = storageView(snapshot({ mode: 3, relay: 'wss://private.example', media: 'https://private.example', self: mum }), mum, { normalize() { throw Error('wrong codec'); } });
    expect(p.mode).toBe(3); expect(p.relays[0]).toMatchObject({ address: 'wss://private.example', connection: 'unsupported' });
    expect(p.media[0]!.address).toBe('https://private.example');
  });
  it('retains all sixteen configured endpoints without silent truncation', () => {
    const addresses = Array.from({ length: 16 }, (_, i) => 'wss://relay' + i + '.example');
    const p = storageView(snapshot({ mode: 2, relays: addresses, media: [] }), mum, browserEndpointCodec);
    expect(p.relays).toHaveLength(16);
    expect(new Set(p.relays.map((endpoint) => endpoint.address))).toEqual(new Set(addresses));
  });
});

describe('"Look for it now" (spec 05 §1 "Sync turned off, and on again")', () => {
  const on = (relay: string): Storage => ({ mode: 2, relays: [relay], media: [] }), off: Storage = { mode: 1 };
  const [phone, laptop, dads, sams] = ['a1', 'a2', 'b1', 'c1'].map((x) => x.repeat(32)) as [string, string, string, string];
  function family(storages: Storage[], devices: Record<string, string[]>, removed: string[] = []): Snapshot {
    const records = storages.map((storage, i) => ({ eventId: `${i}`.repeat(64), storage, managing: mum, handoverTo: null, guardians: [{ pubkey: mum }, { pubkey: dad }], children: [{ pubkey: child }], devices }) as unknown as FamilyRecord);
    return { records, ledger: { record: records.at(-1), devices: new Map(removed.map((device) => [device, { device, person: child, cut: 1, cuts: [] }])), identityCuts: () => [] } } as unknown as Snapshot;
  }
  const devices = { [mum]: [phone], [dad]: [dads], [child]: [sams] };
  it('names the relays of the last version with sync on, where the newest has it off', () => {
    const was = family([off, on('wss://one.example'), on('wss://two.example'), off, off], devices);
    expect(relaysToLookAt(was, dad, dads)).toEqual(['wss://two.example']);
    expect(relaysToLookAt(was, child, sams)).toEqual(['wss://two.example']);
    expect(relaysToLookAt(family([off, off], devices), dad, dads)).toEqual([]);
    expect(relaysToLookAt(family([on('wss://one.example'), off, on('wss://one.example')], devices), dad, dads)).toEqual([]);
  });
  it('is not for the managing guardian\'s only device, nor for one removed here', () => {
    const chain = [on('wss://one.example'), off];
    expect(relaysToLookAt(family(chain, devices), mum, phone)).toEqual([]);
    const two = family(chain, { ...devices, [mum]: [phone, laptop] });
    expect([relaysToLookAt(two, mum, phone).length, relaysToLookAt(two, mum, laptop).length]).toEqual([1, 1]);
    expect(relaysToLookAt(family(chain, devices, [sams]), child, sams)).toEqual([]);
  });
  it('reads the messages to the person only for an adult\'s device that the record does not list', () => {
    const was = family([on('wss://one.example'), off], devices);
    expect([readsIdentity(was, dad, dads), readsIdentity(was, dad, laptop), readsIdentity(was, child, laptop)]).toEqual([false, true, false]);
  });
  it('knows the version that turned sync on again, not the one that first turned it on', () => {
    const at = (...storages: Storage[]) => syncAgain(family(storages, devices).records), one = on('wss://one.example');
    expect([at(off, one), at(one, one), at(one, off), at(one, off, off, one, one), at(one, off, one, off, one)]).toEqual([null, null, null, '3'.repeat(64), '4'.repeat(64)]);
  });
});
