import { getEventHash } from 'nostr-tools/pure';
import { sealedMeta } from '../../../../test/sealed-meta';
import { describe, expect, it, vi } from 'vitest';
import { fakeSigner, SignerUnavailable } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { shuffled } from '../../../../test/shuffle';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { fromBase64, fromHex, toBase64 } from '../bytes';
import { batchCovers, buildBatchTemplate } from '../batches/batch';
import type { VerifiedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey, readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { itemKey } from '../model/model';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { buildRootLock } from '../keys/root-lock';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { type Clock, type IdentitySigner, inProcessLocks, insecureSeededRng, type KeyStore, memoryKeyStore } from '../ports';
import { readSealedMeta } from '../keys/meta-seal';
import { type Fathom, openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { type EventRow, META, type Store } from '../store/store';
import { writeExport } from '../export/export';
import { restore } from '../export/restore';
import type { QueueItem, SignQueue } from '../batches/sign-queue';
import { verifySignedEvent } from '../events/event';
import { cutAway } from '../../app/child-devices';
import { recover, type RecoveryPort, recoveryQueueIds, runRecovery } from './recover';

// spec 16 §2 restore and self-binding rows; spec 02 §2 case 2, 05 §9 restore, 06 §4 batch row.

// Each test restores whole exports (hundreds of signatures and decryptions); give them room on a loaded machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = 1_800_000_000;
const FAM = '27'.repeat(16);

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const t = readFactTags(ev);
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored, storedAt: 0 };
};

function movingClock(start = NOW): Clock & { advance(s: number): void } {
  let t = start;
  return { nowSeconds: () => t, advance: (s) => void (t += s) };
}

const open = (store: Store, keyStore: KeyStore, device: DeviceKey, person: string, clock: Clock, signer: IdentitySigner | null = null): Promise<Fathom> =>
  openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng: insecureSeededRng(`rng-${device.pubkey}`), device, person, signer });

/** Mum's phone: the fixture family, both record versions as family facts, entries in several vaults, batch 2, then facts after it. */
async function original(opts: { lateFacts?: boolean; erase?: boolean; extra?: (s: ReturnType<typeof scenario>) => VerifiedEvent[]; lockFor?: (vaultOwner: string, s: ReturnType<typeof scenario>) => boolean } = {}) {
  const s = scenario();
  s.standardFamily();
  const { mum } = s.fx.people;
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
  s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mum private' } });
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mum family' } });
  s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'dad family' } });
  s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'sam own' } });
  s.batch('mumPhone');
  let erased: VerifiedEvent | null = null;
  let cause: VerifiedEvent | null = null;
  if (opts.lateFacts ?? true) {
    s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'edit', set: { text: 'mum family, edited after the batch' } });
    const late = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'not yet confirmed' } });
    if (opts.erase) {
      // The item is deleted and its create erased before the phone batched again: only its barrier row is left (05 §7).
      cause = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0e'.repeat(16), op: 'tombstone' });
      erased = late;
    }
  }
  const extra = opts.extra?.(s) ?? [];
  s.events.push(...extra);
  const clock = movingClock();
  const rng = insecureSeededRng('locks');
  const locks = Object.values(s.fx.vaults).filter((v) => opts.lockFor?.(v.owner, s) ?? true).map((v) => buildRootLock({ device: s.fx.devices.mumPhone, recipient: mum.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
  const store = memoryStore();
  const exportKeys = memoryKeyStore();
  await store.commit({
    events: { put: [...s.events.filter((e) => e.id !== erased?.id).map((e) => rowOf(e, e.pubkey === s.fx.devices.mumPhone.pubkey)), ...locks.map((l) => rowOf(l, false))] },
    meta: await sealedMeta(exportKeys, { [META.anchor]: mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
    ...(erased ? { deleted: { put: [{ id: erased.id, type: 'event' as const, author: erased.pubkey, c: readFactTags(erased)!.counter, l: null, cause: cause!.id, at: NOW }] } } : {}),
  });
  const file = await writeExport({ keyStore: exportKeys, store, device: s.fx.devices.mumPhone, person: mum.pubkey, record: s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp'), clock });
  return { s, file, erased, cause, extra };
}

/** A new device for mum, restored from the export. */
async function restored(o: Awaited<ReturnType<typeof original>>, seed = 'recover-new-device') {
  const store = memoryStore();
  const keyStore = memoryKeyStore();
  const device = newDeviceKey(insecureSeededRng(seed));
  const clock = movingClock();
  const mum = o.s.fx.people.mum;
  const fathom = await open(store, keyStore, device, mum.pubkey, clock);
  const r = await restore({ file: o.file, signer: fakeSigner({ key: mum.key }), fathom, store, anchor: mum.pubkey, familyId: o.s.fx.familyId, keyStore });
  expect(r.ok).toBe(true);
  return { store, keyStore, device, clock, fathom };
}

/**
 * Dad's old phone wrote an entry in sam's tier after its last batch; mum's phone deleted it and dad's phone erased it.
 * His export carries roots for his own vault and sam's, never mum's, so on the new device her phone's `device` fact
 * stays unreadable and her phone unbound.
 */
async function dadRestored() {
  const s = scenario();
  s.standardFamily();
  const { mum, dad } = s.fx.people;
  const dadPhone = s.fx.devices.dadPhone;
  const ITEM = '1b'.repeat(16);
  const erased = s.fact('dadPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'erased' } });
  s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '1c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after it' } });
  const cause = s.fact('mumPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'tombstone' });
  const clock = movingClock();
  const rng = insecureSeededRng('dad-locks');
  const locks = [s.fx.vaults.dad, s.fx.vaults.sam].map((v) => buildRootLock({ device: dadPhone, recipient: dad.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
  const src = memoryStore();
  const srcKeys = memoryKeyStore();
  await src.commit({
    events: { put: [...s.events.filter((e) => e.id !== erased.id).map((e) => rowOf(e, e.pubkey === dadPhone.pubkey)), ...locks.map((l) => rowOf(l, false))] },
    deleted: { put: [{ id: erased.id, type: 'event', author: dadPhone.pubkey, c: readFactTags(erased)!.counter, l: null, cause: cause.id, at: NOW }] },
    meta: await sealedMeta(srcKeys, { [META.anchor]: mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
  });
  const file = await writeExport({ keyStore: srcKeys, store: src, device: dadPhone, person: dad.pubkey, record: s.fx.record, app: 'fathom-test', rng: insecureSeededRng('dad-exp'), clock });
  const store = memoryStore();
  const keyStore = memoryKeyStore();
  const fathom = await open(store, keyStore, newDeviceKey(insecureSeededRng('dad-new')), dad.pubkey, clock);
  const signer = fakeSigner({ key: dad.key });
  expect(await restore({ file, signer, fathom, store, anchor: mum.pubkey, familyId: s.fx.familyId, keyStore })).toMatchObject({ ok: true, remainingLocks: 0 });
  return { s, erased, cause, store, keyStore, fathom, signer, clock };
}

const wires = async (store: Store) => {
  const all = await store.readAll();
  return [...all.events.map((r) => r.wire), ...all.parked.map((r) => r.wire)].sort();
};

describe('recover (spec 02 §2 case 2, 05 §9, 16 §2)', () => {
  it('closes and removes the old device with the identity, then binds this one; every old fact is kept and confirmed', async () => {
    const o = await original();
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    const before = n.fathom.snapshot()!;
    expect(before.ledger.chainFor(mumPhone, mum)).toHaveLength(2);
    const oldIds = [...before.ledger.facts.values()].filter((f) => f.author === mumPhone).map((f) => f.id);
    expect(oldIds.length).toBeGreaterThan(5);

    const r = await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) });
    expect(r).toEqual({ ok: true, removed: [mumPhone] });

    const snap = n.fathom.snapshot()!;
    const chain = snap.ledger.chainFor(mumPhone, mum);
    expect(chain).toHaveLength(3);
    expect(snap.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut: `3:${chain[2]!.eventId}` });
    // Every old fact stays accepted, and every one that isn't itself a batch fact is confirmed (spec 03 §4).
    for (const id of oldIds) {
      expect(snap.ledger.status.get(id)).toEqual({ kind: 'accepted' });
      const f = snap.ledger.facts.get(id)!;
      if (f.content.type !== 'batch') expect(f.batchN).not.toBeNull();
    }
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: mum, selfBound: true, cut: null });
    expect(snap.ledger.chainFor(n.device.pubkey, mum)).toHaveLength(1);
    // Every fact this device wrote is accepted, and nothing waits in the queue or in meta.
    for (const f of [...snap.ledger.status.entries()].filter(([id]) => snap.ledger.facts.get(id)?.author === n.device.pubkey)) expect(f[1]).toEqual({ kind: 'accepted' });
    expect(await n.store.meta(META.recovery)).toBeNull();
    expect(JSON.parse((await readSealedMeta(n.store, n.keyStore, META.signQueue)) ?? '{}')).toEqual({});

    // A new save is accepted, and recovery run again is a no-op (nothing removed).
    const saved = await n.fathom.save({ vaultOwner: mum, tierName: 'private', content: { type: 'entry', item: '0f'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after recovery' } } });
    expect(saved.ok).toBe(true);
    expect(await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).toEqual({ ok: true, removed: [] });
  });

  it('refuses a replaced key that is not bound to the recovering person: an unknown key, another adult\'s key and a child\'s device key (spec 02 §2 "Recovery also removes the key it replaces")', async () => {
    const o = await original();
    const mum = o.s.fx.people.mum;
    const { mumPhone, dadPhone, samPhone } = o.s.fx.devices;
    const n1 = await restored(o, 'probe-replaces');
    const snap = n1.fathom.snapshot()!;
    // The fixtures bind the other adult's and the child's devices in the ledger, so those two are refused for being someone else's, not for being unknown.
    expect(snap.ledger.devices.get(dadPhone.pubkey)?.person).toBe(o.s.fx.people.dad.pubkey);
    expect(snap.ledger.devices.get(samPhone.pubkey)?.person).toBe(o.s.fx.people.sam.pubkey);
    const unknown = 'ab'.repeat(32);
    expect(snap.ledger.devices.get(unknown)).toBeUndefined();
    const refused = { ok: false, reason: 'invalid-replaces' };
    for (const replaces of [[unknown], [dadPhone.pubkey], [samPhone.pubkey], [mumPhone.pubkey, unknown]]) {
      expect(await recover(n1.fathom, { signer: fakeSigner({ key: mum.key }), replaces })).toEqual(refused);
    }
    // Nothing was asked or queued by the refusals: the right key still recovers, and only that one is removed.
    expect(await recover(n1.fathom, { signer: fakeSigner({ key: mum.key }), replaces: [mumPhone.pubkey] })).toEqual({ ok: true, removed: [mumPhone.pubkey] });
    const after = n1.fathom.snapshot()!;
    expect(after.ledger.devices.get(dadPhone.pubkey)?.by).not.toBe('identity');
    expect(after.ledger.devices.get(samPhone.pubkey)?.by).not.toBe('identity');
  });

  it('removes the key it replaces by identity even when the record never listed it, and skips keys already removed (spec 02 §2 "Recovery also removes the key it replaces")', async () => {
    const o = await original();
    const mum = o.s.fx.people.mum;
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const signer = () => fakeSigner({ key: mum.key });
    // D0 -> N1: the record lists only D0, and nothing adds N1.
    const n1 = await restored(o, 'probe-n1');
    expect(await recover(n1.fathom, { signer: signer(), replaces: [mumPhone] })).toEqual({ ok: true, removed: [mumPhone] });
    expect(o.s.fx.record.devices[mum.pubkey]).toEqual([mumPhone]);

    // N1 -> N2: N1 is read from N1's own store, as a re-key does. The record still lists only D0, which is removed already.
    const exportKeys = n1.keyStore;
    const file = await writeExport({ keyStore: exportKeys, store: n1.store, device: n1.device, person: mum.pubkey, record: o.s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp-n1'), clock: n1.clock });
    const store = memoryStore();
    const keyStore = memoryKeyStore();
    const device = newDeviceKey(insecureSeededRng('probe-n2'));
    const clock = movingClock();
    const fathom = await open(store, keyStore, device, mum.pubkey, clock);
    expect((await restore({ file, signer: signer(), fathom, store, anchor: mum.pubkey, familyId: o.s.fx.familyId, keyStore })).ok).toBe(true);
    // Where it isn't named as replaced it is another device of the person that counts, which the caller is told of (spec 02 §2 "Another device").
    expect(await fathom.recover(signer(), { asked: [] })).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true, unasked: [n1.device.pubkey] });
    expect(await recover(fathom, { signer: signer(), replaces: ['nope'] })).toEqual({ ok: false, reason: 'invalid-replaces' });
    expect(await recover(fathom, { signer: signer(), replaces: [n1.device.pubkey, mumPhone] })).toEqual({ ok: true, removed: [n1.device.pubkey] });

    const snap = fathom.snapshot()!;
    // N1 is removed by the identity, D0 is not removed a second time, N2 is the only device left bound.
    expect(snap.ledger.devices.get(n1.device.pubkey)).toMatchObject({ person: mum.pubkey, by: 'identity' });
    const d0Removals = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'device' && f.content.item === deviceItemId(mumPhone) && 'removal' in (f.content.set ?? {}));
    expect(d0Removals).toHaveLength(1);
    expect(snap.ledger.devices.get(device.pubkey)).toMatchObject({ person: mum.pubkey, selfBound: true, cut: null });
    const live = [...snap.ledger.devices.entries()].filter(([, b]) => b.person === mum.pubkey && b.by === null).map(([d]) => d);
    expect(live).toEqual([device.pubkey]);
  });

  it('a second empty device given the same events, in any order, reaches an equal model', async () => {
    const o = await original();
    const n = await restored(o);
    expect((await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).ok).toBe(true);
    const a = n.fathom.snapshot()!;
    const raws = (await wires(n.store)).map((w) => parseWire(w));
    for (const seed of ['one', 'two', 'three']) {
      const keyStore = memoryKeyStore();
      for (const v of Object.values(o.s.fx.vaults)) await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
      const other = await open(memoryStore(), keyStore, newDeviceKey(insecureSeededRng(`other-${seed}`)), o.s.fx.people.mum.pubkey, movingClock());
      await other.setFamily({ anchor: o.s.fx.people.mum.pubkey, familyId: o.s.fx.familyId, records: o.s.fx.recordEvents });
      await other.receive(shuffled(raws, seed));
      const b = other.snapshot()!;
      expect(b.model.items).toEqual(a.model.items);
      expect(b.model.status).toEqual(a.model.status);
      expect(b.ledger.devices).toEqual(a.ledger.devices);
      expect([...b.ledger.status.entries()].sort()).toEqual([...a.ledger.status.entries()].sort());
    }
  });

  it('with the signer asleep nothing is stored; retries send the same templates and finish once it answers', async () => {
    const o = await original();
    const n = await restored(o);
    let awake = false;
    const signer = fakeSigner({ key: o.s.fx.people.mum.key, available: () => awake });
    const held = await wires(n.store);
    expect(await recover(n.fathom, { signer })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect(await wires(n.store)).toEqual(held);
    expect(await n.store.meta(META.recovery)).toBeNull();
    const queued = JSON.parse((await readSealedMeta(n.store, n.keyStore, META.signQueue))!) as Record<string, string>;
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const closeT = (JSON.parse(queued[`signq:${o.s.fx.people.mum.pubkey}:${recoveryQueueIds.close(mumPhone)}`]!) as { template: { kind: number; created_at: number; tags: string[][]; content: string } }).template;
    // Asking again within the request window doesn't stack a second prompt, and still stores nothing.
    expect(await recover(n.fathom, { signer })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect(await wires(n.store)).toEqual(held);

    awake = true;
    n.clock.advance(301);
    expect((await recover(n.fathom, { signer })).ok).toBe(true);
    // The closing batch is the first template, byte for byte.
    const chain = n.fathom.snapshot()!.ledger.chainFor(mumPhone, o.s.fx.people.mum.pubkey);
    expect(chain[2]!.eventId).toBe(getEventHash({ ...closeT, pubkey: o.s.fx.people.mum.pubkey }));
  });

  it('keeps the sealed facts while the covering batch waits, and stores exactly those once it is signed', async () => {
    const o = await original();
    const n = await restored(o);
    let calls = 0;
    let awake = false;
    // The closing batch and the removal are signed; the covering batch waits.
    const signer = fakeSigner({ key: o.s.fx.people.mum.key, available: () => calls++ < 2 || awake });
    const held = await wires(n.store);
    expect(await recover(n.fathom, { signer })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect(await wires(n.store)).toEqual(held);
    const pending = (JSON.parse((await readSealedMeta(n.store, n.keyStore, META.recovery))!) as { facts: { wire: string }[] }).facts;
    expect(pending).toHaveLength(3);
    awake = true;
    n.clock.advance(301);
    const writes: Parameters<Store['commit']>[0][] = [];
    n.store.hooks.beforeComplete = (w) => void writes.push(w);
    expect((await recover(n.fathom, { signer })).ok).toBe(true);
    n.store.hooks.beforeComplete = undefined;
    const stored = new Set(await wires(n.store));
    for (const p of pending) expect(stored.has(p.wire)).toBe(true);
    // The pending set goes in the same commit that stores its facts (M1c final review L2).
    const saving = writes.filter((w) => (w.events?.put ?? []).some((r) => r.wire === pending[0]!.wire));
    expect(saving).toHaveLength(1);
    expect(saving[0]!.meta?.[META.recovery]).toBeNull();
  });

  it('a self-binding left pending, then recover: the pending set is resealed for recovery, not reused (M1c final review M5)', async () => {
    const o = await original();
    const mum = o.s.fx.people.mum;
    const store = memoryStore();
    const keyStore = memoryKeyStore();
    const device = newDeviceKey(insecureSeededRng('recover-m5-a'));
    const clock = movingClock();
    let awake = false;
    const signer = fakeSigner({ key: mum.key, available: () => awake });
    const fathom = await open(store, keyStore, device, mum.pubkey, clock, signer);
    expect((await restore({ file: o.file, signer: fakeSigner({ key: mum.key }), fathom, store, anchor: mum.pubkey, familyId: o.s.fx.familyId, keyStore })).ok).toBe(true);
    // The app tries selfBind first: one sealed `device` fact waits for its cover.
    expect(await fathom.selfBind({ label: 'New phone', platform: 'web' })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect((JSON.parse((await readSealedMeta(store, keyStore, META.recovery))!) as { facts: unknown[] }).facts).toHaveLength(1);
    // Then recover, with the signer awake: the one-fact set is not this request set, so it is resealed with the closing
    // batch and the removal, and recovery goes through instead of being refused for ever.
    awake = true;
    clock.advance(301);
    expect(await recover(fathom, { signer })).toEqual({ ok: true, removed: [o.s.fx.devices.mumPhone.pubkey] });
    const snap = fathom.snapshot()!;
    expect(snap.ledger.devices.get(device.pubkey)).toMatchObject({ person: mum.pubkey, selfBound: true, cut: null });
    expect(snap.ledger.devices.get(o.s.fx.devices.mumPhone.pubkey)).toMatchObject({ by: 'identity' });
    expect(await store.meta(META.recovery)).toBeNull();
    expect(JSON.parse((await readSealedMeta(store, keyStore, META.signQueue)) ?? '{}')).toEqual({});
  });

  it('the record lists another device between recover calls: the pending set is resealed with its removal (M1c final review M5)', async () => {
    const o = await original();
    const n = await restored(o);
    const mum = o.s.fx.people.mum;
    let calls = 0;
    let awake = false;
    // The closing batch and the removal are signed; the covering batch waits.
    const signer = fakeSigner({ key: mum.key, available: () => calls++ < 2 || awake });
    expect(await recover(n.fathom, { signer })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    expect((JSON.parse((await readSealedMeta(n.store, n.keyStore, META.recovery))!) as { facts: unknown[] }).facts).toHaveLength(3);
    // v3 lists a tablet for mum too, of which this device holds nothing.
    const tablet = newDeviceKey(insecureSeededRng('recover-m5-tablet')).pubkey;
    const v2 = JSON.parse(o.s.fx.recordEvents[1]!.content) as { devices: Record<string, string[]> };
    const v3 = o.s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_100, tags: [], content: JSON.stringify({ ...v2, version: 3, devices: { ...v2.devices, [mum.pubkey]: [...(v2.devices[mum.pubkey] ?? []), tablet] } }) });
    await n.fathom.setFamily({ anchor: mum.pubkey, familyId: o.s.fx.familyId, records: [...o.s.fx.recordEvents, v3] });
    expect(n.fathom.snapshot()!.records.map((r) => r.version)).toEqual([1, 2, 3]);
    awake = true;
    n.clock.advance(301);
    const r = await recover(n.fathom, { signer });
    expect(r).toEqual({ ok: true, removed: [o.s.fx.devices.mumPhone.pubkey, tablet].sort() });
    const snap = n.fathom.snapshot()!;
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: mum.pubkey, selfBound: true, cut: null });
    expect(snap.ledger.identityCuts(tablet, mum.pubkey)).toEqual(['0']);
    expect(await n.store.meta(META.recovery)).toBeNull();
  });

  it('with no facts after the last batch there is no closing batch, and the cut names that batch', async () => {
    const o = await original({ lateFacts: false });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const last = n.fathom.snapshot()!.ledger.chainFor(mumPhone, o.s.fx.people.mum.pubkey)[1]!;
    expect((await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).ok).toBe(true);
    const snap = n.fathom.snapshot()!;
    expect(snap.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut: `2:${last.eventId}` });
    expect(snap.ledger.chainFor(mumPhone, o.s.fx.people.mum.pubkey)).toHaveLength(2);
    expect(snap.ledger.devices.get(n.device.pubkey)?.selfBound).toBe(true);
  });

  describe('a device.session fact is not reason enough for a closing batch (03 §3)', () => {
    const session = (s: ReturnType<typeof scenario>) => s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item: deviceItemId(s.fx.devices.mumPhone.pubkey), op: 'create', set: { session: 'ab'.repeat(32) } });

    it('alone after the last batch: no closing batch is asked for, the cut names that batch, and nothing is said to be cut', async () => {
      const o = await original({ lateFacts: false, extra: (s) => [session(s)] });
      const n = await restored(o);
      const mumPhone = o.s.fx.devices.mumPhone.pubkey, mum = o.s.fx.people.mum.pubkey;
      const last = n.fathom.snapshot()!.ledger.chainFor(mumPhone, mum)[1]!;
      const r = await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) });
      expect(r.ok && r.willCut).toBeUndefined();
      const snap = n.fathom.snapshot()!;
      expect(snap.ledger.chainFor(mumPhone, mum)).toHaveLength(2);
      expect(snap.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut: `2:${last.eventId}` });
      expect(snap.ledger.status.get(o.extra[0]!.id)).toEqual({ kind: 'beyond-cut' });
    });

    it('with something the person wrote: the closing batch covers both', async () => {
      const o = await original({ extra: (s) => [session(s)] });
      const n = await restored(o);
      const mumPhone = o.s.fx.devices.mumPhone.pubkey, mum = o.s.fx.people.mum.pubkey;
      expect((await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).ok).toBe(true);
      const snap = n.fathom.snapshot()!;
      const close = snap.ledger.chainFor(mumPhone, mum)[2]!;
      expect(batchCovers(close, { id: o.extra[0]!.id, author: mumPhone, counter: readFactTags(o.extra[0]!)!.counter })).toBe(true);
    });

    it('with a row it cannot read: a closing batch still covers that row and the fact', async () => {
      const o = await original({
        lateFacts: false,
        extra: (s) => [session(s), s.fact('mumPhone', 'dad', 'family', { type: 'entry', item: '1a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'in dad\'s tier' } })],
        lockFor: (owner, s) => owner !== s.fx.people.dad.pubkey,
      });
      const n = await restored(o);
      const mumPhone = o.s.fx.devices.mumPhone.pubkey, mum = o.s.fx.people.mum.pubkey;
      const [made, unread] = [o.extra[0]!, o.extra[1]!];
      expect(n.fathom.snapshot()!.ledger.status.get(unread.id)).toEqual({ kind: 'parked', reason: 'no-key' });
      expect((await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).ok).toBe(true);
      const close = n.fathom.snapshot()!.ledger.chainFor(mumPhone, mum)[2]!;
      for (const f of [made, unread]) expect(batchCovers(close, { id: f.id, author: mumPhone, counter: readFactTags(f)!.counter })).toBe(true);
    });
  });

  it('a closing batch after restore covers an erased counter (spec 05 §9 Contents, 05 §7; M1c final review M3)', async () => {
    const o = await original({ erase: true });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    // The barrier row came across in the export.
    expect((await n.store.deletedRows(mumPhone)).map((d) => [d.id, d.c, d.cause])).toEqual([[o.erased!.id, readFactTags(o.erased!)!.counter, o.cause!.id]]);
    expect((await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).ok).toBe(true);
    // The closing batch runs past the erased counter to the tombstone, instead of stopping at the hole.
    const close = n.fathom.snapshot()!.ledger.chainFor(mumPhone, mum)[2]!;
    expect(close.range[0]).toBeLessThan(readFactTags(o.erased!)!.counter);
    expect(close.range[1]).toBe(readFactTags(o.cause!)!.counter);
    expect(n.fathom.snapshot()!.ledger.facts.get(o.cause!.id)?.batchN).toBe(3);
  });

  it('refuses while the restore is incomplete: the old device\'s facts are held but its root lock was never opened (spec 02 §2; M1c final review H1)', async () => {
    const o = await original();
    const store = memoryStore();
    const keyStore = memoryKeyStore();
    const device = newDeviceKey(insecureSeededRng('recover-h1'));
    const mum = o.s.fx.people.mum;
    const fathom = await open(store, keyStore, device, mum.pubkey, movingClock());
    // The signer answers the export key, then sleeps through every root lock.
    const real = fakeSigner({ key: mum.key });
    let calls = 0;
    const sleepy = { ...real, nip44: { ...real.nip44, decrypt: async (peer: string, ct: string) => (++calls === 1 ? real.nip44.decrypt(peer, ct) : Promise.reject(new SignerUnavailable())) } };
    const r = await restore({ file: o.file, signer: sleepy, fathom, store, anchor: mum.pubkey, familyId: o.s.fx.familyId, keyStore });
    expect(r).toMatchObject({ ok: false, reason: 'waiting-for-signer' });
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const held = (await store.readAll()).parked.filter((p) => p.author === mumPhone);
    expect(held.length).toBeGreaterThan(5);
    for (const p of held) expect(fathom.snapshot()!.ledger.status.get(p.id)).toEqual({ kind: 'parked', reason: 'no-key' });

    const signer = fakeSigner({ key: mum.key });
    expect(await recover(fathom, { signer })).toEqual({ ok: false, reason: 'restore-incomplete' });
    // Nothing asked, nothing queued, nothing cut.
    expect(signer.requests).toEqual([]);
    expect(await store.meta(META.signQueue)).toBeNull();
    // Once the restore finishes, recovery goes through and keeps every old fact.
    expect((await restore({ file: o.file, signer, fathom, store, anchor: mum.pubkey, familyId: o.s.fx.familyId, keyStore })).ok).toBe(true);
    expect((await recover(fathom, { signer })).ok).toBe(true);
    for (const p of held) expect(fathom.snapshot()!.ledger.status.get(p.id)).toEqual({ kind: 'accepted' });
  });

  it('refuses while the current root of the person\'s own vault is not held, even with no restore under way (spec 02 §2)', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[1] } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'unreadable here' } });
    // An export with no root lock to mum at all: the restore completes, and her phone's facts stay `no-key`.
    const src = memoryStore();
    const srcKeys = memoryKeyStore();
    await src.commit({ events: { put: s.events.map((e) => rowOf(e, false)) }, meta: await sealedMeta(srcKeys, { [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }) });
    const clock = movingClock();
    const file = await writeExport({ keyStore: srcKeys, store: src, device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, record: s.fx.record, app: 'fathom-test', rng: insecureSeededRng('h1-b'), clock });
    const store = memoryStore();
    const keyStore = memoryKeyStore();
    const fathom = await open(store, keyStore, newDeviceKey(insecureSeededRng('recover-h1-b')), s.fx.people.mum.pubkey, clock);
    const signer = fakeSigner({ key: s.fx.people.mum.key });
    expect(await restore({ file, signer, fathom, store, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, keyStore })).toMatchObject({ ok: true, remainingLocks: 0 });
    expect(await store.meta('restore')).toBeNull();
    expect(await recover(fathom, { signer })).toEqual({ ok: false, reason: 'own-root-missing' });
    expect(signer.requests.filter((q) => q.method === 'sign_event')).toEqual([]);
    expect(await store.meta(META.signQueue)).toBeNull();
  });

  it('a thief\'s random-`v` fact and a newer-version fact no longer block recovery: the closing batch covers both and keeps them (spec 02 §2)', async () => {
    const o = await original({
      extra: (s) => {
        const mumPhone = s.fx.devices.mumPhone;
        const mine = s.events.filter((e) => e.pubkey === mumPhone.pubkey);
        const next = Math.max(...mine.map((e) => readFactTags(e)!.counter)) + 1;
        const real = mine[mine.length - 1]!;
        // The thief signs with the stolen key under a tier id nobody knows.
        const thief = signDeterministic({ kind: 4460, created_at: 1_700_000_000, tags: [['v', '5e'.repeat(16)], ['c', String(next)]], content: real.content }, mumPhone.secretKey);
        // A newer Fathom's cipher format, under mum's real tier.
        const raw = fromBase64(real.content);
        raw[0] = 2;
        const newer = signDeterministic({ kind: 4460, created_at: 1_700_000_000, tags: [['v', readFactTags(real)!.tierId], ['c', String(next + 1)]], content: toBase64(raw) }, mumPhone.secretKey);
        return [thief, newer];
      },
    });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    const [thief, newer] = o.extra;
    expect(n.fathom.snapshot()!.ledger.status.get(thief!.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    expect(n.fathom.snapshot()!.ledger.status.get(newer!.id)).toEqual({ kind: 'parked', reason: 'newer-version' });

    expect(await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).toEqual({ ok: true, removed: [mumPhone] });
    const snap = n.fathom.snapshot()!;
    const close = snap.ledger.chainFor(mumPhone, mum)[2]!;
    expect(snap.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut: `3:${close.eventId}` });
    for (const ev of [thief!, newer!]) {
      expect(batchCovers(close, { id: ev.id, author: mumPhone, counter: readFactTags(ev)!.counter })).toBe(true);
      // Kept, still waiting, never cut away.
      expect(snap.ledger.status.get(ev.id)?.kind).toBe('parked');
      expect((await n.store.parked()).some((p) => p.id === ev.id)).toBe(true);
    }
  });

  // spec 05 §3: of two facts from one device with one `c`, the batch-covered one is kept, else the lower event id.
  const dupExtra = (gapAfterDup: boolean) => (s: ReturnType<typeof scenario>): VerifiedEvent[] => {
    const mumPhone = s.fx.devices.mumPhone;
    const top = Math.max(...s.events.filter((e) => e.pubkey === mumPhone.pubkey).map((e) => readFactTags(e)!.counter));
    const make = (c: number, text: string, l: number) => s.fx.sealWith(mumPhone, 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'edit', set: { text }, l: String(l) }, c);
    const out = [make(top + 1, 'first', 1000), make(top + 1, 'second', 1000)];
    for (let i = 2; i <= 5; i++) if (!(gapAfterDup && i === 3)) out.push(make(top + i, `later ${i}`, 1000 + i));
    return out;
  };

  it('a counter the old device holds twice does not end the closing batch: it covers the lower id and goes on (spec 05 §3)', async () => {
    const o = await original({ extra: dupExtra(false) });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    const [d1, d2, ...rest] = o.extra;
    const [low, high] = d1!.id < d2!.id ? [d1!, d2!] : [d2!, d1!];
    const dupC = readFactTags(low)!.counter;
    expect(await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).toEqual({ ok: true, removed: [mumPhone] });
    const snap = n.fathom.snapshot()!;
    const close = snap.ledger.chainFor(mumPhone, mum)[2]!;
    expect(close.range[1]).toBe(dupC + 4);
    expect(batchCovers(close, { id: low.id, author: mumPhone, counter: dupC })).toBe(true);
    expect(batchCovers(close, { id: high.id, author: mumPhone, counter: dupC })).toBe(false);
    expect(snap.ledger.status.get(low.id)).toEqual({ kind: 'accepted' });
    expect(snap.ledger.status.get(high.id)?.kind).toBe('refused');
    expect(rest).toHaveLength(4);
    for (const ev of rest) expect(snap.ledger.status.get(ev.id)).toEqual({ kind: 'accepted' });
  });

  it('a true gap still ends the closing batch, duplicate or not (spec 05 §3, 03 §3)', async () => {
    const o = await original({ extra: dupExtra(true) });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    const [d1, d2] = o.extra;
    const dupC = readFactTags(d1!)!.counter;
    const r = await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) });
    const close = n.fathom.snapshot()!.ledger.chainFor(mumPhone, mum)[2]!;
    // dupC+1 is held, dupC+2 is not: the range ends at the last counter before the hole, and the result names the facts past it (M2 re-check R5).
    expect(close.range[1]).toBe(dupC + 1);
    expect(r.ok && r.willCut).toEqual([{ device: mumPhone, count: expect.any(Number), why: 'chain-hole' }]);
    expect(r.ok && r.willCut![0]!.count).toBeGreaterThan(0);
    expect(d2).toBeDefined();
  });

  it('what a hole cuts is told from the ledger, the one way a restore\'s recovery in the background reaches the person, and again after a reload (spec 02 §2)', async () => {
    const o = await original({ extra: dupExtra(true) });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    const r = await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) });
    // Past the hole: `later 4` and `later 5`, both readable; the recovery's own result and the ledger say the same here.
    expect(r.ok && r.willCut).toEqual([{ device: mumPhone, count: 2, why: 'chain-hole' }]);
    expect(cutAway(n.fathom.snapshot(), mum)).toEqual([{ device: mumPhone, count: 2 }]);
    await n.fathom.close();
    const again = await open(n.store, n.keyStore, n.device, mum, n.clock);
    expect(cutAway(again.snapshot(), mum)).toEqual([{ device: mumPhone, count: 2 }]);
    await again.close();
  });

  it('a readable batch fact the ledger refused, and the twin of a row at one counter, past a hole are not saved items: the result and Settings tell the same number (spec 02 §2)', async () => {
    const holeAndFarBatch = (s: ReturnType<typeof scenario>): VerifiedEvent[] => {
      const mumPhone = s.fx.devices.mumPhone, base = dupExtra(true)(s);
      const top = Math.max(...base.map((e) => readFactTags(e)!.counter));
      // A batch at a position far beyond the chain: refused `batch-too-far`, a fact the person never wrote.
      const t = buildBatchTemplate({ device: mumPhone.pubkey, n: 99, prev: 'ab'.repeat(32), range: [top + 1, top + 1], factIds: ['cd'.repeat(32)], saltHex: '77'.repeat(16), createdAt: 9 });
      // And a second row at the counter of `later 5`: the person wrote one item there.
      const twin = s.fx.sealWith(mumPhone, 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'edit', set: { text: 'twin' }, l: '3000' }, top);
      return [...base, twin, s.fx.sealWith(mumPhone, 'mum', 'family', { type: 'batch', item: '30'.repeat(16), op: 'create', set: { batch: s.fx.signAs('mum', t) }, l: '2000' }, top + 1)];
    };
    const o = await original({ extra: holeAndFarBatch });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    const far = o.extra[o.extra.length - 1]!;
    const r = await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) });
    expect(n.fathom.snapshot()!.ledger.status.get(far.id)).toEqual({ kind: 'refused', reason: 'batch-too-far' });
    expect(r.ok && r.willCut).toEqual([{ device: mumPhone, count: 2, why: 'chain-hole' }]);
    expect(cutAway(n.fathom.snapshot(), mum)).toEqual([{ device: mumPhone, count: 2 }]);
    await n.fathom.close();
  });

  it('a fact in another guardian\'s tier that this device cannot read is covered by the closing batch and stays parked, to be read later (spec 02 §2)', async () => {
    const o = await original({
      // Mum's phone wrote into dad's `family` tier; the export carries no root of dad's vault to mum.
      extra: (s) => [s.fact('mumPhone', 'dad', 'family', { type: 'entry', item: '1a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'in dad\'s tier' } })],
      lockFor: (owner, s) => owner !== s.fx.people.dad.pubkey,
    });
    const n = await restored(o);
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const mum = o.s.fx.people.mum.pubkey;
    const other = o.extra[0]!;
    expect(n.fathom.snapshot()!.ledger.status.get(other.id)).toEqual({ kind: 'parked', reason: 'no-key' });

    expect((await recover(n.fathom, { signer: fakeSigner({ key: o.s.fx.people.mum.key }) })).ok).toBe(true);
    const snap = n.fathom.snapshot()!;
    const close = snap.ledger.chainFor(mumPhone, mum)[2]!;
    expect(batchCovers(close, { id: other.id, author: mumPhone, counter: readFactTags(other)!.counter })).toBe(true);
    expect(snap.ledger.status.get(other.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    expect((await n.store.parked()).some((p) => p.id === other.id)).toBe(true);

    // Dad's root arrives later: the fact opens and is judged; it is no longer waiting for a key.
    const dadVault = o.s.fx.vaults.dad;
    await n.keyStore.put(rootKeyName(dadVault.vaultId, rootFingerprint(dadVault.root)), fromHex(dadVault.root, 32));
    await n.fathom.setFamily({ anchor: mum, familyId: o.s.fx.familyId, records: o.s.fx.recordEvents });
    expect(n.fathom.snapshot()!.ledger.status.get(other.id)).not.toEqual({ kind: 'parked', reason: 'no-key' });
  });

  it('dad restores: mum\'s tombstone parks unknown-device, so the barrier it caused stays; the closing batch covers the erased counter (spec 05 §7)', async () => {
    const { s, erased, cause, store, fathom, signer } = await dadRestored();
    const { dad } = s.fx.people;
    const dadPhone = s.fx.devices.dadPhone;
    expect(fathom.snapshot()!.ledger.status.get(cause.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
    // Parked is not "for good": the row stays, so the erased fact can't come back.
    expect((await store.deletedRows()).map((d) => d.id)).toEqual([erased.id]);

    expect((await recover(fathom, { signer })).ok).toBe(true);
    const close = fathom.snapshot()!.ledger.chainFor(dadPhone.pubkey, dad.pubkey)[1]!;
    expect(batchCovers(close, { id: erased.id, author: dadPhone.pubkey, counter: readFactTags(erased)!.counter })).toBe(true);
    expect((await store.deletedRows()).map((d) => d.id)).toEqual([erased.id]);
  });

  describe('where the newest version of the family record came without the fact that carries it (spec 02 §2, 05 §3)', () => {
    /** Dad's new key, and one from an earlier restore. */
    const NEW = newDeviceKey(insecureSeededRng('dad-new-key')), EARLIER = newDeviceKey(insecureSeededRng('dad-earlier-key')), LAPTOP = newDeviceKey(insecureSeededRng('dad-laptop-key'));
    const ROOM = 1_048_576, STEP = 4_294_967_296;
    /**
     * Mum and dad, sync on throughout. Dad's file was made, then mum writes a good deal that dad's devices never see, and a new version of the family record. It comes to dad as a message to his identity; the
     * fact that carries it doesn't. `old`: what dad's phone writes last, before the file. `earlier`: what a key of an earlier restore writes, before mum does. `laptop`: dad had one, which a version in between lists
     * and the newest doesn't, and who removed it.
     */
    async function world(o: { old?: (s: ReturnType<typeof scenario>) => void; earlier?: (s: ReturnType<typeof scenario>, version: number) => void; laptop?: 'the identity' | 'another device' | 'nobody yet'; /** The newest version lists that earlier key too. */ earlierListed?: true } = {}) {
      const s = scenario({ earlier: { key: EARLIER, owner: 'dad' }, laptop: { key: LAPTOP, owner: 'dad' } });
      s.standardFamily();
      const { mum, dad } = s.fx.people;
      const carries = (record: VerifiedEvent, op: 'create' | 'edit') => s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op, set: { record } });
      s.fx.recordEvents.forEach((record, n) => carries(record, n === 0 ? 'create' : 'edit'));
      if (o.laptop) {
        s.bindChild('dadPhone', LAPTOP);
        const now = JSON.parse(s.fx.recordEvents.at(-1)!.content) as { version: number; devices: Record<string, string[]> };
        for (const devices of [{ ...now.devices, [dad.pubkey]: [...now.devices[dad.pubkey]!, LAPTOP.pubkey] }, now.devices]) {
          s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_100, tags: [], content: JSON.stringify({ ...now, version: s.fx.recordEvents.length + 1, devices }) }));
          carries(s.fx.recordEvents.at(-1)!, 'edit');
        }
        if (o.laptop === 'the identity') s.removeByIdentity('dadPhone', LAPTOP, 'dad', '0'); else if (o.laptop === 'another device') s.removeByDevice('dadPhone', LAPTOP, '0');
        s.batch('dadPhone');
      }
      s.batch('mumPhone');
      o.old?.(s);
      const last = JSON.parse(s.fx.recordEvents.at(-1)!.content) as { version: number; devices: Record<string, string[]> }, file = [...s.events];
      o.earlier?.(s, last.version + 1);
      const byEarlier = s.events.slice(file.length);
      for (let k = 0; k < 9; k++) s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: `a${k}`.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mum private' } });
      s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_200, tags: [], content: JSON.stringify({ ...last, version: last.version + 1, ...(o.earlierListed ? { devices: { ...last.devices, [dad.pubkey]: [...last.devices[dad.pubkey]!, EARLIER.pubkey] } } : {}) }) }));
      carries(s.fx.recordEvents.at(-1)!, 'edit');
      s.batch('mumPhone');

      const clock = movingClock();
      const opened = async (device: DeviceKey, person: string, events: VerifiedEvent[], vaults: ('mum' | 'dad' | 'sam')[], tiers: ('mum' | 'dad')[]) => {
        const store = memoryStore(), keyStore = memoryKeyStore();
        for (const v of vaults.map((name) => s.fx.vaults[name])) {
          await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
          await keyStore.put(rootsIndexName(v.vaultId), new TextEncoder().encode(JSON.stringify([rootFingerprint(v.root)])));
        }
        for (const v of tiers.map((name) => s.fx.vaults[name])) {
          const tier = v.tiers.family!, epoch = epochId(1, v.root);
          await keyStore.put(epochKeyName(tier, epoch), tierKey(v.root, epoch, tier));
          await keyStore.put(epochIndexName(tier), new TextEncoder().encode(JSON.stringify([epoch])));
        }
        await store.commit({
          events: { put: events.map((e) => rowOf(e, e.pubkey === device.pubkey)) },
          meta: await sealedMeta(keyStore, { [META.anchor]: mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
        });
        return { store, fathom: await open(store, keyStore, device, person, clock) };
      };
      /** Dad's new phone from `events`, recovered; then mum's phone, which has everything. */
      const restoredFrom = async (events: VerifiedEvent[], o: { opens?: boolean; replaces?: string[]; who?: 'mum' | 'dad' } = {}) => {
        const who = o.who ?? 'dad', phone = await opened(NEW, s.fx.people[who].pubkey, events, [who, 'sam'], o.opens ? ['mum', 'dad'] : [who]);
        const said = await recover(phone.fathom, { signer: fakeSigner({ key: s.fx.people[who].key }), ...(o.replaces ? { replaces: o.replaces } : {}) });
        const wrote = (await phone.store.readAll()).events.filter((e) => e.author === NEW.pubkey).map((e) => verifySignedEvent(parseWire(e.wire))!);
        const other = who === 'dad' ? 'mum' : 'dad', seen = (await opened(s.fx.devices[`${other}Phone`], s.fx.people[other].pubkey, [...s.events, ...wrote], ['mum', 'dad', 'sam'], ['mum', 'dad'])).fathom.snapshot()!.ledger;
        const mine = phone.fathom.snapshot()!.ledger, names = mine.facts.get(mine.devices.get(NEW.pubkey)!.bindingFactId)!.content.set!.record_version, newest = s.fx.recordEvents.length;
        return { said, mine, seen, names, newest, first: Number(mine.devices.get(NEW.pubkey)!.bindingL), wrote: wrote.filter((e) => e.kind === 4460).map((e) => e.id) };
      };
      const { mumPhone, dadPhone } = s.fx.devices;
      return { s, file, byEarlier, dad: dad.pubkey, mum: mum.pubkey, dadPhone: dadPhone.pubkey, mumPhone: mumPhone.pubkey, opened, restoredFrom, everything: () => opened(mumPhone, mum.pubkey, s.events, ['mum', 'dad', 'sam'], ['mum', 'dad']) };
    }

    it.each([['opens', true], ['does not open yet', false]] as const)('the restored phone is bound for whoever has that fact, where the managing guardian\'s family tier %s', async (_how, opens) => {
      const w = await world(), r = await w.restoredFrom(w.file, { opens });
      expect(r.said).toEqual({ ok: true, removed: [w.dadPhone] });
      expect([...r.seen.conflicts]).toEqual([]);
      expect(r.seen.devices.get(NEW.pubkey)).toMatchObject({ person: w.dad, selfBound: true, cut: null });
      expect(r.seen.devices.get(w.dadPhone)?.by).toBe('identity');
      expect(r.wrote.map((id) => r.seen.status.get(id))).toEqual(r.wrote.map(() => ({ kind: 'accepted' })));
    });

    it('leaves room only where it can name no version whose place it knows: otherwise the next place is one further, as for every other save', async () => {
      const w = await world({ laptop: 'another device' }), named = await world(), high = (ledger: { openedHighWater: string }) => Number(ledger.openedHighWater);
      // Every version whose place it could know has a device of his, there or later, that only another device removed.
      const without = high((await w.opened(NEW, w.dad, w.file, ['dad', 'sam'], ['dad'])).fathom.snapshot()!.ledger), all = high((await w.opened(NEW, w.dad, w.s.events, ['dad', 'sam'], ['mum', 'dad'])).fathom.snapshot()!.ledger);
      expect((await w.restoredFrom(w.file)).first).toBe(without + ROOM + 1);
      expect((await w.restoredFrom(w.s.events, { opens: true })).first).toBe(all + 1);
      // A version whose place is known is as good without the room: nothing that isn't here can lie between.
      const known = high((await named.opened(NEW, named.dad, named.file, ['dad', 'sam'], ['mum', 'dad'])).fathom.snapshot()!.ledger);
      expect((await named.restoredFrom(named.file, { opens: true })).first).toBe(known + 1);
    });

    // The managing guardian's phone goes on from the highest place it has seen, so both are far ahead, or only the old phone, whose last facts never came to it.
    it.each([['half a step ahead, and the managing guardian after it', STEP / 2, true], ['a whole step ahead, alone', STEP, false]] as const)('stays within one step of everything it is measured against: the old phone wrote %s', async (_how, by, followed) => {
      const w = await world({ old: (s) => {
        s.ahead(by - 1);
        s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '1c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'far ahead' } });
        if (!followed) s.ahead(-by);
      } }), r = await w.restoredFrom(w.file);
      expect(r.said).toEqual({ ok: true, removed: [w.dadPhone] });
      expect(r.first).toBeLessThanOrEqual(STEP);
      expect([...r.seen.conflicts]).toEqual([]);
      expect(r.wrote.map((id) => r.seen.status.get(id))).toEqual(r.wrote.map(() => ({ kind: 'accepted' })));
    });

    // ---- the restored phone can't know how far on the newest version is: it names an earlier one, whose place it knows

    /** A phone writes a fact far ahead, and the managing guardian's goes on from there. */
    const farAhead = (by: 'dadPhone' | 'mumPhone' = 'dadPhone', followed = true) => (s: ReturnType<typeof scenario>): void => {
      s.ahead(STEP - 200);
      s.fact(by, by === 'dadPhone' ? 'dad' : 'mum', 'family', { type: 'entry', item: '1c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'far ahead' } });
      if (!followed) s.ahead(200 - STEP);
    };
    const everybodyBinds = (r: { seen: Awaited<ReturnType<Awaited<ReturnType<typeof world>>['restoredFrom']>>['seen']; wrote: string[] }, person: string, not: string[] = []): void => {
      expect([...r.seen.conflicts].filter((d) => d !== EARLIER.pubkey)).toEqual([]);
      expect(r.seen.devices.get(NEW.pubkey)).toMatchObject({ person, selfBound: true, cut: null });
      expect(r.wrote.map((id) => r.seen.status.get(id)!.kind).filter((kind) => kind !== 'accepted')).toEqual(not);
    };

    it('names the newest version where that version\'s place is known, however far on, and an earlier one where it isn\'t', async () => {
      const near = await world(), far = await world({ old: farAhead() });
      for (const [w, events, opens, names] of [[near, near.s.events, true, 3], [far, far.s.events, true, 3], [near, near.file, true, 2], [near, near.file, false, 1]] as const) { const r = await w.restoredFrom(events, { opens }); expect([r.names, r.newest]).toEqual([names, 3]); everybodyBinds(r, w.dad); }
    });

    it('is bound where the restored phone never got the fact far ahead, and so can\'t tell', async () => {
      const w = await world({ old: farAhead() }), without = w.file.slice(0, -1); expect([w.file.at(-1)!.pubkey, w.file.length - without.length]).toEqual([w.dadPhone, 1]);
      for (const opens of [false, true]) { const r = await w.restoredFrom(without, { opens }); expect(r.said).toEqual({ ok: true, removed: [w.dadPhone] }); expect(r.names).toBeLessThan(r.newest); expect(r.first).toBeLessThan(ROOM); everybodyBinds(r, w.dad); }
    });

    it.each([['no version that lists him opens there: the last one before his first device', false, 1], ['the versions in the file open there: the last of those', true, 2]] as const)('is bound for the others after a fact far ahead, and the managing guardian after it; %s', async (_what, opens, names) => {
      const w = await world({ old: farAhead() }), r = await w.restoredFrom(w.file, { opens });
      expect(r.said).toEqual({ ok: true, removed: [w.dadPhone] });
      expect([r.names, r.newest]).toEqual([names, 3]);
      everybodyBinds(r, w.dad);
      expect(r.seen.devices.get(w.dadPhone)?.by).toBe('identity');
    });

    it('so is the managing guardian\'s own restored phone', async () => {
      const w = await world({ old: farAhead('mumPhone') }), r = await w.restoredFrom(w.file, { who: 'mum' });
      expect(r.said).toEqual({ ok: true, removed: [w.mumPhone] });
      expect([r.names, r.newest]).toEqual([2, 3]);
      everybodyBinds(r, w.mum);
    });

    it('never names a version from which on a device is listed that only another device removed: nobody would bind the phone', async () => {
      // The managing guardian's phone never saw the fact far ahead, so the newest version does here.
      const w = await world({ laptop: 'another device', old: farAhead('dadPhone', false) }), r = await w.restoredFrom(w.file);
      expect(r.said).toMatchObject({ ok: true });
      expect([r.names, r.newest]).toEqual([5, 5]);
      everybodyBinds(r, w.dad);
    });

    it.each([['removed that device', 'the identity', false], ['removes that device in this same recovery', 'nobody yet', true]] as const)('does where the identity %s', async (_how, laptop, now) => {
      for (const old of [undefined, farAhead()]) {
        const w = await world({ laptop, ...(old ? { old } : {}) }), r = await w.restoredFrom(w.file);
        expect(r.said).toEqual({ ok: true, removed: (now ? [w.dadPhone, LAPTOP.pubkey] : [w.dadPhone]).sort() });
        expect([r.names, r.newest]).toEqual([1, 5]);
        everybodyBinds(r, w.dad); expect(r.seen.devices.get(LAPTOP.pubkey)?.by).toBe('identity');
      }
    });

    it('is bound beside a phone that is stuck from an earlier restore, from that phone\'s file', async () => {
      const w = await world({ old: farAhead(), earlier: (s, version) => { s.ahead(200 - STEP); s.selfBind(EARLIER, version); s.removeByIdentity(EARLIER, 'dadPhone', 'dad', '0'); s.batch(EARLIER); s.ahead(STEP - 200); } });
      expect([...(await w.everything()).fathom.snapshot()!.ledger.conflicts]).toEqual([EARLIER.pubkey]);
      const r = await w.restoredFrom([...w.file, ...w.byEarlier], { replaces: [EARLIER.pubkey] });
      expect(r.said).toMatchObject({ ok: true }); expect(r.names).toBeLessThan(r.newest);
      everybodyBinds(r, w.dad); expect(r.seen.conflicts.has(NEW.pubkey)).toBe(false);
    });

    it.each([['the first phone\'s file', false], ['the second\'s', true]] as const)('is bound where a phone from an earlier restore is in use and still listed: it goes with the first, from %s', async (_from, own) => {
      const w = await world({ old: farAhead(), earlierListed: true, earlier: (s, version) => { s.selfBind(EARLIER, version - 1); s.removeByIdentity(EARLIER, 'dadPhone', 'dad', '0'); s.batch(EARLIER); } });
      expect((await w.everything()).fathom.snapshot()!.ledger.devices.get(EARLIER.pubkey)).toMatchObject({ selfBound: true, by: null });
      const r = await w.restoredFrom(own ? [...w.file, ...w.byEarlier] : w.file, own ? { replaces: [EARLIER.pubkey] } : {});
      expect(r.said).toMatchObject({ ok: true, removed: expect.arrayContaining([EARLIER.pubkey]) }); expect(r.names).toBeLessThan(r.newest);
      // From the first phone's file it doesn't know that the second one had closed the first already: its own closing batch for that one is one too many.
      everybodyBinds(r, w.dad, own ? [] : ['beyond-cut']); expect(r.seen.devices.get(EARLIER.pubkey)?.by).toBe('identity');
    });

    it.each([['the old phone\'s file', false], ['a file of the phone that is stuck', true]] as const)('a phone that nobody binds because its place was too early is freed by one more restore, from %s', async (_from, own) => {
      const w = await world({ earlier: (s, version) => {
        s.selfBind(EARLIER, version);
        s.removeByIdentity(EARLIER, 'dadPhone', 'dad', '0');
        s.fact(EARLIER, 'dad', 'family', { type: 'entry', item: '1d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'written on the stuck phone' } });
        s.batch(EARLIER);
      } });
      expect([...(await w.everything()).fathom.snapshot()!.ledger.conflicts]).toEqual([EARLIER.pubkey]);
      const r = await w.restoredFrom(own ? [...w.file, ...w.byEarlier] : w.file, own ? { replaces: [EARLIER.pubkey] } : {});
      expect(r.said).toMatchObject({ ok: true });
      expect(r.seen.devices.get(NEW.pubkey)).toMatchObject({ person: w.dad, selfBound: true, cut: null });
      expect(r.seen.conflicts.has(NEW.pubkey)).toBe(false);
      // What was written on the stuck phone isn't freed with it: only a phone restored from its file shows it.
      expect(r.seen.status.get(w.byEarlier[3]!.id)).toEqual({ kind: 'parked', reason: 'binding-conflict' });
      expect(r.mine.status.get(w.byEarlier[3]!.id)).toEqual(own ? { kind: 'accepted' } : undefined);
      expect(r.wrote.map((id) => r.seen.status.get(id))).toEqual(r.wrote.map(() => ({ kind: 'accepted' })));
    });
  });

  it('dad\'s restored device keeps mum\'s imported rows past 30 days, though her phone is unbound here (spec 05 §6 step 3)', async () => {
    const { s, store, fathom, clock } = await dadRestored();
    const mumPhone = s.fx.devices.mumPhone.pubkey;
    const mine = (await store.parked()).filter((p) => p.author === mumPhone);
    expect(mine.length).toBe(s.events.filter((e) => e.pubkey === mumPhone).length);
    for (const p of mine) expect(p.imported).toBe(true);
    expect(fathom.snapshot()!.ledger.devices.has(mumPhone)).toBe(false);
    // Thirty-one days on, a settle leaves every one of them parked.
    clock.advance(31 * 86_400);
    await fathom.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents });
    expect((await store.parked()).filter((p) => p.author === mumPhone).map((p) => p.id).sort()).toEqual(mine.map((p) => p.id).sort());
  });

  it('refuses a signer that is not the person\'s identity, and asks it nothing', async () => {
    const o = await original();
    const n = await restored(o);
    const dad = fakeSigner({ key: o.s.fx.people.dad.key });
    expect(await recover(n.fathom, { signer: dad })).toEqual({ ok: false, reason: 'signer-not-allowed' });
    expect(dad.requests).toHaveLength(0);
  });

  /** An export of mum's facts made on mum's phone, whose root locks go to `to`, restored on a new device of `to`. */
  async function restoreFrom(s: ReturnType<typeof scenario>, to: 'mum' | 'dad', seed: string, drop: ReadonlySet<string> = new Set(), noLocksFor: readonly ('mum' | 'dad' | 'sam' | 'ada')[] = []) {
    const clock = movingClock();
    const rng = insecureSeededRng(`${seed}-locks`);
    const person = s.fx.people[to];
    const locks = Object.values(s.fx.vaults).filter((v) => !noLocksFor.some((p) => s.fx.people[p].pubkey === v.owner)).map((v) => buildRootLock({ device: s.fx.devices.mumPhone, recipient: person.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
    const src = memoryStore();
    await src.commit({ events: { put: [...s.events.filter((e) => !drop.has(e.id)), ...locks].map((e) => rowOf(e, false)) } });
    const file = await writeExport({ keyStore: memoryKeyStore(), store: src, device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, record: s.fx.record, app: 'fathom-test', rng, clock });
    const store = memoryStore();
    const keyStore = memoryKeyStore();
    const device = newDeviceKey(insecureSeededRng(seed));
    const fathom = await open(store, keyStore, device, person.pubkey, clock);
    const signer = fakeSigner({ key: person.key });
    expect((await restore({ file, signer, fathom, store, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, keyStore })).ok).toBe(true);
    return { store, keyStore, device, fathom, signer, clock };
  }

  // The carrier rule binds a never-batched old device through its closing batch (see the ledger test of that name), and
  // here the record's anchor (05 §3) is a `family` fact of that old device, accepted only once recovery binds it. Save
  // picks `l` from every opened fact held, parked ones included (05 §3 "Choosing `l` when saving"), so the new `device`
  // fact sits above that anchor and the settle loop agrees on one outcome (02 §4 rule 6).
  it('an old device that never had a batch and holds the anchor: closed, removed and every old fact kept', async () => {
    const s = scenario();
    const mumPhone = s.fx.devices.mumPhone.pubkey;
    const mum = s.fx.people.mum.pubkey;
    s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(mumPhone), op: 'create', set: { device: mumPhone, label: 'Phone', platform: 'web', record_version: 1 } });
    // Both record versions, so the restored device knows the version the old device's self-binding names.
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    const e = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'never batched' } });
    const n = await restoreFrom(s, 'mum', 'recover-unbatched');
    const before = n.fathom.snapshot()!;
    expect(before.ledger.status.get(e.id)).toEqual({ kind: 'parked', reason: 'unknown-device' });
    // The parked facts count for `l` (05 §3), the folded high-water mark does not.
    expect(BigInt(before.ledger.openedHighWater)).toBeGreaterThan(BigInt(before.highWater));
    const r = await recover(n.fathom, { signer: n.signer });
    expect(r).toEqual({ ok: true, removed: [mumPhone] });
    const snap = n.fathom.snapshot()!;
    const chain = snap.ledger.chainFor(mumPhone, mum);
    expect(chain).toHaveLength(1);
    expect(snap.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut: `1:${chain[0]!.eventId}` });
    for (const ev of s.events.filter((x) => x.pubkey === mumPhone)) expect(snap.ledger.status.get(ev.id)).toEqual({ kind: 'accepted' });
    expect(snap.ledger.facts.get(e.id)?.batchN).toBe(1);
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: mum, selfBound: true, cut: null });
    expect(snap.model.items.get(itemKey(mum, '0a'.repeat(16), 'entry'))?.result.state?.fields.text).toBe('never batched');
  });

  // spec 02 §4: cut `0` (no batch stays valid) is what recovery asks for when the old device has no batch and nothing to
  // close. With not even its `device` create held, the removal is an edit of an item this device has never seen: the
  // ledger counts it (rule 1), and 05 §3 makes a save whose only effect is to carry an identity removal valid without
  // the create, so recovery goes through.
  it('cut 0 for an old device of which nothing is held: the removal is carried and counted, this device self-binds', async () => {
    const s = scenario();
    s.selfBind('mumPhone');
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[1] } });
    const n = await restoreFrom(s, 'dad', 'recover-zero');
    const dadPhone = s.fx.devices.dadPhone.pubkey;
    const dad = s.fx.people.dad.pubkey;
    let removal: { template: { tags: string[][] } } | null = null;
    let close: unknown = null;
    const signer = { ...n.signer, signEvent: async (t: Parameters<typeof n.signer.signEvent>[0]) => {
      const queued = JSON.parse((await readSealedMeta(n.store, n.keyStore, META.signQueue)) ?? '{}') as Record<string, string>;
      removal ??= JSON.parse(queued[`signq:${n.signer.pubkey}:${recoveryQueueIds.remove(dadPhone)}`] ?? 'null') as typeof removal;
      close ??= queued[`signq:${n.signer.pubkey}:${recoveryQueueIds.close(dadPhone)}`] ?? null;
      return n.signer.signEvent(t);
    } };
    const r = await recover(n.fathom, { signer });
    expect(r).toEqual({ ok: true, removed: [dadPhone] });
    expect(removal!.template.tags[1]).toEqual(['cut', '0']);
    expect(close).toBeNull();
    const snap = n.fathom.snapshot()!;
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: dad, selfBound: true, cut: null });
    const carrier = [...snap.ledger.facts.values()].find((f) => f.author === n.device.pubkey && f.content.type === 'device' && f.content.op === 'edit')!;
    expect(carrier.content.set?.removal).toMatchObject({ by: 'identity', cut: '0' });
    expect(snap.ledger.status.get(carrier.id)).toEqual({ kind: 'accepted' });
  });

  // The same gap with other facts of the old device held (parked `unknown-device`: they can't count without the binding).
  // spec 02 §2: a listed device whose `device` fact isn't held gets no closing batch, whatever else is held from it; its cut
  // is its last valid batch, or 0. Here that is its first batch (the chain is read from the batch facts held), not a new one.
  it('an old device whose `device` create is missing but whose later facts are held: no closing batch, cut at its last valid batch, and recovery goes through', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[1] } });
    s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after the batch' } });
    const dadPhone = s.fx.devices.dadPhone.pubkey;
    const dad = s.fx.people.dad.pubkey;
    const create = s.events.find((e) => e.pubkey === dadPhone && readFactTags(e)?.counter === 1)!;
    const n = await restoreFrom(s, 'dad', 'recover-no-create', new Set([create.id]));
    expect(n.fathom.snapshot()!.ledger.devices.get(dadPhone)).toBeUndefined();
    const before = n.fathom.snapshot()!;
    const heldFromDad = s.events.filter((e) => e.pubkey === dadPhone && e.id !== create.id);
    expect(heldFromDad.length).toBeGreaterThan(0);
    expect(heldFromDad.some((e) => { const st = before.ledger.status.get(e.id); return st?.kind === 'parked' && st.reason === 'unknown-device'; })).toBe(true);
    expect(await recover(n.fathom, { signer: n.signer })).toEqual({ ok: true, removed: [dadPhone] });
    const snap = n.fathom.snapshot()!;
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: dad, selfBound: true, cut: null });
    const mine = [...snap.ledger.facts.values()].filter((f) => f.author === n.device.pubkey);
    expect(mine.filter((f) => f.content.type === 'batch')).toHaveLength(1); // the covering batch only: no closing batch
    const carrier = mine.find((f) => f.content.type === 'device' && f.content.op === 'edit')!;
    expect(carrier.content.set?.removal).toMatchObject({ by: 'identity', cut: `1:${before.ledger.chainFor(dadPhone, dad)[0]!.eventId}` });
    expect(snap.ledger.status.get(carrier.id)).toEqual({ kind: 'accepted' });
  });

  // spec 02 §2 "Closing batches are chained": a device's unbatched facts are covered by as many closing batches as the batch limit
  // (03 §3, 300) needs, so a recovery never cuts away a saved fact (M2 final review B1).
  /** Mum's phone with `count` entries after its last batch (it never batched them), restored on a new device of mum. */
  async function unbatchedMum(count: number, seed: string, exact = false) {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    // `exact`: `count` is the number of counters past the end of the held chain (batch 1 covers the first counter only), whatever the family set-up wrote already.
    const already = exact ? s.events.filter((e) => e.pubkey === s.fx.devices.mumPhone.pubkey).length - 1 : 0;
    for (let i = 0; i < count - already; i++) s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: (i + 1).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `entry ${i}` } });
    const n = await restoreFrom(s, 'mum', seed);
    return { s, n };
  }

  it.each([350, 1000])('%i unbatched facts of the old device: chained closing batches cover every one, and the cut names the last (spec 02 §2, 03 §3; M2 final review B1)', async (count) => {
    const { s, n } = await unbatchedMum(count, `recover-chain-${count}`);
    const mumPhone = s.fx.devices.mumPhone.pubkey;
    const mum = s.fx.people.mum.pubkey;
    const before = n.fathom.snapshot()!;
    const heldChain = before.ledger.chainFor(mumPhone, mum);
    const lastEnd = heldChain[heldChain.length - 1]!.range[1];
    const maxC = Math.max(...s.events.filter((e) => e.pubkey === mumPhone).map((e) => readFactTags(e)!.counter));
    const closings = Math.ceil((maxC - lastEnd) / 300);
    expect(closings).toBeGreaterThanOrEqual(2);

    expect(await recover(n.fathom, { signer: n.signer })).toEqual({ ok: true, removed: [mumPhone] });
    const snap = n.fathom.snapshot()!;
    const chain = snap.ledger.chainFor(mumPhone, mum);
    expect(chain).toHaveLength(heldChain.length + closings);
    chain.forEach((b, i) => {
      expect(b.n).toBe(i + 1);
      if (i > 0) expect(b.range[0]).toBe(chain[i - 1]!.range[1] + 1);
      expect(b.range[1] - b.range[0] + 1).toBeLessThanOrEqual(300);
    });
    expect(snap.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut: `${chain.length}:${chain[chain.length - 1]!.eventId}` });
    // Nothing is cut away: every fact of the old device is accepted, and every entry stays visible.
    for (const e of s.events.filter((x) => x.pubkey === mumPhone)) expect(snap.ledger.status.get(e.id), e.id).toEqual({ kind: 'accepted' });
    for (const i of [0, count - 1]) expect(snap.model.items.get(itemKey(mum, (i + 1).toString(16).padStart(32, '0'), 'entry'))?.result.state?.fields.text).toBe(`entry ${i}`);
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: mum, selfBound: true, cut: null });
    // The queue is clean, and no row is beyond the cut.
    expect(JSON.parse((await readSealedMeta(n.store, n.keyStore, META.signQueue)) ?? '{}')).toEqual({});
    expect([...snap.ledger.status.values()].filter((v) => v.kind === 'beyond-cut')).toEqual([]);
  }, 180_000);

  // 03 §3: at most 300 counters per batch. 300 counters past the chain end need one closing batch, 301 need two (M2 re-check T1).
  it.each([[300, 1], [301, 2]])('exactly %i counters past the held chain: %i closing batch(es), every fact kept', async (span, closings) => {
    const { s, n } = await unbatchedMum(span, `recover-boundary-${span}`, true);
    const mumPhone = s.fx.devices.mumPhone.pubkey;
    const mum = s.fx.people.mum.pubkey;
    const heldChain = n.fathom.snapshot()!.ledger.chainFor(mumPhone, mum);
    const maxC = Math.max(...s.events.filter((e) => e.pubkey === mumPhone).map((e) => readFactTags(e)!.counter));
    expect(maxC - heldChain[heldChain.length - 1]!.range[1]).toBe(span);
    expect(await recover(n.fathom, { signer: n.signer })).toEqual({ ok: true, removed: [mumPhone] });
    const snap = n.fathom.snapshot()!;
    const chain = snap.ledger.chainFor(mumPhone, mum);
    expect(chain).toHaveLength(heldChain.length + closings);
    expect(chain.slice(heldChain.length).map((b) => b.range[1] - b.range[0] + 1)).toEqual(closings === 1 ? [300] : [300, 1]);
    for (const e of s.events.filter((x) => x.pubkey === mumPhone)) expect(snap.ledger.status.get(e.id), e.id).toEqual({ kind: 'accepted' });
  }, 120_000);

  it('chained closing batches: with the signer asleep the same templates stay queued, and they finish once it answers (spec 03 §3)', async () => {
    const { s, n } = await unbatchedMum(350, 'recover-chain-asleep');
    const mumPhone = s.fx.devices.mumPhone.pubkey;
    const mum = s.fx.people.mum.pubkey;
    let awake = false;
    const signer = fakeSigner({ key: s.fx.people.mum.key, available: () => awake });
    expect(await recover(n.fathom, { signer })).toEqual({ ok: false, reason: 'waiting-for-signer' });
    const queued = JSON.parse((await readSealedMeta(n.store, n.keyStore, META.signQueue))!) as Record<string, string>;
    const templateOf = (id: string) => (JSON.parse(queued[`signq:${mum}:${id}`]!) as { template: { kind: number; created_at: number; tags: string[][]; content: string } }).template;
    const first = templateOf(recoveryQueueIds.close(mumPhone));
    const second = templateOf(recoveryQueueIds.close(mumPhone, 1));
    expect(queued[`signq:${mum}:${recoveryQueueIds.close(mumPhone, 2)}`]).toBeUndefined();
    // The second batch is chained to the first by the id the first will have once signed.
    expect(second.tags.find((t) => t[0] === 'prev')![1]).toBe(getEventHash({ ...first, pubkey: mum }));
    awake = true;
    n.clock.advance(301);
    expect((await recover(n.fathom, { signer })).ok).toBe(true);
    const chain = n.fathom.snapshot()!.ledger.chainFor(mumPhone, mum);
    expect(chain.slice(-2).map((b) => b.eventId)).toEqual([getEventHash({ ...first, pubkey: mum }), getEventHash({ ...second, pubkey: mum })]);
  });

  // spec 02 §2: "A recovery round that makes no progress stops with its reason and is retried on request, never looping silently" (M2 final review F2).
  it('a listed old device whose `device` fact is held but can never bind: the round stops with a final reason, and asking again gives the same', async () => {
    const s = scenario();
    s.selfBind('mumPhone');
    // Dad's phone self-bound against a record version no accepted record has: its `device` fact opens but never binds it (05 §3).
    s.selfBind('dadPhone', 9);
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[1] } });
    s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'after the batch' } });
    const dadPhone = s.fx.devices.dadPhone.pubkey;
    const n = await restoreFrom(s, 'dad', 'recover-stuck');
    expect(n.fathom.snapshot()!.ledger.devices.get(dadPhone)).toBeUndefined();
    expect(n.fathom.snapshot()!.ledger.deviceFactSeen(dadPhone, s.fx.people.dad.pubkey)).toBe(true);
    const r = await recover(n.fathom, { signer: n.signer });
    expect(r).toMatchObject({ ok: false, final: true });
    expect((r as { reason: string }).reason).toMatch(/^stuck:/);
    // Nothing is left half done: the sealed set is dropped, and a second call (on request) is refused the same way.
    expect(await n.store.meta(META.recovery)).toBeNull();
    expect(await recover(n.fathom, { signer: n.signer })).toEqual(r);
    expect(n.fathom.snapshot()!.ledger.devices.get(n.device.pubkey)).toBeUndefined();
  });

  // spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up", §4 (a guardian may remove a child's device).
  it('a guardian\'s re-key or restore removes the child-profile devices the replaced device set up, by the guardian\'s identity', async () => {
    const o = await original();
    const mum = o.s.fx.people.mum;
    const { mumPhone, samPhone, tabletSam, tabletAda, dadPhone } = o.s.fx.devices;
    const n = await restored(o, 'recover-children');
    const snap0 = n.fathom.snapshot()!;
    for (const d of [samPhone, tabletSam, tabletAda]) expect(snap0.ledger.devices.get(d.pubkey)?.by).not.toBe('identity');
    const replaces = [mumPhone.pubkey, samPhone.pubkey, tabletSam.pubkey, tabletAda.pubkey];
    const r = await recover(n.fathom, { signer: fakeSigner({ key: mum.key }), replaces });
    expect(r.ok).toBe(true);
    expect(r.ok && [...r.removed].sort()).toEqual([...replaces].sort());
    const snap = n.fathom.snapshot()!;
    for (const d of replaces) expect(snap.ledger.devices.get(d), d).toMatchObject({ by: 'identity' });
    // Another guardian's device and its binding are untouched.
    expect(snap.ledger.devices.get(dadPhone.pubkey)?.by).not.toBe('identity');
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: mum.pubkey, selfBound: true, cut: null });
    // The child's devices are removed by mum's identity: the removal events are signed by it.
    const removals = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'device' && f.author === n.device.pubkey && typeof (f.content.set as { removal?: { event?: { pubkey?: string } } } | undefined)?.removal?.event?.pubkey === 'string');
    expect(removals).toHaveLength(4);
    for (const f of removals) expect((f.content.set as { removal: { event: { pubkey: string } } }).removal.event.pubkey).toBe(mum.pubkey);
    expect(snap.ledger.devices.get(tabletSam.pubkey)?.person).toBe(o.s.fx.people.sam.pubkey);
    // A repeat names devices the identity has already removed: it only binds, removing nothing again.
    expect(await recover(n.fathom, { signer: fakeSigner({ key: mum.key }), replaces })).toEqual({ ok: true, removed: [] });
  });

  it('refuses a child device bound by another guardian\'s device, a child device named without the device that set it up, and an adult\'s device (spec 02 §2, §4)', async () => {
    const s = scenario();
    s.selfBind('mumPhone');
    s.selfBind('dadPhone');
    s.bindChild('mumPhone', 'tabletSam');
    s.bindChild('dadPhone', 'tabletAda');
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    const n = await restoreFrom(s, 'mum', 'recover-child-refusals');
    const { mumPhone, dadPhone, tabletSam, tabletAda } = s.fx.devices;
    const mum = s.fx.people.mum;
    const snap = n.fathom.snapshot()!;
    expect(snap.ledger.devices.get(tabletAda.pubkey)?.person).toBe(s.fx.people.ada.pubkey);
    const refused = { ok: false, reason: 'invalid-replaces' };
    const signer = () => fakeSigner({ key: mum.key });
    // Ada's device was set up by dad's phone, not by a device of mum's that is replaced.
    expect(await recover(n.fathom, { signer: signer(), replaces: [mumPhone.pubkey, tabletAda.pubkey] })).toEqual(refused);
    expect(await recover(n.fathom, { signer: signer(), replaces: [mumPhone.pubkey, dadPhone.pubkey, tabletAda.pubkey] })).toEqual(refused);
    // Sam's tablet is mum's phone's, but mum's phone is not named.
    expect(await recover(n.fathom, { signer: signer(), replaces: [tabletSam.pubkey] })).toEqual(refused);
    // An adult's device.
    expect(await recover(n.fathom, { signer: signer(), replaces: [mumPhone.pubkey, dadPhone.pubkey] })).toEqual(refused);
    // Nothing was asked or queued by the refusals; the right set still goes through.
    expect(await recover(n.fathom, { signer: signer(), replaces: [mumPhone.pubkey, tabletSam.pubkey] })).toEqual({ ok: true, removed: [mumPhone.pubkey, tabletSam.pubkey].sort() });
    expect(n.fathom.snapshot()!.ledger.devices.get(tabletAda.pubkey)?.by).not.toBe('identity');
  });

  // spec 02 §2 "A guardian's recovery also removes the child devices the replaced device set up", 06 §4 batch row: a linked guardian carries and signs the child device's closing batches.
  it('a linked child\'s 350 unbatched facts are all kept after the guardian\'s re-key or restore (chained closing batches signed by the guardian)', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    for (let i = 0; i < 350; i++) s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: (i + 1).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `sam ${i}` } });
    const n = await restoreFrom(s, 'mum', 'recover-child-350');
    const { mumPhone, tabletSam } = s.fx.devices;
    const sam = s.fx.people.sam.pubkey;
    const mum = s.fx.people.mum;
    expect(await recover(n.fathom, { signer: n.signer, replaces: [mumPhone.pubkey, tabletSam.pubkey] })).toEqual({ ok: true, removed: [mumPhone.pubkey, tabletSam.pubkey].sort() });
    const snap = n.fathom.snapshot()!;
    const chain = snap.ledger.chainFor(tabletSam.pubkey, sam);
    expect(chain.length).toBeGreaterThanOrEqual(2);
    expect(chain.every((b) => b.signer === mum.pubkey)).toBe(true);
    expect(snap.ledger.devices.get(tabletSam.pubkey)).toMatchObject({ by: 'identity', cut: `${chain.length}:${chain[chain.length - 1]!.eventId}` });
    for (const e of s.events.filter((x) => x.pubkey === tabletSam.pubkey)) expect(snap.ledger.status.get(e.id), e.id).toEqual({ kind: 'accepted' });
    for (const i of [0, 349]) expect(snap.model.items.get(itemKey(sam, (i + 1).toString(16).padStart(32, '0'), 'entry'))?.result.state?.fields.text).toBe(`sam ${i}`);
    expect([...snap.ledger.status.values()].filter((v) => v.kind === 'beyond-cut')).toEqual([]);
  });

  it('a child with no link from this guardian is left out of the identity removals; the person\'s own recovery finishes and willCut counts its facts (spec 02 §2, §4 rule 7)', async () => {
    const s = scenario({}, { noLink: [['sam', 'mum']] });
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    for (let i = 0; i < 5; i++) s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: (i + 1).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `sam ${i}` } });
    const n = await restoreFrom(s, 'mum', 'recover-child-unlinked');
    const { mumPhone, tabletSam } = s.fx.devices;
    const r = await recover(n.fathom, { signer: n.signer, replaces: [mumPhone.pubkey, tabletSam.pubkey] });
    expect(r).toEqual({ ok: true, removed: [mumPhone.pubkey], willCut: [{ device: tabletSam.pubkey, count: 5, why: 'unlinked-child' }] });
    const snap = n.fathom.snapshot()!;
    expect(snap.ledger.devices.get(mumPhone.pubkey)?.by).toBe('identity');
    expect(snap.ledger.devices.get(tabletSam.pubkey)?.by).not.toBe('identity');
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: s.fx.people.mum.pubkey, selfBound: true });
  });


  // spec 02 §2 "Closing batches are chained", §4 rule 7, 06 §4 batch row: a linked guardian closes a child's device (the app's "Set up again" for a profile whose key it does not hold).
  it('closeChildDevice: a linked guardian signs chained closing batches over the child device\'s 350 held facts and the identity removal at the last; a repeat stores nothing more', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    for (let i = 0; i < 350; i++) s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: (i + 1).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `sam ${i}` } });
    const n = await restoreFrom(s, 'mum', 'close-child-350');
    const { mumPhone, tabletSam } = s.fx.devices;
    const sam = s.fx.people.sam.pubkey;
    const mum = s.fx.people.mum;
    // Mum's new device binds first (her own old phone only: Sam's tablet stays live and unremoved).
    expect(await recover(n.fathom, { signer: n.signer, replaces: [mumPhone.pubkey] })).toEqual({ ok: true, removed: [mumPhone.pubkey] });
    const held = n.fathom.snapshot()!.ledger.chainFor(tabletSam.pubkey, sam);
    const r = await n.fathom.closeChildDevice(n.signer, tabletSam.pubkey);
    expect(r).toMatchObject({ ok: true });
    const snap = n.fathom.snapshot()!;
    const chain = snap.ledger.chainFor(tabletSam.pubkey, sam);
    expect(chain.length).toBeGreaterThanOrEqual(held.length + 2);
    expect(chain.slice(held.length).every((b) => b.signer === mum.pubkey)).toBe(true);
    expect(r.ok && r.cut).toBe(`${chain.length}:${chain[chain.length - 1]!.eventId}`);
    expect(r.ok && r.batches).toBe(chain.length - held.length);
    // The device is removed by the guardian's identity at the last closing batch, and every fact of the child device is covered and kept.
    expect(snap.ledger.devices.get(tabletSam.pubkey)).toMatchObject({ by: 'identity', cut: r.ok ? r.cut : '' });
    for (const e of s.events.filter((x) => x.pubkey === tabletSam.pubkey)) expect(snap.ledger.status.get(e.id), e.id).toEqual({ kind: 'accepted' });
    expect([...snap.ledger.status.values()].filter((v) => v.kind === 'beyond-cut')).toEqual([]);
    const maxC = Math.max(...s.events.filter((e) => e.pubkey === tabletSam.pubkey).map((e) => readFactTags(e)!.counter));
    expect(chain[chain.length - 1]!.range[1]).toBe(maxC);
    // The closing batches are carried by this device in the child's own tier.
    const carriers = [...snap.ledger.facts.values()].filter((f) => f.author === n.device.pubkey && f.content.type === 'batch' && chain.some((b) => b.eventId !== '' && JSON.stringify(f.content.set).includes(b.eventId)));
    expect(carriers.length).toBeGreaterThanOrEqual(chain.length - held.length);
    // Idempotent: the same chain, nothing stored twice.
    const again = await n.fathom.closeChildDevice(n.signer, tabletSam.pubkey);
    expect(again).toEqual({ ok: true, cut: r.ok ? r.cut : '', batches: 0 });
    expect(n.fathom.snapshot()!.ledger.chainFor(tabletSam.pubkey, sam)).toHaveLength(chain.length);
  }, 120_000);

  it('closeChildDevice: refuses without a 4465 link, for an adult\'s device and for a device already removed; nothing is asked or stored', async () => {
    const s = scenario({}, { noLink: [['sam', 'mum']] });
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    for (let i = 0; i < 3; i++) s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: (i + 1).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `sam ${i}` } });
    const n = await restoreFrom(s, 'mum', 'close-child-unlinked');
    const { mumPhone, tabletSam, dadPhone } = s.fx.devices;
    expect(await recover(n.fathom, { signer: n.signer, replaces: [mumPhone.pubkey] })).toEqual({ ok: true, removed: [mumPhone.pubkey] });
    const before = n.fathom.snapshot()!.ledger.facts.size;
    expect(await n.fathom.closeChildDevice(n.signer, tabletSam.pubkey)).toEqual({ ok: false, reason: 'not-linked' });
    expect(await n.fathom.closeChildDevice(n.signer, dadPhone.pubkey)).toEqual({ ok: false, reason: 'not-a-child-device' });
    expect(await n.fathom.closeChildDevice(n.signer, 'zz')).toEqual({ ok: false, reason: 'not-a-child-device' });
    expect(n.fathom.snapshot()!.ledger.facts.size).toBe(before);
    expect(JSON.parse((await readSealedMeta(n.store, n.keyStore, META.signQueue)) ?? '{}')).toEqual({});
  });

  /** A recovery port over a restored session with a queue that signs by hand, to reach the cases the real queue cannot (it rejects an altered answer itself). */
  function fakePort(n: Awaited<ReturnType<typeof restored>>, signer: IdentitySigner, person: string, o: { writeTierHeld?: boolean; alterClosing?: boolean } = {}) {
    const items = new Map<string, QueueItem>();
    const forgotten: string[] = [];
    const enqueued: string[] = [];
    const queue: SignQueue = {
      enqueue: async (id, label, template) => {
        enqueued.push(id);
        const item: QueueItem = { id, label, template, state: 'waiting', requestedAt: null, attempts: 0, signed: null };
        items.set(id, item);
        return item;
      },
      drain: async () => {
        for (const item of items.values()) {
          if (item.state === 'signed') continue;
          const t = o.alterClosing && item.template.kind === 4461 ? { ...item.template, created_at: item.template.created_at + 1 } : item.template;
          items.set(item.id, { ...item, state: 'signed', signed: await signer.signEvent(t) });
        }
      },
      retry: async () => {},
      get: async (id) => items.get(id) ?? null,
      list: async () => [...items.values()],
      forget: async (id) => void items.delete(id),
    };
    const port: RecoveryPort = {
      device: n.device.pubkey,
      epochHeld: () => true,
      person,
      rng: insecureSeededRng('fake-port'),
      nowSeconds: () => NOW,
      snapshot: () => n.fathom.snapshot(),
      queue,
      forget: async (ids) => void forgotten.push(...ids),
      locked: (fn) => fn(),
      allRows: async () => { const all = await n.store.readAll(); return [...all.events, ...all.parked]; },
      epochNow: () => null,
      olderEpoch: async () => null,
      factRows: async (author) => {
        const all = await n.store.readAll();
        return [...all.events, ...all.parked].filter((r) => r.author === author).flatMap((r) => {
          const ev = verifySignedEvent(parseWire(r.wire));
          const t = ev ? readFactTags(ev) : null;
          return ev && t ? [{ id: ev.id, wire: r.wire, kind: ev.kind, author, v: t.tierId, c: t.counter, authored: false, storedAt: 0 }] : [];
        });
      },
      deletedRows: (author) => n.store.deletedRows(author),
      latestRelaySec: async () => null,
      restoreIncomplete: async () => false,
      ownRootHeld: () => true,
      writeTierHeld: () => o.writeTierHeld ?? true,
      pending: async () => null,
      setPending: async () => {},
      seal: async () => ({ ok: false, reason: 'refused', detail: 'fake' }),
      save: async () => ({ ok: false, reason: 'refused', detail: 'fake' }),
    };
    return { port, enqueued, forgotten };
  }

  it('a child\'s device is left out where no key of the child\'s own tier is held, and the person\'s own old device is still removed (02 §2)', async () => {
    const o = await original();
    const n = await restored(o, 'recover-child-no-tier');
    const { mumPhone, tabletSam } = o.s.fx.devices;
    const signer = fakeSigner({ key: o.s.fx.people.mum.key });
    const f = fakePort(n, signer, o.s.fx.people.mum.pubkey, { writeTierHeld: false });
    // It gets as far as the save, which this port refuses.
    expect(await runRecovery(f.port, signer, { replaces: [mumPhone.pubkey, tabletSam.pubkey] })).toEqual({ ok: false, reason: 'seal:refused:fake' });
    expect(f.enqueued).toContain(recoveryQueueIds.remove(mumPhone.pubkey)); expect(f.enqueued.filter((id) => id.includes(tabletSam.pubkey))).toEqual([]);
  });

  it('a signer that answers with something other than what was asked: cut-mismatch is final, and the items are forgotten so a request builds them anew (M2 re-check R1)', async () => {
    const o = await original();
    const n = await restored(o, 'recover-cut-mismatch');
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const signer = fakeSigner({ key: o.s.fx.people.mum.key });
    const f = fakePort(n, signer, o.s.fx.people.mum.pubkey, { alterClosing: true });
    expect(await runRecovery(f.port, signer, {})).toEqual({ ok: false, reason: 'cut-mismatch', final: true });
    expect(f.forgotten).toEqual([recoveryQueueIds.close(mumPhone), recoveryQueueIds.remove(mumPhone)]);
  });

  // Review G1-01, spec 03 §3: a refusal is retried only when the person asks, so the person's press must be able to retry: it re-arms the refused items.
  it('a refused recovery stays refused on its own, and after the person\'s press (retryRefusedSigning) is asked again and completes', async () => {
    const o = await original();
    const n = await restored(o, 'recover-refused-once');
    let approve = false;
    const signer = fakeSigner({ key: o.s.fx.people.mum.key, approve: () => approve });
    expect(await recover(n.fathom, { signer })).toEqual({ ok: false, reason: 'signer-refused' });
    approve = true;
    // No press: the refused items are not asked again.
    expect(await recover(n.fathom, { signer })).toEqual({ ok: false, reason: 'signer-refused' });
    await n.fathom.retryRefusedSigning(signer);
    expect((await recover(n.fathom, { signer })).ok).toBe(true);
    expect(n.fathom.snapshot()!.ledger.devices.get(n.device.pubkey)?.person).toBe(o.s.fx.people.mum.pubkey);
  });

  it('closeChildDevice refused once completes after the person\'s press', async () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
    for (let i = 0; i < 3; i++) s.fact('tabletSam', 'sam', 'own', { type: 'entry', item: (i + 1).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `sam ${i}` } });
    const n = await restoreFrom(s, 'mum', 'close-child-refused');
    const { mumPhone, tabletSam } = s.fx.devices;
    expect((await recover(n.fathom, { signer: n.signer, replaces: [mumPhone.pubkey] })).ok).toBe(true);
    let approve = false;
    const signer = fakeSigner({ key: s.fx.people.mum.key, approve: () => approve });
    expect(await n.fathom.closeChildDevice(signer, tabletSam.pubkey)).toEqual({ ok: false, reason: 'signer-refused' });
    approve = true;
    expect(await n.fathom.closeChildDevice(signer, tabletSam.pubkey)).toEqual({ ok: false, reason: 'signer-refused' });
    await n.fathom.retryRefusedSigning(signer);
    expect(await n.fathom.closeChildDevice(signer, tabletSam.pubkey)).toMatchObject({ ok: true });
    expect(n.fathom.snapshot()!.ledger.devices.get(tabletSam.pubkey)).toMatchObject({ by: 'identity' });
  }, 60_000);
});
