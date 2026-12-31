import { DEVICE_SETUP_IMAGE_LIMITS } from '../core/sync/device-setup-store';
import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { fromHex, toHex } from '../core/bytes';
import { newDeviceKey, readFactTags } from '../core/events/fact-event';
import { wireJson } from '../core/events/wire';
import type { VerifiedEvent } from '../core/events/event';
import { rootFingerprint } from '../core/keys/vault';
import { OpeningScope } from '../core/opening';
import type { KeyStore } from '../core/ports';
import { buildDeviceSetupRoot } from '../core/sync/device-setup-message';
import { buildRecordWrap } from '../core/sync/record-wrap';
import { readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { withDeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { withDeviceSetupRemovalRows, type DeviceSetupRemovalRows } from './device-setup-removal-rows';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
async function harness() {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanups.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  const source: KeyStore = { get: name => target.keys.get(name), put: async () => { throw Error('unexpected key put'); }, delete: async () => { throw Error('unexpected key delete'); } };
  const expected = { profile: target.row.id, reservation: target.row.deviceSetup!, person: target.row.person, device: target.row.device };
  const names = ['device', 'signer', 'meta', DEVICE_SETUP_TARGET_BOOTSTRAP_KEY].sort();
  const scope = new OpeningScope(); cleanups.push(() => scope.cancel());
  async function run<T>(work: (rows: DeviceSetupRemovalRows) => Promise<T>, options: { check?(): void; charge?(bytes: number): void; visit?(): Promise<void>; reserveBytes?: number; reserveReads?: number } = {}) {
    const check = options.check ?? (() => {}), image = await readDeviceSetupRemovalImage({ factory: h.factory, device: target.device.pubkey, check });
    return withDeviceSetupRemovalCapture({ image, source, names, expected, check, async work(capture) {
      if (options.reserveBytes) capture.charge(options.reserveBytes);
      for (let index = 0; index < (options.reserveReads ?? 0); index++) await capture.visit();
      return withDeviceSetupRemovalRows({ capture: { ...capture, charge: options.charge ?? capture.charge, visit: options.visit ?? capture.visit }, work });
    } });
  }
  async function append(event: VerifiedEvent, overrides: Record<string, unknown> = {}, parked = false) {
    const tags = event.kind === 4460 ? readFactTags(event) : null, wire = wireJson(event), now = h.clock.nowSeconds();
    if (parked) await target.store.commit({ parked: { put: [{ id: event.id, wire, author: event.pubkey, reason: 'waiting', since: now, nextRetry: null, ...overrides }] } });
    else await target.store.commit({ events: { put: [{ id: event.id, wire, author: event.pubkey, kind: event.kind, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, storedAt: now, ...overrides }] } });
  }
  const root = fromHex('41'.repeat(32), 32), vault = '52'.repeat(16), recipientBinding = '63'.repeat(32); cleanups.push(() => { root.fill(0); });
  function delivery(options: Partial<{ binding: string; root: Uint8Array; vault: string }> = {}) {
    return buildDeviceSetupRoot({ device: h.s.fx.devices.mumPhone, recipient: target.device.pubkey, root: options.root ?? root, vault: options.vault ?? vault,
      recipientBinding: options.binding ?? recipientBinding, rng: h.ports.rng, clock: h.clock, scope, check() {} });
  }
  return { h, target, source, expected, names, run, append, root, vault, recipientBinding, delivery, scope };
}

it('classifies the genuine initial pending hello and every physical metadata cell without ownership credit', async () => {
  const h = await harness(), visit = vi.fn(async () => {}), charge = vi.fn();
  await h.run(async rows => { expect(rows.hello).toBe(true); expect(rows.facts).toEqual([]); expect(rows.records).toEqual([]); expect(rows.roots).toEqual([]); expect(rows.barriers).toEqual([]); }, { visit, charge });
  expect(visit.mock.calls.length).toBeGreaterThanOrEqual(4); expect(charge).toHaveBeenCalled();
});
it('classifies real incoming source facts, bare family records and signed record carriers with immutable rows', async () => {
  const h = await harness(), fact = h.h.s.events[0]!, record = h.h.s.fx.recordEvents[0]!;
  await h.append(fact); await h.append(record);
  const wrapped = buildRecordWrap({ record, device: h.h.s.fx.devices.mumPhone, recipient: h.target.device.pubkey, rng: h.h.ports.rng, clock: h.h.clock, scope: h.scope });
  await h.append(wrapped.event, {}, true);
  await h.run(async rows => {
    expect(rows.facts).toEqual([fact]); expect(rows.records).toEqual([record]); expect(rows.hello).toBe(true);
    expect(Object.isFrozen(rows.facts[0])).toBe(true); expect(Object.isFrozen(rows.facts[0]!.tags)).toBe(true); expect(Object.isFrozen(rows.records)).toBe(true);
  });
});
it('opens actual root carriers once and lends distinct owned copies through the whole-image callback', async () => {
  const h = await harness(), delivery = h.delivery(); await h.append(delivery.event);
  let borrowed!: Uint8Array, saved!: DeviceSetupRemovalRows;
  await h.run(async rows => {
    saved = rows; expect(rows.roots).toHaveLength(1); const value = rows.roots[0]!; borrowed = value.bytes;
    expect(value.vault).toBe(h.vault); expect(value.fp).toBe(rootFingerprint(toHex(h.root))); expect(value.recipientBinding).toBe(h.recipientBinding);
    expect(value.carriers).toEqual([delivery.event.id]); expect(borrowed).toEqual(h.root); expect(borrowed).not.toBe(h.root); rows.check();
  });
  expect(borrowed).toEqual(new Uint8Array(32)); expect(() => saved.check()).toThrow(); expect(h.root.some(byte => byte !== 0)).toBe(true);
});
it('deduplicates the same signed physical carrier across events and parked without dropping visits', async () => {
  const h = await harness(), delivery = h.delivery(); await h.append(delivery.event); await h.append(delivery.event, {}, true);
  const visit = vi.fn(async () => {});
  await h.run(async rows => { expect(rows.roots).toHaveLength(1); expect(rows.roots[0]!.carriers).toEqual([delivery.event.id]); }, { visit });
  expect(visit.mock.calls.length).toBeGreaterThanOrEqual(6);
});
it('retains distinct valid rewrap carrier identities for the same root', async () => {
  const h = await harness(), a = h.delivery(), b = h.delivery(); expect(a.event.id).not.toBe(b.event.id); await h.append(a.event); await h.append(b.event);
  await h.run(async rows => { expect(rows.roots).toHaveLength(1); expect(rows.roots[0]!.carriers).toEqual([a.event.id, b.event.id].sort()); });
});
it('retains every typed barrier as unproved negative knowledge for the later ownership audit', async () => {
  const h = await harness(), cause = h.h.s.events[0]!.id;
  const event = { type: 'event' as const, id: 'a7'.repeat(32), author: h.h.s.fx.devices.mumPhone.pubkey, c: 2, l: '3', cause, at: h.h.clock.nowSeconds() };
  const blob = { type: 'blob' as const, id: 'b8'.repeat(32), author: null, c: null, at: h.h.clock.nowSeconds() };
  await h.target.store.commit({ deleted: { put: [event, blob] } });
  await h.run(async rows => {
    expect(rows.barriers).toHaveLength(2); expect(rows.barriers).toContainEqual(event); expect(rows.barriers).toContainEqual(blob);
    expect(Object.isFrozen(rows.barriers)).toBe(true); for (const row of rows.barriers) expect(Object.isFrozen(row)).toBe(true);
  });
});
it('holds inconsistent recipient-binding pointers across genuine root deliveries', async () => {
  const h = await harness(); await h.append(h.delivery().event); await h.append(h.delivery({ binding: '74'.repeat(32), vault: '85'.repeat(16) }).event);
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'recipient-mismatch' }); expect(work).not.toHaveBeenCalled();
});
it.each(['author', 'kind', 'tier', 'counter', 'wire', 'signature'] as const)('holds a genuine native row with mismatched signed %s', async which => {
  const h = await harness(), fact = h.h.s.events[0]!;
  const overrides = which === 'author' ? { author: h.target.device.pubkey } : which === 'kind' ? { kind: 4464 }
    : which === 'tier' ? { v: '00'.repeat(16) } : which === 'counter' ? { c: 700 }
    : which === 'wire' ? { wire: wireJson(fact) + ' ' } : { wire: wireJson({ ...fact, sig: '00'.repeat(64) }) };
  await h.append(fact, overrides); const work = vi.fn(async () => {});
  await expect(h.run(work)).rejects.toMatchObject({ reason: 'invalid-image' }); expect(work).not.toHaveBeenCalled();
});
it('holds an unsupported signed physical event instead of silently omitting it', async () => {
  const h = await harness(), event = h.h.s.fx.signAs('mum', { kind: 1, created_at: h.h.clock.nowSeconds(), tags: [], content: 'unknown' }); await h.append(event);
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'unknown-row' }); expect(work).not.toHaveBeenCalled();
});
it('holds an outbox row that refers to an incoming fact instead of the original hello', async () => {
  const h = await harness(), fact = h.h.s.events[0]!; await h.append(fact);
  const existing = (await h.target.store.readAll()).outbox[0]!;
  await h.target.store.commit({ outbox: { del: [existing.id], put: [{ ...existing, id: 'event:' + fact.id, ref: fact.id }] } });
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'unknown-row' }); expect(work).not.toHaveBeenCalled();
});
it('holds a valid record for a different family', async () => {
  const h = await harness(), original = h.h.s.fx.recordEvents[0]!, body = { ...JSON.parse(original.content), family_id: '00'.repeat(16) };
  const event = h.h.s.fx.signAs('mum', { kind: 4464, created_at: h.h.clock.nowSeconds(), tags: [], content: JSON.stringify(body) }); await h.append(event);
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'foreign-family' }); expect(work).not.toHaveBeenCalled();
});
it('holds a valid incoming envelope addressed to a sibling device', async () => {
  const h = await harness(), other = newDeviceKey(h.h.ports.rng); cleanups.push(() => { other.secretKey.fill(0); });
  const event = buildDeviceSetupRoot({ device: h.h.s.fx.devices.mumPhone, recipient: other.pubkey, root: h.root, vault: h.vault, recipientBinding: h.recipientBinding,
    rng: h.h.ports.rng, clock: h.h.clock, scope: h.scope, check() {} }).event; await h.append(event);
  const work = vi.fn(async () => {}); await expect(h.run(work)).rejects.toMatchObject({ reason: 'invalid-envelope' }); expect(work).not.toHaveBeenCalled();
});
it.each([false, 0, '', undefined])('preserves first falsy shared physical visit failure %s', async failure => {
  const h = await harness(), work = vi.fn(async () => {}); await expect(h.run(work, { visit: async () => { throw failure; } })).rejects.toBe(failure); expect(work).not.toHaveBeenCalled();
});
it.each([false, 0, '', undefined])('preserves first falsy shared physical byte failure %s', async failure => {
  const h = await harness(), work = vi.fn(async () => {}); await expect(h.run(work, { charge() { throw failure; } })).rejects.toBe(failure); expect(work).not.toHaveBeenCalled();
});
it('enforces the actual read budget across every physical cell', async () => {
  const h = await harness(); for (const fact of h.h.s.events.slice(0, 15)) await h.append(fact);
  const work = vi.fn(async () => {}); await expect(h.run(work, { reserveReads: DEVICE_SETUP_IMAGE_LIMITS.reads - 8 })).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(work).not.toHaveBeenCalled();
});
it('enforces the actual combined byte budget across protected capture and captured fact ciphertext', async () => {
  const h = await harness();
  const event = h.h.s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '96'.repeat(16), op: 'create', set: { date: '2026-10-22', mode: 'write', title: 'large captured row', text: 'x'.repeat(50000) } });
  await h.append(event); const work = vi.fn(async () => {});
  await expect(h.run(work, { reserveBytes: DEVICE_SETUP_IMAGE_LIMITS.bytes - 65536 })).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(work).not.toHaveBeenCalled();
});
it.each([false, 0, '', undefined])('preserves first falsy whole-image callback failure %s through detached root cleanup', async failure => {
  const h = await harness(); await h.append(h.delivery().event);
  await expect(h.run(async rows => { const root = rows.roots[0]!.bytes; structuredClone(root.buffer, { transfer: [root.buffer] }); throw failure; })).rejects.toBe(failure);
});
it('adopts a copied root before the actual copy primitive can fail after effect', async () => {
  const h = await harness(); await h.append(h.delivery().event);
  const set = Uint8Array.prototype.set, seen: Uint8Array[] = [], work = vi.fn(async () => {});
  vi.spyOn(Uint8Array.prototype, 'set').mockImplementation(function (this: Uint8Array, source: ArrayLike<number>, offset?: number) {
    const result = set.call(this, source, offset);
    if (this.length === 32 && source.length === 32 && Array.from(source).every(byte => byte === 0x41)) { seen.push(this); throw false; }
    return result;
  });
  await expect(h.run(work)).rejects.toBe(false); expect(work).not.toHaveBeenCalled(); expect(seen).toHaveLength(1);
  expect(seen[0]).toEqual(new Uint8Array(32));
});
it('holds physical image and borrowed roots until all actual returned work settles', async () => {
  const h = await harness(); await h.append(h.delivery().event);
  let entered!: () => void, release!: () => void, borrowed!: Uint8Array, settled = false;
  const entry = new Promise<void>(resolve => { entered = resolve; }), barrier = new Promise<void>(resolve => { release = resolve; });
  const pending = h.run(async rows => { borrowed = rows.roots[0]!.bytes; entered(); await barrier; expect(borrowed).toEqual(h.root); rows.check(); return 9; }).then(value => { settled = true; return value; });
  await entry; await new Promise(resolve => setTimeout(resolve, 0)); expect(settled).toBe(false); expect(borrowed).toEqual(h.root);
  release(); expect(await pending).toBe(9); expect(borrowed).toEqual(new Uint8Array(32));
});
