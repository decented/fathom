import { describe, expect, it } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { addChild, familyWorld, SAM } from '../../../test/fakes/family-world';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { newDeviceKey } from '../core/events/fact-event';
import { OpeningScope } from '../core/opening';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { parseChildDeviceSetupQr } from '../core/sync/device-setup-qr';
import { removalNamedDevices } from '../core/bindings/signer-only';
import { deviceItemId } from '../core/facts/fields';
import { epochIndexName, epochKeyName, rootKeyName, storeEpochKey, tierKey, type Fathom } from '../core';
import { epochBringersName, readBringers } from '../core/keys/epoch-bringers';
import { itemKey } from '../core/model/context';
import { toHex } from '../core/bytes';
import type { Store, Write } from '../core/store/store';
import { removeChildDevice } from './child-devices';
import type { ProfileSession } from './runtime';
import { beginStorageMode, runStorageMode } from './storage-mode';
import { rotateForRemovals } from './tier-rotation';

// Ruling F8 (f8-ruling.md section 6, read27-f8-ruling.md changes 3 to 5 and 8): every give to a hosted child profile first commits hand-over records, in
// the F7 format and namespace (`epoch-handover:p1:`), naming the epochs D's key store holds after the pass: those its index already lists (from roots P holds)
// and those given. The commit is one writer-lock turn of P's session, checked against the snapshot the give was decided from; the give follows outside the lock,
// with the removal re-checked before each put. The world is the one of `hosted-child-removed-keys.test.ts` (Mum's phone P in mode 2 hosting Sam's profile, device
// key D). P's database is reached through the injected Store port (`openStore`), which the tests wrap to count, hook or refuse hand-over commits; D's key store
// through the world's inner store. The other device T is stood in for by P's own guardian session, as there: a `saveMany` takes the same writer lock a receive
// does and settles a new snapshot the same way. Records are found under their literal namespace, so every test runs against the source before the change.
// Test PINs are 123456 (the world's default lock).

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];
const HANDOVER = 'epoch-handover:p1:';
const signal = () => new AbortController().signal;
type Epochs = { id: string; root_fp: string; removed?: string[] }[];

/** P's database through the injected Store port: a refused hand-over commit, a hook on the first hand-over commit, and counts of commits and name reads. */
function probeStore(inner: Store) {
  const hooks = { failHandover: false, onHandoverCommit: null as null | ((w: Write) => void | Promise<void>) };
  /** The order of commits (and of whatever a test pushes): `handover:start` and `handover:end` around a hand-over commit, `commit` at the start of any other. */
  const trace: string[] = [];
  const counts = { handoverCommits: 0, handoverNameReads: 0 };
  const store = new Proxy(inner, {
    get(target, key) {
      if (key === 'commit') return async (w: Write) => {
        const handover = Object.keys(w.meta ?? {}).some((name) => name.startsWith(HANDOVER));
        if (handover && hooks.failHandover) throw new Error('injected store failure');
        if (!handover) { trace.push('commit'); return target.commit(w); }
        counts.handoverCommits++; trace.push('handover:start');
        const hook = hooks.onHandoverCommit; hooks.onHandoverCommit = null; await hook?.(w);
        try { return await target.commit(w); } finally { trace.push('handover:end'); }
      };
      if (key === 'metaNames') return async (prefix: string, limit: number) => { if (prefix === HANDOVER) counts.handoverNameReads++; return target.metaNames(prefix, limit); };
      const v: unknown = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as Store;
  return { store, hooks, counts, trace };
}

async function hostWithSam() {
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
  const row = await w.setUpGuardian();
  const probe = probeStore(w.stores.get(row.device)!);
  w.stores.set(row.device, probe.store);
  const s = await w.open(w.main.runtime, row);
  await addChild(w, s, 'sam', SAM);
  await s.withHost(async (host) => {
    expect(await beginStorageMode(host, { mode: 2, relays: RELAYS, media: [] }, browserEndpointCodec)).toMatchObject({ ok: true });
    expect(await runStorageMode(host, w.familyPorts, signal())).toEqual({ status: 'done' });
  });
  await s.settled();
  const sam = (await w.db.profiles()).find((p) => p.role === 'child')!;
  const f = s.fathom(), record = () => f.snapshot()!.ledger.record;
  const samVault = record().vaults.find((v) => v.pubkey === sam.person)!, mine = record().vaults.find((v) => v.pubkey === row.person)!;
  expect(record().storage.mode).toBe(2);
  const ownTier = samVault.tiers['own']!, familyTier = mine.tiers['family']!;
  const e = (n: number) => ({ own: `e${n}-${samVault.rootFp.slice(0, 8)}`, family: `e${n}-${mine.rootFp.slice(0, 8)}` });
  const inner = w.innerOf(sam.id);
  const held = async (n: number) => ({
    own: (await inner.get(epochKeyName(ownTier, e(n).own))) !== null,
    family: (await inner.get(epochKeyName(familyTier, e(n).family))) !== null,
  });
  /** D's `epochs:<tierId>` index, sorted. */
  const index = async (tierId: string): Promise<string[]> => { const raw = await inner.get(epochIndexName(tierId)); return raw === null ? [] : (JSON.parse(new TextDecoder().decode(raw)) as string[]).sort(); };
  const tiersOf = (owner: string, vaultId: string, tierId: string): Epochs =>
    (f.snapshot()!.model.items.get(itemKey(owner, vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: Epochs }>)[tierId]!.epochs;
  const ownEpochs = () => tiersOf(sam.person, samVault.vaultId, ownTier), familyEpochs = () => tiersOf(row.person, mine.vaultId, familyTier);
  const childPass = async () => { s.retry(); await s.settled(); };
  const delivered = async (tierId: string, device = sam.device) => [...((await f.deliveredEpochs())?.get(tierId)?.get(device) ?? [])].sort();
  const handoverNames = async () => (await probe.store.metaNames(HANDOVER, 8192)).names.slice().sort();
  return { w, s, row, sam, f, probe, inner, ownTier, familyTier, samVault, mine, e, held, index, ownEpochs, familyEpochs, childPass, delivered, handoverNames };
}
type Host = Awaited<ReturnType<typeof hostWithSam>>;

/** The `device` edit `removeChildDevice` writes for D (another device's, stood in for by P's session). */
async function saveRemoval(f: Fathom, child: string, device: string) {
  const chain = f.snapshot()!.ledger.chainFor(device, child);
  const cut = chain.length === 0 ? '0' : `${chain.length}:${chain[chain.length - 1]!.eventId}`;
  const saved = await f.saveMany([{ vaultOwner: child, tierName: 'own', content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { cut, by: 'device' } } } }]);
  if (!saved.ok) throw new Error('removal refused: ' + saved.reason);
}

/** D's removal, pending, or in effect (batched) and then P's rotation round. */
async function removeHosted(s: ProfileSession, child: string, device: string, batch: boolean) {
  await s.withHost(async (host) => {
    const f = host.fathom();
    await saveRemoval(f, child, device);
    if (!batch) return;
    expect((await f.requestBatch())?.state).toBe('signed');
    await rotateForRemovals(f);
  });
}

/** A second, remote device X of Sam's, bound by the set-up ceremony, then removed with the real flow: Sam's `own` and Mum's `family` move to e2 naming X. */
async function rotateAwayRemote(h: Host) {
  const { w, s, sam, e, ownEpochs } = h;
  const f = s.fathom();
  const issued = await f.issueChildDeviceSetup({ child: sam.person });
  if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
  const qr = parseChildDeviceSetupQr(issued.qr), target = newDeviceKey(w.rng);
  const hello = buildDeviceSetupHello({ device: target, recipient: qr.device, code: qr.code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;
  expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello)).kind).toBe('candidate');
  const confirmed = await f.confirmChildDeviceSetup(issued.ceremony);
  if (confirmed.kind !== 'bound') throw new Error('confirm refused: ' + confirmed.reason);
  const packet = await f.childDeviceSetupPacket(issued.ceremony);
  if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
  const outcome = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: target.pubkey }, signal()));
  expect(outcome.status).not.toBe('refused');
  await s.settled();
  expect(ownEpochs().at(-1)).toMatchObject({ id: e(2).own, removed: [target.pubkey] });
  return target.pubkey;
}

/** Puts D's removal on the current epoch of a tier, as a winning rival version of that epoch would (another device that saw D's removal, stale on P's config). */
async function nameOnCurrent(f: Fathom, owner: string, vaultId: string, tierName: 'keepers' | 'private', tierId: string, device: string) {
  const state = f.snapshot()!.model.items.get(itemKey(owner, vaultId, 'vault.config'))!.result.state!;
  const tiers = structuredClone(state.fields['tiers'] as Record<string, { epochs: Epochs }>);
  const last = tiers[tierId]!.epochs.at(-1)!;
  last.removed = [...new Set([...(last.removed ?? []), device])].sort();
  const r = await f.saveMany([{ vaultOwner: owner, tierName, content: { type: 'vault.config', item: vaultId, op: 'edit', set: { tiers } } }],
    { expectedItems: [{ vaultOwner: owner, item: vaultId, type: 'vault.config', factIds: state.factIds }] });
  if (!r.ok) throw new Error('config refused: ' + r.reason);
}

describe('a guardian\'s device records what a hosted child profile holds (ruling F8, G2)', () => {
  it('4: the records for D name exactly the epochs D holds; when a winning rival e2 names D, P moves the tier on to e3 and does not loop', async () => {
    const h = await hostWithSam(), { w, s, sam, row, f, samVault, mine, ownTier, familyTier, e, held, index, ownEpochs, familyEpochs, childPass, delivered, handoverNames } = h;
    const remote = await rotateAwayRemote(h);
    // Precondition: P's own fan-out staged no e2 to D, so the evidence below is the pass's own. The pass may have run by now, since a removal looks again by itself whenever something comes in (spec 04 §6),
    // so what it recorded is made unreadable first, as in 5a: what is left is what the fan-out proves.
    await w.stores.get(row.device)!.commit({ meta: Object.fromEntries((await handoverNames()).map((name) => [name, 'm1:AAAA'])) });
    expect(await delivered(ownTier), 'no fan-out proof of own e2 to D').not.toContain(e(2).own);
    expect(await delivered(familyTier), 'no fan-out proof of family e2 to D').not.toContain(e(2).family);
    await childPass();
    expect(w.errors).toEqual([]);
    expect(await held(2)).toEqual({ own: true, family: true });
    expect(await delivered(ownTier), 'own epochs recorded for D').toEqual(await index(ownTier));
    expect(await delivered(familyTier), 'family epochs recorded for D').toEqual(await index(familyTier));
    expect(await index(ownTier)).toEqual([e(1).own, e(2).own]);
    // Spec 04 §5: they count as long as the guardian's device that gave them does.
    for (const tier of [ownTier, familyTier]) for (const epoch of await index(tier)) expect(readBringers(await h.inner.get(epochBringersName(tier))).from[epoch]).toMatchObject({ devices: [row.device], setUp: true });
    // A rival e2 naming D wins (the same id, so the same key D already holds), and then D's removal takes effect.
    await s.withHost(async (host) => {
      await nameOnCurrent(host.fathom(), sam.person, samVault.vaultId, 'keepers', ownTier, sam.device);
      await nameOnCurrent(host.fathom(), row.person, mine.vaultId, 'private', familyTier, sam.device);
    });
    expect(ownEpochs().at(-1)).toEqual({ id: e(2).own, root_fp: samVault.rootFp, removed: [remote, sam.device].sort() });
    await removeHosted(s, sam.person, sam.device, true);
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device)).toBe(true);
    expect(ownEpochs().at(-1), 'own moved on').toEqual({ id: e(3).own, root_fp: samVault.rootFp, removed: [sam.device] });
    expect(familyEpochs().at(-1), 'family moved on').toEqual({ id: e(3).family, root_fp: mine.rootFp, removed: [sam.device] });
    // No loop: D never held e3, another pass gives it nothing, and nothing more is rotated.
    expect(await s.withHost((host) => rotateForRemovals(host.fathom()))).toBe(0);
    await childPass();
    expect(await held(3)).toEqual({ own: false, family: false });
    expect(await s.withHost((host) => rotateForRemovals(host.fathom()))).toBe(0);
    expect(ownEpochs().at(-1)!.id).toBe(e(3).own);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('3b: a profile from before this change that already holds the epoch naming D, with no records of it: after one pass the records exist and P moves the tier on', async () => {
    const h = await hostWithSam(), { w, s, sam, row, f, samVault, mine, ownTier, familyTier, e, held, ownEpochs, familyEpochs, childPass, delivered } = h;
    await removeHosted(s, sam.person, sam.device, true);
    await s.settled();
    expect(ownEpochs().at(-1)).toMatchObject({ id: e(2).own, removed: [sam.device] });
    expect(familyEpochs().at(-1)).toMatchObject({ id: e(2).family, removed: [sam.device] });
    // The state an earlier build left: D's key store holds e2 of both tiers (that build's child pass gave them), and no record names them. Planted directly.
    const guardianKeys = w.innerOf(row.id);
    for (const [vault, tierId, epoch] of [[samVault, ownTier, e(2).own], [mine, familyTier, e(2).family]] as const) {
      const root = (await guardianKeys.get(rootKeyName(vault.vaultId, vault.rootFp)))!;
      await storeEpochKey(h.inner, tierId, epoch, tierKey(toHex(root), epoch, tierId));
      root.fill(0);
    }
    expect(await held(2)).toEqual({ own: true, family: true });
    expect(await delivered(ownTier)).not.toContain(e(2).own);
    expect(await s.withHost((host) => rotateForRemovals(host.fathom()))).toBe(0);
    await childPass();
    expect(w.errors).toEqual([]);
    expect(await delivered(ownTier), 'own: what D holds is recorded').toEqual([e(1).own, e(2).own]);
    expect(await delivered(familyTier), 'family: what D holds is recorded').toEqual([e(1).family, e(2).family]);
    await s.withHost((host) => rotateForRemovals(host.fathom()));
    expect(ownEpochs().at(-1), 'own moved on').toEqual({ id: e(3).own, root_fp: samVault.rootFp, removed: [sam.device] });
    expect(familyEpochs().at(-1), 'family moved on').toEqual({ id: e(3).family, root_fp: mine.rootFp, removed: [sam.device] });
    expect(await s.withHost((host) => rotateForRemovals(host.fathom()))).toBe(0);
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device)).toBe(true);
    await s.close();
  });

  it('4a (lock first): a removal of D issued while the record commit holds P\'s writer lock lands after it; the records exist and the per-put re-check stops the give', async () => {
    const h = await hostWithSam(), { w, s, sam, f, probe, inner, ownTier, familyTier, e, held, childPass, delivered } = h;
    await rotateAwayRemote(h);
    expect(await held(2)).toEqual({ own: false, family: false });
    let removal: Promise<void> | null = null, waitedAt: string | null = null;
    const { trace } = probe;
    trace.length = 0;
    // Inside the commit (P's writer lock is held): another device's removal of D arrives; it waits for the lock.
    // The commit is held open, on the real clock, long enough for the removal's own commit to be reached if nothing held it back: a removal that does not wait
    // for P's writer lock commits inside the records commit's turn, and the trace below shows it. (Without the hold the memory store finishes the records
    // commit before the removal's signing and checks complete, so the trace could not tell a held lock from a free one.)
    probe.hooks.onHandoverCommit = async () => { removal = saveRemoval(f, sam.person, sam.device); for (let i = 0; i < 60; i++) await setImmediate(); };
    // D's key store, on its first read after the commit (the install's index read before a put): hold until the removal has landed.
    const get = inner.get, put = inner.put;
    inner.get = async (name) => {
      if (removal !== null && waitedAt === null && name.startsWith('epochs:')) { waitedAt = name; trace.push('D:read'); await removal; trace.push('removal:landed'); }
      return get(name);
    };
    inner.put = async (name, value) => { trace.push('D:put'); return put(name, value); };
    try { await childPass(); } finally { inner.get = get; inner.put = put; }
    expect(removal, 'the record commit happened').not.toBeNull();
    expect(waitedAt).not.toBeNull();
    // The order, by the store's own commits: the records commit is one turn (no other commit starts before it ends), the removal's commit is a later turn,
    // and D's key store is read, and never written (the re-check stopped the give), only after the records committed. (This replaces a flag read
    // synchronously after starting the removal, which could not tell whether the removal waited for the lock.)
    const start = trace.indexOf('handover:start'), end = trace.indexOf('handover:end');
    expect(start, 'the records commit began').toBeGreaterThanOrEqual(0);
    expect(end, 'the records commit ended').toBeGreaterThan(start);
    expect(trace.slice(start, end + 1), 'no other commit began inside the records commit\'s turn').toEqual(['handover:start', 'handover:end']);
    expect(trace.indexOf('commit', end), 'the removal committed after the records').toBeGreaterThan(end);
    expect(trace.indexOf('D:read'), 'D\'s key store is read after the records commit').toBeGreaterThan(end);
    expect(trace.slice(0, end), 'nothing is put into D\'s key store before the records commit').not.toContain('D:put');
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device)).toBe(true);
    expect(await delivered(ownTier), 'the records committed before the removal landed').toContain(e(2).own);
    expect(await delivered(familyTier)).toContain(e(2).family);
    expect(await held(2), 'the per-put re-check stopped the give').toEqual({ own: false, family: false });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('4a (receive first): a removal of D that takes P\'s writer lock before the record commit makes the commit report moved; nothing is given or recorded', async () => {
    const h = await hostWithSam(), { w, s, sam, f, ownTier, familyTier, e, held, childPass, delivered } = h;
    await rotateAwayRemote(h);
    expect(await held(2)).toEqual({ own: false, family: false });
    // The removal is received, and settles, after the pass decided from its snapshot and before the record commit takes the lock (the session's record
    // method is wrapped on the session object the runtime hands the pass; the source before the change never calls it).
    const results: string[] = [];
    let landed = false;
    const record = f.recordEpochHandover;
    f.recordEpochHandover = async (...args) => {
      if (!landed) { landed = true; await saveRemoval(f, sam.person, sam.device); }
      const result = await record.apply(f, args);
      results.push(result);
      return result;
    };
    try { await childPass(); } finally { f.recordEpochHandover = record; }
    expect(removalNamedDevices(f.snapshot()!.ledger).has(sam.device)).toBe(true);
    expect(await held(2), 'nothing is given').toEqual({ own: false, family: false });
    expect(await delivered(ownTier), 'nothing of e2 is recorded').not.toContain(e(2).own);
    expect(await delivered(familyTier)).not.toContain(e(2).family);
    expect(results[0], 'the record commit reported moved').toBe('moved');
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('5: when the record commit fails, D\'s key store is not written in that pass, and the pass does not throw out of the scheduler', async () => {
    const h = await hostWithSam(), { w, s, probe, inner, held, childPass, ownTier } = h;
    await rotateAwayRemote(h);
    expect(await held(2)).toEqual({ own: false, family: false });
    const before = [...inner.names].sort(), indexBefore = await inner.get(epochIndexName(ownTier));
    probe.hooks.failHandover = true;
    await childPass();
    expect(await held(2), 'D is given nothing whose record could not be committed').toEqual({ own: false, family: false });
    expect([...inner.names].sort()).toEqual(before);
    expect(await inner.get(epochIndexName(ownTier))).toEqual(indexBefore);
    expect(w.errors, 'nothing thrown out of the scheduler').toEqual([]);
    // The next pass, with the store working again, records and gives.
    probe.hooks.failHandover = false;
    await childPass();
    expect(await held(2)).toEqual({ own: true, family: true });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('5a: a hand-over name whose value does not open counts as absent: the next pass writes it again', async () => {
    const h = await hostWithSam(), { w, s, row, sam, ownTier, e, childPass, delivered, handoverNames } = h;
    await rotateAwayRemote(h);
    await childPass();
    const names = await handoverNames();
    expect(names.length, 'the pass wrote hand-over records').toBeGreaterThan(0);
    expect(await delivered(ownTier)).toEqual([e(1).own, e(2).own]);
    const raw = w.stores.get(row.device)!;
    const bad = Object.fromEntries(names.map((name) => [name, 'm1:AAAA']));
    await raw.commit({ meta: bad });
    expect(await delivered(ownTier), 'a value that does not open names nothing').toEqual([]);
    await childPass();
    expect(await delivered(ownTier), 'written again').toEqual([e(1).own, e(2).own]);
    // Under the same name: the pass's content is unchanged, so its name is too.
    expect((await Promise.all(names.map(async (name) => (await raw.meta(name)) !== 'm1:AAAA'))).some(Boolean), 'a corrupted name rewritten').toBe(true);
    expect(sam.device).not.toBe(row.device);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('a tier with more epochs than a device takes: the profile gets 256 of them, the newest and the first among them, and can still be written in', async () => {
    const h = await hostWithSam(), { f, sam, samVault, ownTier, e, childPass, index, delivered } = h;
    const state = f.snapshot()!.model.items.get(itemKey(sam.person, samVault.vaultId, 'vault.config'))!.result.state!, tiers = structuredClone(state.fields['tiers'] as Record<string, { epochs: Epochs }>);
    tiers[ownTier]!.epochs = [...tiers[ownTier]!.epochs, ...Array.from({ length: 299 }, (_, n) => ({ id: e(n + 2).own, root_fp: samVault.rootFp }))] as Epochs;
    const saved = await f.saveMany([{ vaultOwner: sam.person, tierName: 'keepers', content: { type: 'vault.config', item: samVault.vaultId, op: 'edit', set: { tiers } } }],
      { expectedItems: [{ vaultOwner: sam.person, item: samVault.vaultId, type: 'vault.config', factIds: state.factIds }] });
    if (!saved.ok) throw new Error('config refused: ' + saved.reason);
    await childPass(); const got = await index(ownTier);
    expect(got).toHaveLength(256); expect([1, 2, 45, 46, 300].map((n) => got.includes(e(n).own))).toEqual([true, false, false, true, true]);
    expect(await delivered(ownTier)).toEqual(got); expect(h.w.errors).toEqual([]);
    await h.s.close();
  }, 120_000);

  it('6 (cost pin): a second pass with no new epoch commits nothing, raises no generation, keeps the names, and causes no extra evidence read', async () => {
    const h = await hostWithSam(), { w, s, f, probe, childPass, handoverNames } = h;
    await rotateAwayRemote(h);
    await childPass();
    // A judged key: X is answered at e2; P judges "not sent" from a read at this generation.
    await s.withHost((host) => rotateForRemovals(host.fathom()));
    const generation = f.epochStagingGeneration(), commits = probe.counts.handoverCommits, names = await handoverNames();
    await childPass();
    expect(probe.counts.handoverCommits - commits, 'no hand-over commit').toBe(0);
    expect(f.epochStagingGeneration(), 'the generation is unchanged').toBe(generation);
    expect(await handoverNames(), 'the names are unchanged').toEqual(names);
    const reads = probe.counts.handoverNameReads;
    expect(await s.withHost((host) => rotateForRemovals(host.fathom()))).toBe(0);
    expect(probe.counts.handoverNameReads - reads, 'no evidence read for an already judged key').toBe(0);
    expect(w.errors).toEqual([]);
    await s.close();
  });
});
