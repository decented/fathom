import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex, utf8 } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { wireJson } from '../events/wire';
import { acceptedKeyPrimitives, loadKeyRing, rootKeyName, rootsIndexName } from '../keys/keyring';
import * as ringModule from '../keys/keyring';
import { epochId, tierKey } from '../keys/vault';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, metaKeyName } from '../keys/meta-seal';
import { rootFingerprint } from '../keys/vault';
import { foldedConfigs } from '../keys/vault-configs';
import { OpeningScope, openingAborted } from '../opening';
import { inProcessLocks, insecureSeededRng, memoryKeyStore, type Rng } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META, type StoreTestHooks } from '../store/store';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { captureDeviceSetupChain } from './device-setup-chain';
import { encodeDeviceSetupQr, parseDeviceSetupQr } from './device-setup-qr';
import { buildDeviceSetupHello } from './device-setup-message';
import type { DeviceSetupSourceInput } from './device-setup-source-work';
import { createDeviceSetupSourceLeases } from './device-setup-source-leases';
import { captureDeviceSetupSourceTranscript } from './device-setup-source-transcript';
import { DeviceSetupReads, loadDeviceSetupMetadata } from './device-setup-store';

const NOW = 1800000000, cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
async function harness(native = false, rng: Rng = insecureSeededRng('source-issue'), source: 'normal' | 'identity' | 'unbound' | 'child' = 'normal', tombstone = false) {
  const s = scenario(); s.standardFamily();
  // A confirmed tombstone, stored at NOW: its 7-day hold (05 §7) runs out a week later, when the next settle writes its barrier.
  if (tombstone) {
    s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '83'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'to be erased' } }); s.batch('dadPhone');
    s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '83'.repeat(16), op: 'tombstone' }); s.batch('dadPhone');
  }
  if (source === 'identity') s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(s.fx.people.sam.pubkey), op: 'create',
    set: { device: s.fx.people.sam.pubkey, label: 'Mistaken identity device', platform: 'web' } });
  const device = source === 'identity' ? s.fx.people.sam.key : source === 'unbound' ? newDeviceKey(insecureSeededRng('unbound-source'))
    : source === 'child' ? s.fx.devices.samPhone : s.fx.devices.mumPhone;
  const person = source === 'child' ? s.fx.people.sam.pubkey : s.fx.people.mum.pubkey, keys = memoryKeyStore(), hooks: StoreTestHooks = {};
  const store = native ? await (await import('../../platform/idb/idb-store')).openIdbStore({ factory: new IDBFactory(), devicePubkey: device.pubkey, hooks }) : memoryStore(hooks);
  for (const vault of Object.values(s.fx.vaults)) {
    const fp = rootFingerprint(vault.root); await keys.put(rootKeyName(vault.vaultId, fp), fromHex(vault.root, 32)); await keys.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([fp])));
  }
  const seed = { anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: JSON.stringify(s.fx.recordEvents.map(wireJson)) };
  await store.commit({ events: { put: s.events.map(event => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: readFactTags(event)!.tierId, c: readFactTags(event)!.counter, authored: event.pubkey === device.pubkey, storedAt: NOW })) },
    meta: await sealedMeta(keys, { [META.anchor]: seed.anchor, [META.familyId]: seed.familyId, [META.records]: seed.records,
      [META.counter]: String(Math.max(0, ...s.events.filter(event => event.pubkey === device.pubkey).map(event => readFactTags(event)!.counter))) }) });
  let time = NOW; const clock = { nowSeconds: () => time }, locks = inProcessLocks(), writeLock = 'fathom-write-' + dbName(device.pubkey);
  const core = await openFathom({ store, keyStore: keys, locks, device, person, signer: null, rng, clock }), snapshot = core.snapshot()!;
  const actual = await loadKeyRing({ records: [snapshot.ledger.record], keyStore: keys, record: snapshot.ledger.record, vaultConfigs: foldedConfigs(snapshot), recipientPerson: person });
  const makeLeases = () => createDeviceSetupSourceLeases(() => {
    const value = core.snapshot(); return value ? { snapshot: value, session: core.keyAccessRevision.split(':')[0]!, revision: core.keyAccessRevision } : null;
  });
  let leases = makeLeases();
  cleanups.push(async () => { leases.revoke(); actual.close(); await core.close(); await store.close(); });
  function invocation() {
    const scope = new OpeningScope(), frozen = core.snapshot()!, revision = core.keyAccessRevision;
    const check = () => { scope.check(); if (!core.writable || core.snapshot() !== frozen || core.keyAccessRevision !== revision) throw openingAborted(); };
    const locked = <T>(run: (args: DeviceSetupSourceInput) => Promise<T>): Promise<T> => locks.withLock(writeLock, async () => {
      check(); return run({ snapshot: frozen, person, device, actual, keyStore: keys, keyPrimitives: acceptedKeyPrimitives,
        rawStore: store, seed, chain: s.fx.recordEvents.map(wireJson), clock, rng, leases, scope, check });
    });
    return { scope,
      run: () => locked(async args => { const { issueDeviceSetupSource } = await import('./device-setup-source-issue'); check(); return issueDeviceSetupSource(args); }),
      hello: (wire: unknown) => locked(async args => { const { acceptDeviceSetupSourceHello } = await import('./device-setup-source-hello'); check(); return acceptDeviceSetupSourceHello(args, wire); }),
    };
  }
  async function cold(seal = false) {
    const scope = new OpeningScope(), vault = createMetaVault(await keys.get(metaKeyName), seal ? insecureSeededRng('source-cold-fixture') : null), codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
    const reads = new DeviceSetupReads(store, scope, () => {}), loaded = await loadDeviceSetupMetadata(reads, codec);
    cleanups.push(async () => { scope.cancel(); await reads.drain(); vault.wipe(); }); return { scope, vault, codec, loaded };
  }
  return { s, device, person, keys, store, hooks, core, actual, clock, locks, writeLock, invocation, cold,
    get leases() { return leases; }, coldLeases() { leases.revoke(); leases = makeLeases(); }, get time() { return time; }, set time(value: number) { time = value; } };
}


function hello(h: Awaited<ReturnType<typeof harness>>, code: string, target = newDeviceKey(insecureSeededRng('source-hello-target')), nonce = 'first') {
  const scope = new OpeningScope(); cleanups.push(() => { target.secretKey.fill(0); });
  try { return { target, ...buildDeviceSetupHello({ device: target, recipient: h.device.pubkey, code, rng: insecureSeededRng('hello-' + nonce), clock: h.clock, scope, check: () => {} }) }; }
  finally { scope.cancel(); }
}

describe('actual public source confirmation transaction', () => {
  async function candidate(native = false) {
    const h = await harness(native), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') throw Error('fixture issuance');
    const built = hello(h, parseDeviceSetupQr(issued.qr).code), accepted = await h.core.acceptDeviceSetupSourceHello(built.wire);
    expect(accepted.kind).toBe('candidate'); if (accepted.kind !== 'candidate') throw Error('fixture hello');
    return Object.assign(h, { issued, built, accepted });
  }

  it('atomically commits its actual ordinary binding, counters/outbox and spent journal, then adopts without reviving idle authority', async () => {
    const h = await candidate(), put = vi.spyOn(h.keys, 'put'), commit = vi.spyOn(h.store, 'commit'), before = await h.store.readAll();
    const observed: string[] = []; h.core.subscribe(snapshot => { const binding = snapshot?.ledger.devices.get(h.built.target.pubkey); if (binding) observed.push(binding.bindingFactId); });
    const result = await h.core.confirmDeviceSetupSource(h.accepted.candidate);
    expect(result).toMatchObject({ kind: 'bound', refold: 'applied' }); if (result.kind !== 'bound') return;
    expect(h.issued.signal.aborted).toBe(true); expect(h.core.snapshot()!.ledger.devices.get(h.built.target.pubkey)?.bindingFactId).toBe(result.fact);
    expect(observed).toEqual([result.fact]);
    const cold = await h.cold(); expect(cold.loaded.journals[0]!.journal.state).toMatchObject({ phase: 'bound', binding: { fact: result.fact } });
    const bindingWrites = commit.mock.calls.map(([write]) => write).filter(write => write.events?.put?.some(row => row.id === result.fact));
    expect(bindingWrites).toHaveLength(1); expect(Object.keys(bindingWrites[0]!.meta ?? {}).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))).toBe(true);
    expect(bindingWrites[0]!.outbox?.put?.some(row => row.ref === result.fact)).toBe(true); expect(bindingWrites[0]!.meta).toHaveProperty(META.counter);
    expect(put).not.toHaveBeenCalled(); expect((await h.store.readAll()).events.length).toBe(before.events.length + 1);
  });

  it('refuses at confirm when an erasure barrier appears after the hello, and binds nothing (Ruling 3, interim)', async () => {
    const h = await candidate(); await h.store.commit({ deleted: { put: [{ type: 'event', id: 'cd'.repeat(32), author: null, c: null, at: NOW }] } });
    const before = await h.store.readAll(), commit = vi.spyOn(h.store, 'commit');
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toEqual({ kind: 'refused', reason: 'unsupported-history' });
    expect(await h.store.readAll()).toEqual(before); expect(h.core.snapshot()!.ledger.devices.has(h.built.target.pubkey)).toBe(false);
    expect(commit.mock.calls.some(([write]) => write.events?.put?.length)).toBe(false);
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).not.toBe('bound');
  });

  it('a confirmed set-up issued at a time since corrected is history: highWater still lowers and the next code is issued beside it (Ruling 5)', async () => {
    const h = await harness(); h.time = NOW + 86400;
    const issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issuance');
    const accepted = await h.core.acceptDeviceSetupSourceHello(hello(h, parseDeviceSetupQr(issued.qr).code).wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
    const bound = await h.core.confirmDeviceSetupSource(accepted.candidate); expect(bound.kind).toBe('bound');
    h.time = NOW;
    const next = await h.core.issueDeviceSetupSource(); expect(next).toMatchObject({ kind: 'issued', expiresAt: NOW + 600 });
    const cold = await h.cold(); expect(cold.loaded.index.highWater).toBe(NOW);
    expect(cold.loaded.journals.map(value => value.journal.state.phase).sort()).toEqual(['bound', 'issued']);
  });

  describe('erasure waits for a confirmed set-up (V-01, decided 2026-11-10)', () => {
    const WEEK = 7 * 86400 + 1, HOLD = 'setup-erasure-hold:';
    async function confirmed(tombstone = true) {
      const h = await harness(false, insecureSeededRng('source-issue'), 'normal', tombstone); h.time = NOW + WEEK;
      const issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issuance');
      const built = hello(h, parseDeviceSetupQr(issued.qr).code), accepted = await h.core.acceptDeviceSetupSourceHello(built.wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
      const bound = await h.core.confirmDeviceSetupSource(accepted.candidate); if (bound.kind !== 'bound') throw Error('fixture confirm');
      return Object.assign(h, { built, bound, issued });
    }
    const own = (h: Awaited<ReturnType<typeof confirmed>>) => h.s.fx.sealWith(h.built.target, 'mum', 'family', { type: 'entry', item: 'e1'.repeat(16), op: 'create', l: '999999', set: { date: '2026-01-01', mode: 'write', text: 'from the new device' } }, 1);
    it('a tombstone whose hold runs out just before confirm writes no barrier in confirm\'s own refold: the packet reads, and the barrier comes once the new device has what was sent', async () => {
      const h = await confirmed(); expect(await h.store.deletedRows()).toEqual([]);
      expect((await h.store.metaNames(HOLD, 8)).names).toEqual([HOLD + h.built.target.pubkey]);
      expect(await h.core.stageDeviceSetupSource(h.bound.fact, { maxWraps: 32 })).toMatchObject({ kind: 'staged', pending: 0 });
      expect(await h.core.readDeviceSetupSourcePacket(h.bound.fact)).toMatchObject({ kind: 'packet' });
      const written = own(h); await h.core.receive([written]); expect(h.core.snapshot()!.ledger.status.get(written.id)).toEqual({ kind: 'accepted' });
      expect((await h.store.deletedRows()).length).toBeGreaterThan(0); expect((await h.store.metaNames(HOLD, 8)).names).toEqual([]);
    });
    it('a settle while the packet awaits writes no barrier either, however many run', async () => {
      const h = await confirmed(); for (const item of ['a1', 'a2']) await h.core.save({ vaultOwner: h.person, tierName: 'private', content: { type: 'entry', item: item.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: item } } });
      expect(await h.store.deletedRows()).toEqual([]);
      expect(await h.core.stageDeviceSetupSource(h.bound.fact, { maxWraps: 32 })).toMatchObject({ kind: 'staged', pending: 0 });
      expect(await h.core.readDeviceSetupSourcePacket(h.bound.fact)).toMatchObject({ kind: 'packet' });
    });
    it('the hold ends 24 hours after confirmation, whatever else has happened: the next settle writes the barrier, and the packet then refuses (V-01, decided 2026-11-10)', async () => {
      const h = await confirmed(); expect(await h.store.deletedRows()).toEqual([]);
      h.time += 86400 - 1; await h.core.save({ vaultOwner: h.person, tierName: 'private', content: { type: 'entry', item: 'a1'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'a' } } });
      expect(await h.store.deletedRows()).toEqual([]); expect((await h.store.metaNames(HOLD, 8)).names).toHaveLength(1);
      h.time += 1; await h.core.save({ vaultOwner: h.person, tierName: 'private', content: { type: 'entry', item: 'a2'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'b' } } });
      expect((await h.store.deletedRows()).length).toBeGreaterThan(0); expect((await h.store.metaNames(HOLD, 8)).names).toEqual([]);
      expect(await h.core.readDeviceSetupSourcePacket(h.bound.fact)).toEqual({ kind: 'refused', reason: 'unsupported-history' });
    });
    it('a clock set forward does not end the hold early: it is measured against the latest relay time, as created_at is (V-01)', async () => {
      const h = await harness(false, insecureSeededRng('source-issue'), 'normal', true); h.time = NOW + WEEK;
      await h.store.commit({ meta: { [META.latestRelaySec]: String(h.time) } });
      const issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issuance');
      const accepted = await h.core.acceptDeviceSetupSourceHello(hello(h, parseDeviceSetupQr(issued.qr).code).wire); if (accepted.kind !== 'candidate') throw Error('fixture hello');
      expect((await h.core.confirmDeviceSetupSource(accepted.candidate)).kind).toBe('bound');
      let n = 10; const settle = () => h.core.save({ vaultOwner: h.person, tierName: 'private', content: { type: 'entry', item: String(++n).padStart(2, '0').repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'x' } } });
      h.time += 3 * 86400; await settle(); // a wrong date, three days on; no relay has said so
      expect(await h.store.deletedRows()).toEqual([]); expect((await h.store.metaNames(HOLD, 8)).names).toHaveLength(1);
      await h.store.commit({ meta: { [META.latestRelaySec]: String(NOW + WEEK + 86400) } }); await settle(); // the relays now say a day has passed
      expect((await h.store.deletedRows()).length).toBeGreaterThan(0); expect((await h.store.metaNames(HOLD, 8)).names).toEqual([]);
    });
    it('a cut device releases the hold: the set-up is over, and the next settle writes the barrier', async () => {
      const h = await confirmed(); expect(await h.store.deletedRows()).toEqual([]);
      const removal = h.s.fx.signAs('mum', { kind: 4469, created_at: 1_700_000_000, tags: [['p', h.built.target.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
      await h.core.save({ vaultOwner: h.person, tierName: 'family', content: { type: 'device', item: deviceItemId(h.built.target.pubkey), op: 'edit', set: { removal: { by: 'identity', cut: '0', event: removal } } } });
      expect((await h.store.deletedRows()).length).toBeGreaterThan(0); expect((await h.store.metaNames(HOLD, 8)).names).toEqual([]);
    });
    it('an aborted set-up holds nothing: a code cancelled before confirm leaves erasure to the next settle', async () => {
      const h = await harness(false, insecureSeededRng('source-issue'), 'normal', true); h.time = NOW + WEEK;
      const issued = await h.core.issueDeviceSetupSource(); if (issued.kind !== 'issued') throw Error('fixture issuance');
      expect(await h.core.cancelDeviceSetupSource(issued.ceremony)).toEqual({ kind: 'cancelled' });
      await h.core.save({ vaultOwner: h.person, tierName: 'private', content: { type: 'entry', item: 'a1'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'a' } } });
      expect((await h.store.deletedRows()).length).toBeGreaterThan(0); expect((await h.store.metaNames(HOLD, 8)).names).toEqual([]);
    });
  });

  it('a process killed while hidden (no pagehide, no cancel): a confirmed set-up stays, an unconfirmed one is retired, and the next ceremony starts', async () => {
    const h = await candidate(); expect((await h.core.confirmDeviceSetupSource(h.accepted.candidate)).kind).toBe('bound');
    // A second code, left showing when the process goes: its lease dies with the process, its journal does not.
    const left = await h.invocation().run(); expect(left.kind).toBe('issued');
    expect((await h.cold()).loaded.journals.map(value => value.journal.state.phase).sort()).toEqual(['bound', 'issued']);
    h.coldLeases();
    const next = await h.invocation().run(); expect(next.kind).toBe('issued');
    const phases = (await h.cold()).loaded.journals.map(value => value.journal.state.phase).sort();
    expect(phases).toEqual(['aborted', 'bound', 'issued']);
  });

  it('a confirmed set-up is retired once its device writes facts of its own: it has what was sent, and the journal no longer counts toward the 64', async () => {
    const h = await candidate(); expect((await h.core.confirmDeviceSetupSource(h.accepted.candidate)).kind).toBe('bound');
    expect((await h.cold()).loaded.journals.map(value => value.journal.state.phase)).toEqual(['bound']);
    const written = h.s.fx.sealWith(h.built.target, 'mum', 'family', { type: 'entry', item: 'e1'.repeat(16), op: 'create', l: '999999', set: { date: '2026-01-01', mode: 'write', text: 'from the new device' } }, 1);
    await h.core.receive([written]); expect(h.core.snapshot()!.ledger.status.get(written.id)).toEqual({ kind: 'accepted' });
    const next = await h.core.issueDeviceSetupSource(); expect(next.kind).toBe('issued');
    expect((await h.cold()).loaded.journals.map(value => value.journal.state.phase)).toEqual(['issued']);
  });

  it.each(['send', 'preparation'] as const)('a further %s once its device has written is told the set-up is over, not that this device has not caught up', async which => {
    const h = await candidate(); const bound = await h.core.confirmDeviceSetupSource(h.accepted.candidate); if (bound.kind !== 'bound') throw Error(bound.kind);
    const written = h.s.fx.sealWith(h.built.target, 'mum', 'family', { type: 'entry', item: 'e1'.repeat(16), op: 'create', l: '999999', set: { date: '2026-01-01', mode: 'write', text: 'from the new device' } }, 1);
    await h.core.receive([written]);
    const again = () => which === 'send' ? h.core.readDeviceSetupSourcePacket(bound.fact) : h.core.stageDeviceSetupSource(bound.fact, { maxWraps: 32 });
    expect(await again()).toEqual({ kind: 'ignored' });
    expect(await again()).toEqual({ kind: 'ignored' });
  });

  it('a confirmed set-up is retired once its device is cut, and one whose device stays silent and uncut stays', async () => {
    const h = await candidate(); const bound = await h.core.confirmDeviceSetupSource(h.accepted.candidate); expect(bound.kind).toBe('bound');
    const again = await h.core.issueDeviceSetupSource(); expect(again.kind).toBe('issued'); if (again.kind !== 'issued') return;
    expect((await h.cold()).loaded.journals.map(value => value.journal.state.phase).sort()).toEqual(['bound', 'issued']);
    const removal = h.s.fx.signAs('mum', { kind: 4469, created_at: 1_700_000_000, tags: [['p', h.built.target.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
    await h.core.save({ vaultOwner: h.person, tierName: 'family', content: { type: 'device', item: deviceItemId(h.built.target.pubkey), op: 'edit', set: { removal: { by: 'identity', cut: '0', event: removal } } } });
    expect(h.core.snapshot()!.ledger.devices.get(h.built.target.pubkey)!.cut).toBe('0');
    h.coldLeases();
    expect((await h.invocation().run()).kind).toBe('issued');
    const phases = (await h.cold()).loaded.journals.map(value => value.journal.state.phase);
    expect(phases).not.toContain('bound');
  });

  it('keeps candidate phase and ordinary rows unchanged on actual native binding transaction abort, then retries once', async () => {
    const h = await candidate(true), before = await h.store.readAll();
    h.hooks.beforeComplete = write => { if (write.events?.put?.some(row => row.authored)) throw Error('binding abort'); };
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toEqual({ kind: 'refused', reason: 'storage-error' });
    expect(await h.store.readAll()).toEqual(before); expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('candidate');
    expect(h.issued.signal.aborted).toBe(false); delete h.hooks.beforeComplete;
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toMatchObject({ kind: 'bound', refold: 'applied' });
  });

  it('preserves an actual newly held own fact missing from the displayed Snapshot', async () => {
    const h = await candidate(), previous = h.core.snapshot();
    const fresh = h.s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '78'.repeat(16), op: 'create',
      set: { date: '2026-10-20', mode: 'write', text: 'Arrived after the QR' } });
    await h.store.commit({ events: { put: [{ id: fresh.id, wire: wireJson(fresh), kind: fresh.kind, author: fresh.pubkey,
      v: readFactTags(fresh)!.tierId, c: readFactTags(fresh)!.counter, authored: true, storedAt: NOW }] }, meta: { [META.counter]: String(readFactTags(fresh)!.counter) } });
    expect(h.core.snapshot()).toBe(previous); expect(previous!.ledger.facts.has(fresh.id)).toBe(false);
    const result = await h.core.confirmDeviceSetupSource(h.accepted.candidate);
    expect(result).toMatchObject({ kind: 'bound', refold: 'applied' });
    expect(h.core.snapshot()!.ledger.status.get(fresh.id)?.kind).toBe('accepted'); expect(h.core.snapshot()!.model.acceptedFactIds.has(fresh.id)).toBe(true);
    expect(h.core.snapshot()!.ledger.facts.get(fresh.id)?.content.set?.text).toBe('Arrived after the QR');
  });

  it('retains actual adopted ring roots after final drains for uncached canonical epoch derivation', async () => {
    const h = await candidate(), original = ringModule.loadKeyRing, commit = h.store.commit.bind(h.store);
    let committed = false, adopted: Awaited<ReturnType<typeof loadKeyRing>> | null = null;
    vi.spyOn(h.store, 'commit').mockImplementation(async write => { await commit(write); if (write.events?.put?.some(row => row.authored)) committed = true; });
    vi.spyOn(ringModule, 'loadKeyRing').mockImplementation(async args => { const ring = await original(args); if (committed) adopted = ring; return ring; });
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toMatchObject({ kind: 'bound', refold: 'applied' });
    expect(adopted).not.toBeNull(); const tier = h.s.fx.vaults.mum.tiers.private!, epoch = epochId(17, h.s.fx.vaults.mum.root);
    const actual = (adopted as ringModule.KeyRing | null)?.keyFor(tier, epoch), expected = tierKey(h.s.fx.vaults.mum.root, epoch, tier);
    try { expect(actual ? Array.from(actual) : null).toEqual(Array.from(expected)); } finally { actual?.fill(0); expected.fill(0); }
  });

  it('refuses a genuine target conflict newly present in the final projected fresh proof', async () => {
    const h = await candidate(), original = ringModule.loadKeyRing, read = h.store.readAll.bind(h.store), commit = h.store.commit.bind(h.store);
    const conflict = h.s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(h.built.target.pubkey), op: 'create',
      set: { device: h.built.target.pubkey, label: 'Conflicting target owner', platform: 'web' } });
    let candidateLoaded = false, injected = false;
    vi.spyOn(ringModule, 'loadKeyRing').mockImplementation(async args => { const ring = await original(args); candidateLoaded = true; return ring; });
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => {
      if (candidateLoaded && !injected) { injected = true; await commit({ events: { put: [{ id: conflict.id, wire: wireJson(conflict), kind: conflict.kind, author: conflict.pubkey,
        v: readFactTags(conflict)!.tierId, c: readFactTags(conflict)!.counter, authored: false, storedAt: NOW }] } }); }
      return read();
    });
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    expect(injected).toBe(true); expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('candidate'); expect(h.issued.signal.aborted).toBe(false);
    expect((await h.store.readAll()).events.some(row => row.authored && row.id !== conflict.id && !h.s.events.some(event => event.id === row.id))).toBe(false);
  });

  for (const failure of ['oversized', 'provider', 'malformed'] as const) it(`keeps actual canonical candidate ${failure} provider failure ahead of tolerant loading`, async () => {
    const h = await candidate(), get = h.keys.get.bind(h.keys), meta = h.store.meta.bind(h.store);
    let preparing = false, injected = false, laterProtected = 0;
    vi.spyOn(h.store, 'meta').mockImplementation(name => { if (name === META.counter) preparing = true; return meta(name); });
    const raw = new Uint8Array(8 * 1024 * 1024 + 1).fill(32); Uint8Array.prototype.set.call(raw, fromHex(h.s.fx.vaults.mum.root, 32));
    Object.defineProperties(raw, { length: { value: 32 }, slice: { value: () => fromHex(h.s.fx.vaults.mum.root, 32) }, fill: { value: () => raw } });
    vi.spyOn(h.keys, 'get').mockImplementation(name => {
      if (injected) laterProtected++;
      if (preparing && name === rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root))) {
        injected = true; return failure === 'oversized' ? Promise.resolve(raw) : failure === 'malformed'
          ? Promise.resolve('malformed protected value' as unknown as Uint8Array) : Promise.reject(Error('actual canonical provider failure'));
      }
      return get(name);
    });
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toEqual({ kind: 'refused', reason: failure === 'oversized' ? 'scope-too-large' : failure === 'malformed' ? 'invalid-local-state' : 'storage-error' });
    expect(injected).toBe(true); expect(laterProtected).toBe(0); if (failure === 'oversized') expect(Uint8Array.prototype.every.call(raw, (byte: number) => byte === 0)).toBe(true);
    expect(h.issued.signal.aborted).toBe(false); expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('candidate');
  });

  it('keeps the known actual bound result when its idle retirement listener closes the facade', async () => {
    const h = await candidate(); let closed: Promise<void> | null = null;
    h.issued.signal.addEventListener('abort', () => { closed = h.core.close(); });
    const result = await h.core.confirmDeviceSetupSource(h.accepted.candidate);
    expect(result).toMatchObject({ kind: 'bound', refold: 'pending' }); await closed;
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('bound');
  });

  for (const time of [NOW - 1, NOW + 600]) it(`durably retires rather than binds when actual commit lookup reveals ${time < NOW ? 'rollback' : 'expiry'}`, async () => {
    const h = await candidate(), commit = h.store.commit.bind(h.store), before = await h.store.readAll();
    Object.defineProperty(h.store, 'commit', { configurable: true, get() { h.time = time; return commit; } });
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toEqual({ kind: 'refused', reason: time < NOW ? 'clock-rollback' : 'state-not-ready' });
    Object.defineProperty(h.store, 'commit', { configurable: true, value: commit, writable: true });
    expect(await h.store.readAll()).toEqual(before); expect(h.issued.signal.aborted).toBe(true);
    expect((await h.cold()).loaded.journals[0]!.journal.state).toMatchObject({ phase: 'aborted', abort: time < NOW ? 'clock-rollback' : 'expired' });
  });

  for (const retirement of ['cancel', 'competing'] as const) it(`cannot confirm a candidate retired by ${retirement}`, async () => {
    const h = await candidate();
    if (retirement === 'cancel') expect(await h.core.cancelDeviceSetupSource(h.issued.ceremony)).toEqual({ kind: 'cancelled' });
    else expect(await h.core.acceptDeviceSetupSourceHello(hello(h, parseDeviceSetupQr(h.issued.qr).code, newDeviceKey(insecureSeededRng('competing-confirm')), 'other').wire)).toEqual({ kind: 'refused', reason: 'competing-hello' });
    const get = vi.spyOn(h.keys, 'get'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    expect(get).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('never writes another binding when the exact opaque candidate is retried after success', async () => {
    const h = await candidate(); expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toMatchObject({ kind: 'bound' });
    const get = vi.spyOn(h.keys, 'get'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.core.confirmDeviceSetupSource(h.accepted.candidate)).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    expect(get).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('returns known-bound pending after actual postcommit refold fails and later refresh adopts durable truth', async () => {
    const h = await candidate(), commit = h.store.commit.bind(h.store), read = h.store.readAll.bind(h.store); let committed = false;
    vi.spyOn(h.store, 'commit').mockImplementation(async write => { await commit(write); if (write.events?.put?.some(row => row.authored)) committed = true; });
    const failed = vi.spyOn(h.store, 'readAll').mockImplementation(() => committed ? Promise.reject(Error('actual postcommit refold failure')) : read());
    const result = await h.core.confirmDeviceSetupSource(h.accepted.candidate); expect(result).toMatchObject({ kind: 'bound', refold: 'pending' });
    expect(h.core.snapshot()!.ledger.devices.has(h.built.target.pubkey)).toBe(false); failed.mockRestore();
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('bound'); await h.core.refreshKeys();
    if (result.kind === 'bound') expect(h.core.snapshot()!.ledger.devices.get(h.built.target.pubkey)?.bindingFactId).toBe(result.fact);
  });

  it('keeps known-bound during idle-listener refresh and lets only the queued actual refresh adopt it', async () => {
    const h = await candidate(); let refreshed: Promise<void> | null = null; const observed: string[] = [];
    h.core.subscribe(snapshot => { const fact = snapshot?.ledger.devices.get(h.built.target.pubkey)?.bindingFactId; if (fact) observed.push(fact); });
    h.issued.signal.addEventListener('abort', () => { refreshed = h.core.refreshKeys(); });
    const result = await h.core.confirmDeviceSetupSource(h.accepted.candidate); expect(result).toMatchObject({ kind: 'bound', refold: 'pending' });
    await refreshed; if (result.kind === 'bound') expect(observed).toEqual([result.fact]);
  });

  it('keeps known-bound and physical writer ownership when caller cancellation arrives after actual commit success', async () => {
    const h = await candidate(), done = deferred<void>(), release = deferred<void>(), commit = h.store.commit.bind(h.store), caller = new AbortController();
    vi.spyOn(h.store, 'commit').mockImplementation(async write => { await commit(write); if (write.events?.put?.some(row => row.authored)) { done.resolve(); await release.promise; } });
    let settled = false, writer = false; const pending = h.core.confirmDeviceSetupSource(h.accepted.candidate, { signal: caller.signal });
    void pending.then(() => { settled = true; }); await done.promise; caller.abort(); const next = h.locks.withLock(h.writeLock, async () => { writer = true; });
    try { expect(await h.core.issueDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'busy' });
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(writer).toBe(false);
    } finally { release.resolve(); }
    expect(await pending).toMatchObject({ kind: 'bound', refold: 'pending' }); await next;
    expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('bound');
  });

  it('holds actual writer and busy through a logically cancelled canonical candidate key handoff', async () => {
    const h = await candidate(), get = h.keys.get.bind(h.keys), meta = h.store.meta.bind(h.store), entered = deferred<void>(), release = deferred<void>(), caller = new AbortController();
    let preparing = false, provided: Uint8Array | null = null, held = false;
    vi.spyOn(h.store, 'meta').mockImplementation(name => { if (name === META.counter) preparing = true; return meta(name); });
    vi.spyOn(h.keys, 'get').mockImplementation(async name => {
      const raw = await get(name);
      if (preparing && !held && name === rootKeyName(h.s.fx.vaults.mum.vaultId, rootFingerprint(h.s.fx.vaults.mum.root))) {
        held = true; provided = raw; entered.resolve(); await release.promise;
      }
      return raw;
    });
    let settled = false, writer = false; const pending = h.core.confirmDeviceSetupSource(h.accepted.candidate, { signal: caller.signal });
    void pending.then(() => { settled = true; }); await entered.promise; caller.abort(); const next = h.locks.withLock(h.writeLock, async () => { writer = true; });
    try {
      expect(await h.core.cancelDeviceSetupSource(h.issued.ceremony)).toEqual({ kind: 'refused', reason: 'busy' });
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(writer).toBe(false);
    } finally { release.resolve(); }
    expect(await pending).toEqual({ kind: 'refused', reason: 'cancelled' }); await next;
    expect(provided).not.toBeNull(); expect(Uint8Array.prototype.every.call(provided, (byte: number) => byte === 0)).toBe(true);
    expect(h.issued.signal.aborted).toBe(false); expect((await h.cold()).loaded.journals[0]!.journal.state.phase).toBe('candidate');
  });
});
