import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { fromHex } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { rootFingerprint } from '../keys/vault';
import { wireJson } from '../events/wire';
import { OpeningScope } from '../opening';
import { fixedClock, insecureSeededRng } from '../ports';
import { outboxKeyOf, type DeletedRow, type Store } from '../store/store';
import { captureDeviceSetupChain } from './device-setup-chain';
import { buildDeviceSetupDirectory, buildDeviceSetupRoot } from './device-setup-message';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged, inspectDeviceSetupSourceHeld } from './device-setup-source-held';
import { buildRecordWrap } from './record-wrap';

const NOW = 1800000000;
type Rows = Awaited<ReturnType<Store['readAll']>>;
function harness() {
  const f = makeFixtureFamily(), rng = insecureSeededRng('held-stage'), scope = new OpeningScope(), target = newDeviceKey(rng);
  try {
    const chain = captureDeviceSetupChain(f.recordEvents.map(wireJson), f.people.mum.pubkey, f.familyId, () => {});
    const root = fromHex(f.vaults.mum.root, 32);
    const args = { device: f.devices.mumPhone, rng, clock: fixedClock(NOW), scope, check: () => {} };
    let built;
    try { built = buildDeviceSetupRoot({ ...args, recipient: target.pubkey, vault: f.vaults.mum.vaultId, root, recipientBinding: 'aa'.repeat(32) }); }
    finally { root.fill(0); }
    const records = chain.events.map(event => ({ record: event.id, wire: buildRecordWrap({ ...args, record: event, recipient: target.pubkey }).wire }));
    const directory = buildDeviceSetupDirectory({ ...args, recipient: chain.pin.manager, member: f.people.mum.pubkey, add: target.pubkey });
    const bound = { deliveryChain: chain, inventory: { v: 1 as const, sourceBinding: 'bb'.repeat(32),
      roots: [{ vault: f.vaults.mum.vaultId, fp: rootFingerprint(f.vaults.mum.root), outgoing: { inner: built.inner.id, wire: built.wire } }] },
    directory: { v: 1 as const, records, hello: { inner: directory.inner.id, wire: directory.wire } } };
    const wires = [built.wire, ...records.map(row => row.wire), directory.wire];
    const events = wires.map(wire => { const event = JSON.parse(wire) as { id: string; pubkey: string }; return {
      id: event.id, wire, kind: 1059, author: event.pubkey, v: null, c: null, authored: false, storedAt: NOW }; });
    const rows: Rows = { events, parked: [], blobHashes: [], outbox: events.map(row => ({ id: outboxKeyOf({ type: 'event', ref: row.id }),
      type: 'event', ref: row.id, relays: {}, createdAt: NOW })) };
    const inspect = (input = rows, barriers: DeletedRow[] = [], bounds = [bound]) => inspectDeviceSetupSourceHeld({
      rows: captureDeviceSetupSourceHeld(input, () => {}, () => {}), bounds, barriers, check: () => {} });
    return { bound, rows, inspect };
  } finally { scope.cancel(); target.secretKey.fill(0); }
}

describe('actual blocked setup ciphertext ownership', () => {
  it('requires exact owned rows for every root, record and directory envelope before planning only their deletion', () => {
    const h = harness(), proof = h.inspect(), ids = h.rows.events.map(row => row.id);
    expect(proof.retirement(ids)).toEqual({ events: { del: ids }, outbox: { del: ids.map(ref => outboxKeyOf({ type: 'event', ref })) } });
    expect(() => proof.retirement(['cc'.repeat(32)])).toThrow(); expect(() => proof.retirement([ids[0]!, ids[0]!])).toThrow();
    expect(() => proof.assertUnused(ids[0]!)).toThrow(); expect(() => proof.assertUnused('cc'.repeat(32))).not.toThrow();
    expect(() => proof.assertUnused('cc'.repeat(32))).toThrow();
  });

  it.each(['missing-event', 'missing-queue', 'changed-wire', 'authored', 'imported', 'truthy-imported', 'null-imported', 'moved', 'receipt', 'needs', 'unknown-queue', 'timestamp'] as const)('holds %s evidence without a retirement proposal', change => {
    const h = harness(), rows = structuredClone(h.rows), first = rows.events[0]!;
    if (change === 'missing-event') rows.events.shift();
    if (change === 'missing-queue') rows.outbox.shift();
    if (change === 'changed-wire') first.wire += ' ';
    if (change === 'authored') first.authored = true;
    if (change === 'imported') first.imported = true;
    if (change === 'truthy-imported') Object.assign(first, { imported: 'true' });
    if (change === 'null-imported') Object.assign(first, { imported: null });
    if (change === 'moved') rows.parked.push({ id: first.id, wire: first.wire, author: first.author, reason: 'held', since: NOW, nextRetry: null });
    if (change === 'receipt') rows.outbox[0]!.relays['wss://relay.example'] = { state: 'ok', attempts: 1, nextAt: null };
    if (change === 'needs') rows.outbox[0]!.needs = [];
    if (change === 'unknown-queue') Object.assign(rows.outbox[0]!, { future: true });
    if (change === 'timestamp') rows.outbox[0]!.createdAt++;
    expect(() => h.inspect(rows)).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  it('honors event barriers for outer and retained record IDs while allowing equal-hash blob barriers', () => {
    const h = harness(), id = h.rows.events[0]!.id;
    const barrier = { id, type: 'event' as const, author: null, c: null, at: NOW };
    expect(() => h.inspect(h.rows, [barrier])).toThrow();
    expect(() => h.inspect(h.rows, [{ ...barrier, id: h.bound.deliveryChain.pin.head }])).toThrow();
    expect(() => h.inspect(h.rows, [{ ...barrier, type: 'blob' }])).not.toThrow();
  });

  it('refuses duplicate rows, duplicate cross-journal provenance and caller copies masquerading as captures', () => {
    const h = harness(); expect(() => h.inspect({ ...h.rows, events: [...h.rows.events, h.rows.events[0]!] })).toThrow();
    expect(() => h.inspect(h.rows, [], [h.bound, h.bound])).toThrow();
    expect(() => inspectDeviceSetupSourceHeld({ rows: h.rows, bounds: [h.bound], barriers: [], check: () => {} })).toThrow();
  });

  it('owns rows and queue metadata without invoking source accessors or following growing arrays', () => {
    const h = harness(), getter = vi.fn(() => h.rows.events[0]!.wire), rows = structuredClone(h.rows);
    Object.defineProperty(rows.events[0], 'wire', { get: getter });
    expect(() => captureDeviceSetupSourceHeld(rows, () => {}, () => {})).toThrow(); expect(getter).not.toHaveBeenCalled();
    const owned = captureDeviceSetupSourceHeld(h.rows, () => {}, () => {});
    h.rows.events[0]!.wire += ' '; h.rows.outbox[0]!.relays['wss://changed'] = { state: 'ok', attempts: 1, nextAt: null };
    expect(() => inspectDeviceSetupSourceHeld({ rows: owned, bounds: [h.bound], barriers: [], check: () => {} })).not.toThrow();
    const growing = structuredClone(h.rows); let calls = 0;
    expect(() => captureDeviceSetupSourceHeld(growing, () => { if (++calls > 100) throw Error('unbounded'); growing.events.push(growing.events[0]!); }, () => {})).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
    expect(calls).toBeLessThan(100);
  });

  it('keeps the complete held wire budget separate from opened setup metadata', () => {
    const f = makeFixtureFamily(), events: Rows['events'] = [];
    for (let index = 0; index < 96; index++) {
      const event = f.signAs('mum', { kind: 1, created_at: NOW, tags: [], content: index + ':' + 'x'.repeat(100000) });
      events.push({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: null, c: null, authored: true, storedAt: NOW });
    }
    const charge = vi.fn(), owned = captureDeviceSetupSourceHeld({ events, parked: [], outbox: [], blobHashes: [] }, () => {}, charge);
    expect(owned.events.reduce((bytes, row) => bytes + row.wire.length, 0)).toBeGreaterThan(8 * 1024 * 1024);
    expect(owned.events).toHaveLength(96); expect(charge).not.toHaveBeenCalled();
  });

  it('pins the combined event and parked occurrence count before either traversal', () => {
    const h = harness(), first = h.rows.events[0]!, rows: Rows = { events: [first], parked: [], outbox: [], blobHashes: [] };
    let calls = 0, injected = false;
    const check = () => {
      if (++calls !== 20) return; injected = true;
      for (let index = 0; index < 16384; index++) rows.parked.push({ id: index.toString(16).padStart(64, '0'), wire: first.wire,
        author: first.author, reason: 'held', since: NOW, nextRetry: null });
    };
    expect(() => captureDeviceSetupSourceHeld(rows, check, () => {})).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
    expect(injected).toBe(true); expect(calls).toBeLessThan(100);
  });

  it('pins the bound-journal count before scanning barriers', () => {
    const h = harness(), rows = captureDeviceSetupSourceHeld(h.rows, () => {}, () => {});
    const empty = { ...h.bound, inventory: { ...h.bound.inventory, roots: [] }, directory: null };
    const bounds = Array.from({ length: 64 }, () => empty); let calls = 0;
    const barriers: DeletedRow[] = [{ id: 'cc'.repeat(32), type: 'blob', author: null, c: null, at: NOW }];
    const check = () => { if (++calls === 2) bounds.push(empty); };
    expect(() => inspectDeviceSetupSourceHeld({ rows, bounds, barriers, check })).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
    expect(bounds).toHaveLength(65);
  });

  it('owns and freezes typed barriers and rejects accessor fields before closing an unchanged proof view', () => {
    const h = harness(), before = captureDeviceSetupSourceHeld(h.rows, () => {}, () => {}), after = captureDeviceSetupSourceHeld(h.rows, () => {}, () => {});
    const raw: DeletedRow[] = [{ id: 'cc'.repeat(32), type: 'event', author: null, c: null, at: NOW }];
    const barriers = captureDeviceSetupSourceBarriers(raw, () => {}); raw[0]!.id = 'dd'.repeat(32);
    expect(barriers[0]!.id).toBe('cc'.repeat(32)); expect(Object.isFrozen(barriers[0])).toBe(true);
    expect(deviceSetupSourceHeldUnchanged(before, after, barriers, captureDeviceSetupSourceBarriers(raw, () => {}), () => {})).toBe(false);
    const getter = vi.fn(() => 'cc'.repeat(32)); Object.defineProperty(raw[0], 'id', { get: getter });
    expect(() => captureDeviceSetupSourceBarriers(raw, () => {})).toThrow(); expect(getter).not.toHaveBeenCalled();
  });
});
