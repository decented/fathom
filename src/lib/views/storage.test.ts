import { describe, expect, it } from 'vitest';
import type { FamilyRecord, Snapshot, Storage } from '../core';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { storageView } from './storage';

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
