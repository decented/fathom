import { afterEach, describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fakeSigner } from '../../../../test/fake-signer/signer';
import { fakeClock } from '../../../../test/fake-signer/clock';
import { readDevicesHello } from '../../app/device-hello';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { parseWire, wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
import { helloSuperseded } from './hello-publication';
import type { HelloProof } from './hello-publication-evidence';
import type { SessionOutbox } from './outbox-session';
import { openIdentityWrap } from './identity-wrap';

const NOW = 1_800_000_000, RELAY = 'wss://relay.example', OTHER = 'wss://other.example';
const closing: Fathom[] = [];
afterEach(async () => { for (const f of closing.splice(0)) await f.close(); });
const rowOf = (event: VerifiedEvent): EventRow => {
  const tags = readFactTags(event);
  return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: true, storedAt: NOW };
};

/** Dad's phone, in a mode-2 family whose record lists only Mum's phone: Dad's phone bound itself (version 1) and, after a camera flow, a laptop. */
async function harness() {
  const s = scenario(); s.standardFamily();
  const laptop = newDeviceKey(insecureSeededRng('devices-hello-laptop'));
  s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(laptop.pubkey), op: 'create', set: { device: laptop.pubkey, label: 'Laptop', platform: 'web' } });
  s.batch('dadPhone');
  const v1 = s.fx.recordEvents[0]!;
  const sign = (version: number, devices: Record<string, string[]>) => s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [],
    content: JSON.stringify({ ...JSON.parse(v1.content) as object, version, storage: { mode: 2, relays: [RELAY, OTHER], media: [] }, devices }) });
  let records = [v1, sign(2, { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey] })];
  const store = memoryStore(), keyStore = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const f = await openFathom({ store, keyStore, locks, clock: fixedClock(NOW), rng: insecureSeededRng('devices-hello'), device: s.fx.devices.dadPhone, person: s.fx.people.dad.pubkey, signer: null, outboxEndpoints: browserEndpointCodec });
  closing.push(f);
  const list = async (devices: string[]) => {
    records = [...records, sign(records.length + 1, { [s.fx.people.mum.pubkey]: [s.fx.devices.mumPhone.pubkey], [s.fx.people.dad.pubkey]: devices })];
    await f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records });
  };
  const staged = async () => (await f.outbox().read()).rows.filter((row) => row.source.kind === 'blocked' && row.source.reason === 'unknown-wrap-provenance').map((row) => row.row.ref);
  return { s, f, store, laptop, list, staged };
}

describe('devices hellos (spec 06 §5 (d), M4 task 11b)', () => {
  it('stores one hello per device this device bound that the record does not list, once, and proves it for the identity channel', async () => {
    const h = await harness(), expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    expect(h.f.snapshot()!.ledger.devices.get(h.laptop.pubkey)?.person).toBe(h.s.fx.people.dad.pubkey);
    expect(await h.f.ensureDevicesHellos({ expectedRecord })).toEqual({ kind: 'stored', count: 2 });
    expect(await h.f.ensureDevicesHellos({ expectedRecord })).toEqual({ kind: 'stored', count: 0 });
    const wraps = await h.staged();
    expect(wraps).toHaveLength(2);
    const port = h.f.wrapPublication();
    for (const wrapId of wraps) {
      // Not a record, epoch or re-root wrap: only the hello proof holds it, on the identity channel, to the configured relays.
      expect(await port.prepareRecordPublication({ expectedRecord, wrapId, endpoint: RELAY })).toMatchObject({ kind: 'refused' });
      const ready = await port.prepareHelloPublication({ expectedRecord, wrapId, endpoint: RELAY });
      expect(ready).toMatchObject({ kind: 'ready' });
      if (ready.kind === 'ready') port.releaseHelloPublication(ready.token);
      expect(await port.prepareHelloPublication({ expectedRecord, wrapId, endpoint: 'wss://elsewhere.example' })).toMatchObject({ kind: 'refused', reason: 'invalid-configuration' });
    }
    // What the managing guardian opens with her signer: one camera-flow hello and one self-binding hello carrying the fact and its identity batch.
    const mum = fakeSigner({ key: h.s.fx.people.mum.key, clock: fakeClock(NOW * 1000) });
    const read = [];
    for (const row of (await h.store.events()).filter((value) => wraps.includes(value.id))) {
      const opened = await openIdentityWrap({ wrap: verifySignedEvent(parseWire(row.wire))!, signer: mum });
      expect(opened).toMatchObject({ ok: true, kind: 'hello' });
      if (opened.ok && opened.kind === 'hello') read.push(readDevicesHello(wireJson(opened.inner), opened.from));
    }
    const phone = h.s.fx.devices.dadPhone.pubkey, dad = h.s.fx.people.dad.pubkey;
    expect(read.find((value) => value?.add === h.laptop.pubkey)).toMatchObject({ sender: phone, member: dad, add: h.laptop.pubkey });
    const self = read.find((value) => value?.add === phone)!;
    expect(self).toMatchObject({ sender: phone, member: dad, add: phone });
    expect(self.selfBinding?.batch.pubkey).toBe(dad);
    expect(self.selfBinding?.deviceFact.id).toBe(h.f.snapshot()!.ledger.devices.get(phone)!.bindingFactId);
  });

  it('can prove the same hello again if an outbox change interrupts the proof without changing the family record', async () => {
    const h = await harness(), expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    await h.f.ensureDevicesHellos({ expectedRecord });
    const wrapId = (await h.staged())[0]!, port = h.f.wrapPublication();
    const input = { expectedRecord, wrapId, endpoint: RELAY };
    const read = h.store.readAll;
    h.store.readAll = async () => {
      h.store.readAll = read;
      const rows = await read.call(h.store);
      (h.f.outbox() as SessionOutbox).invalidate();
      return rows;
    };
    expect(await port.prepareHelloPublication(input)).toEqual({ kind: 'refused', reason: 'stale-record' });
    const retry = await port.prepareHelloPublication(input);
    expect(retry.kind).toBe('ready');
    if (retry.kind === 'ready') port.releaseHelloPublication(retry.token);
  });

  it('retires a hello once the record lists its device, and stores none for a listed device', async () => {
    const h = await harness();
    await h.f.ensureDevicesHellos({ expectedRecord: h.f.snapshot()!.ledger.record.eventId });
    expect(await h.staged()).toHaveLength(2);
    await h.list([h.s.fx.devices.dadPhone.pubkey, h.laptop.pubkey]);
    const expectedRecord = h.f.snapshot()!.ledger.record.eventId;
    expect(await h.f.wrapPublication().retireSuperseded({ expectedRecord })).toEqual({ kind: 'retired', count: 2 });
    expect(await h.staged()).toEqual([]);
    expect(await h.f.ensureDevicesHellos({ expectedRecord })).toEqual({ kind: 'stored', count: 0 });
  });

  it('stores nothing on the managing guardian\'s own device (it lists its own devices directly)', async () => {
    const h = await harness();
    await h.list([]);
    const s = h.s, store = memoryStore(), keyStore = memoryKeyStore();
    for (const vault of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
    const mum = await openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('devices-hello-mum'), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec });
    closing.push(mum);
    expect(mum.snapshot()!.ledger.record.storage.mode).toBe(2);
    expect(await mum.ensureDevicesHellos({ expectedRecord: mum.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'stored', count: 0 });
  });
});

describe('helloSuperseded (spec 05 §5): retired once the device is no longer bound live to the member', () => {
  const member = 'a1'.repeat(32), manager = 'b2'.repeat(32), added = 'c3'.repeat(32);
  const proof = { tuple: ['', '', '', member, '', manager, added] } as unknown as HelloProof;
  const snapshot = (over: { listed?: string[]; bound?: object | null; conflicted?: boolean; managing?: string } = {}) => ({ ledger: {
    record: { devices: { [member]: over.listed ?? [] }, managing: over.managing ?? manager, handoverTo: null },
    devices: new Map(over.bound === null ? [] : [[added, over.bound ?? { person: member, cut: null, cuts: [] }]]), conflicts: new Set(over.conflicted ? [added] : []) } }) as never;
  it('stays while the device is bound live, or not known yet', () => {
    expect(helloSuperseded(snapshot(), proof)).toBe(false);
    expect(helloSuperseded(snapshot({ bound: null }), proof)).toBe(false);
  });
  it('retires when the record lists the device, it is removed, bound to someone else or contested, or the recipient is no longer the one to act', () => {
    expect(helloSuperseded(snapshot({ listed: [added] }), proof)).toBe(true);
    expect(helloSuperseded(snapshot({ bound: { person: member, cut: '1:x', cuts: [] } }), proof)).toBe(true);
    expect(helloSuperseded(snapshot({ bound: { person: manager, cut: null, cuts: [] } }), proof)).toBe(true);
    expect(helloSuperseded(snapshot({ conflicted: true }), proof)).toBe(true);
    expect(helloSuperseded(snapshot({ managing: 'd4'.repeat(32) }), proof)).toBe(true);
  });
});
