import { describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../test/deterministic-sign';
import { addChild, familyWorld, type FamilyWorld, GUARDIAN_ANSWERS, listDevice, SAM, until } from '../../../test/fakes/family-world';
import { type DeviceKey, deviceItemId, newDeviceKey, type VerifiedEvent, wireJson } from '../core';
import { buildBatchTemplate } from '../core/batches/batch';
import { sealFact } from '../core/events/seal';
import { loadKeyRing } from '../core/keys/keyring';
import { insecureSeededRng } from '../core/ports';
import { abandonRestore, goOnWithRestore, makeExport, RECOVERY_ID, restoreFromFile, resumeRecovery } from './backup';
import { cutAway } from './child-devices';
import { restoreRecoverKey } from './device-db';
import { answerUsedBefore, signIn } from './first-run';
import type { ProfileRow } from './profiles';
import { canCancelRekey, findRekey, type RekeyPorts, type RekeyResult, rekeyProfile } from './rekey';
import { readRestoreWait } from './restore-wait';
import type { ProfileSession } from './runtime';
import { stayingRemoved } from './stays-removed';

// Neither a restore nor a new sign-in brings a removed device back (spec 02 §2, §4). The device they replace had removed others by itself: an earlier version asked My Signet for no signature, or it
// was still waiting when the phone was lost. The recovery takes every such removal away with the device that made it, so what it had removed is removed by the identity, or by the new device, instead.

let entries = 0;
const entry = () => ({ type: 'entry' as const, item: (++entries).toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: 'text' } });
const binding = (d: DeviceKey) => ({ type: 'device' as const, item: deviceItemId(d.pubkey), op: 'create' as const, set: { device: d.pubkey, label: 'Device', platform: 'web' } });
const removal = (device: string, cut: string) => ({ type: 'device' as const, item: deviceItemId(device), op: 'edit' as const, set: { removal: { cut, by: 'device' } } });

/** What another device of `person` writes, without an app of its own: facts, and the batches `signer` signs over them. */
async function writer(w: FamilyWorld, s: ProfileSession, key: DeviceKey, person: string, signer: DeviceKey) {
  const rng = insecureSeededRng(`writer ${key.pubkey}`), snap = s.snapshot()!, record = snap.records.at(-1)!;
  const under = async (owner: string) => {
    const tierId = record.vaults.find((v) => v.pubkey === owner)!.tiers[record.children.some((c) => c.pubkey === owner) ? 'own' : 'family']!, epochId = [...snap.ledger.facts.values()].find((f) => f.tierId === tierId)!.epochId;
    return { tierId, epochId, tierKey: await s.withHost(async (host) => (await loadKeyRing({ keyStore: host.keyStore, record, records: snap.records, vaultConfigs: new Map() })).keyFor(tierId, epochId)!.slice()) };
  };
  let counter = 0, l = BigInt(snap.highWater) + 1n, n = 0, prev: string | null = null, end = 0, open: string[] = [];
  const send = async (content: object, owner = person): Promise<string> => {
    const event: VerifiedEvent = sealFact({ key, ...(await under(owner)), content: { v: 1, l: String(++l), ...content } as Parameters<typeof sealFact>[0]['content'], counter: ++counter, createdAt: w.clock.nowSeconds(), rng });
    open.push(event.id); await s.fathom().receive([JSON.parse(wireJson(event)) as unknown]); return event.id;
  };
  /** The identity's next batch over what it wrote; the cut that names it. */
  const batch = async (): Promise<string> => {
    const event = signDeterministic(buildBatchTemplate({ device: key.pubkey, n: ++n, prev, range: [end + 1, end + open.length], factIds: open, saltHex: 'ee'.repeat(16), createdAt: w.clock.nowSeconds() }), signer.secretKey);
    end += open.length; prev = event.id; open = []; await send({ type: 'batch', item: event.id.slice(0, 32), op: 'create', set: { batch: event } }); return `${n}:${event.id}`;
  };
  return { send, batch };
}

/** A guardian's device, Sam in the family, and the devices it removed by its own word alone. Each wrote something before, and more since. */
async function removedByOneDevice(w: FamilyWorld, links: 'sign' | 'skip') {
  const g0 = await w.setUpGuardian(GUARDIAN_ANSWERS), s = await w.open(w.main.runtime, g0), f = s.fathom(), samKey = w.persona('sam').key, sam = samKey.pubkey, mine = g0.person;
  await addChild(w, s, 'sam', links === 'sign' ? SAM : { ...SAM, links: 'skip', persona: sam });
  const child = (await w.db.profiles()).find((p) => p.role === 'child')!; await w.db.removeProfile(child.id); w.stores.delete(child.device); w.inner.delete(child.id); // The tablet with Sam's profile is gone.
  const save = async (owner: string, ...contents: object[]): Promise<void> => {
    const r = await f.saveMany(contents.map((content) => ({ vaultOwner: owner, tierName: owner === mine ? 'family' as const : 'own' as const, content: content as never }))); if (!r.ok) throw new Error(`not saved: ${JSON.stringify(r)}`);
    const batch = await f.requestBatch(); if (batch?.state !== 'signed') throw new Error('no batch'); await s.settled();
  };
  const key = (name: string): DeviceKey => newDeviceKey(insecureSeededRng(`removed ${links} ${name}`)), all = { plain: key('plain'), listed: key('listed'), first: key('first'), second: key('second'), live: key('live'), kid: key('kid'), kidByLive: key('kid by live') }, stranger = key('stranger');
  type Name = keyof typeof all; const cuts = new Map<string, string>(), before = new Map<string, string>(), since = new Map<string, string>(), pens = new Map<string, Awaited<ReturnType<typeof writer>>>();
  const pen = async (name: Name, owner: string) => { const p = pens.get(name) ?? await writer(w, s, all[name], owner, owner === mine ? w.identity : samKey); pens.set(name, p); return p; };
  /** It writes, and one more thing after its batch once it is removed. */
  const used = async (name: Name, owner: string): Promise<void> => { const p = await pen(name, owner); before.set(name, await p.send(entry())); cuts.set(name, await p.batch()); };
  const after = async (name: Name, owner: string): Promise<void> => { since.set(name, await (await pen(name, owner)).send(entry())); };
  await save(mine, ...(['plain', 'listed', 'first', 'second', 'live'] as const).map((n) => binding(all[n]))); await listDevice(w, s, mine, all.listed.pubkey);
  await save(sam, binding(all.kid)); { const p = await pen('live', mine); await p.send(binding(all.kidByLive), sam); await p.batch(); }
  for (const name of ['plain', 'listed', 'second'] as const) await used(name, mine);
  for (const name of ['kid', 'kidByLive'] as const) await used(name, sam);
  // `first` removed `second`, and is removed itself afterwards.
  { const p = await pen('first', mine); before.set('first', await p.send(entry())); await p.send(removal(all.second.pubkey, cuts.get('second')!)); cuts.set('first', await p.batch()); }
  await save(mine, ...(['plain', 'listed', 'first'] as const).map((n) => removal(all[n].pubkey, cuts.get(n)!))); await save(sam, ...(['kid', 'kidByLive'] as const).map((n) => removal(all[n].pubkey, cuts.get(n)!)));
  for (const name of ['plain', 'listed', 'first', 'second'] as const) await after(name, mine);
  for (const name of ['kid', 'kidByLive'] as const) await after(name, sam);
  { const p = await pen('listed', mine); await p.send(binding(stranger)); await p.send(entry()); }
  const names = ['plain', 'listed', 'first', 'second', 'kid', 'kidByLive'] as const;
  /** What a phone that holds this makes of each: whether it is removed where it was cut, and whether what it wrote before and since counts. */
  const look = (at: ProfileSession) => { const { ledger } = at.snapshot()!; return Object.fromEntries(names.map((n) => { const b = ledger.devices.get(all[n].pubkey); return [n, { removed: b?.cut === cuts.get(n), by: b?.by ?? null, before: ledger.status.get(before.get(n)!)?.kind, since: ledger.status.get(since.get(n)!)?.kind === 'accepted' }]; })); };
  /** "live" removes the phone itself at its last batch, and the phone writes on. */
  const removesPhone = async (): Promise<{ cut: string; since: string[] }> => {
    const chain = s.snapshot()!.ledger.chainFor(g0.device, mine), cut = `${chain.length}:${chain.at(-1)!.eventId}`, since: string[] = [];
    for (let n = 0; n < 2; n++) { const r = await f.save({ vaultOwner: mine, tierName: 'family', content: entry() as never }); if (!r.ok) throw new Error('not saved'); since.push(r.event.id); }
    const p = await pen('live', mine); await p.send(removal(g0.device, cut)); await p.batch(); return { cut, since };
  };
  return { g0, s, all, names, stranger, look, sam, removesPhone };
}
const stays = { removed: true, before: 'accepted', since: false };

const restorePorts = (w: FamilyWorld) => ({ db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e: unknown) => void w.errors.push(e) });
const rekeyPorts = (w: FamilyWorld): RekeyPorts => ({ ...restorePorts(w), pairSigner: w.signInPorts.pairSigner, checkAllowAlways: w.signInPorts.checkAllowAlways,
  keyStoreFor: (id) => Object.assign(w.keyStoreFor(id), { keyState: async () => 'grace' as const, profileKeyCopy: () => { throw new Error('no key'); }, setPin: async () => undefined }) } as RekeyPorts);

/** Whenever the family is judged anew: the devices of `d` that count as live, or as nobody's. */
function watch(s: ProfileSession, d: Awaited<ReturnType<typeof removedByOneDevice>>): Set<string> {
  const seen = new Set<string>(), look = () => { const ledger = s.snapshot()?.ledger; if (ledger?.devices.get(d.g0.device)) for (const n of d.names) if (ledger.devices.get(d.all[n].pubkey)?.cut == null) seen.add(n); };
  look(); s.fathom().subscribe(look); return seen;
}

type Hooks = { checkpoint?: (at: string) => void };
/** The phone is lost and its backup restored on another, whose recovery then runs until it is done or stops. */
async function restoring(w: FamilyWorld, d: Awaited<ReturnType<typeof removedByOneDevice>>) {
  const file = await d.s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: 'fathom test' })); if (!file.ok) throw new Error(file.reason); await d.s.close();
  await w.db.removeProfile(d.g0.id); w.stores.delete(d.g0.device); w.inner.delete(d.g0.id);
  const r = await signIn(w.signInPorts, { onUri: () => undefined }); if (!r.ok) throw new Error(r.reason); await answerUsedBefore(w.db, r.profile.id, true);
  const out = await restoreFromFile((await w.db.profile(r.profile.id))!, file.bytes, restorePorts(w), { confirmAnchor: async () => { throw new Error('not asked'); }, deviceLabel: 'New phone', platform: 'web' }); if (!out.ok) throw new Error(JSON.stringify(out));
  const open = async (o: Hooks = {}) => { const s = await w.open(w.main.runtime, (await w.db.profile(out.profile.id))!), live = watch(s, d); await resumeRecovery(s, { db: w.db, clock: w.clock, onError: (e) => void w.errors.push(e), ...o }); await s.settled();
    // "live", which the record doesn't list, is asked about first (02 §2): the person no longer has it.
    const first = readRestoreWait(stopOf(s)?.detail); if (first?.kind === 'device' && first.device === d.all.live.pubkey) { await goOnWithRestore(s, { db: w.db }, first); await s.settled(); }
    return { s, live, first };
  };
  return { profile: out.profile, open, note: () => w.db.setting(restoreRecoverKey(out.profile.id)) };
}
const stopOf = (s: ProfileSession) => s.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID);
/** The same to its end; a question about what stays removed is answered with yes. */
async function restoredFrom(w: FamilyWorld, d: Awaited<ReturnType<typeof removedByOneDevice>>) {
  const r = await restoring(w, d), { s, live } = await r.open(); return { s, live, asked: await finished(w, s, r.note) };
}
async function finished(w: FamilyWorld, s: ProfileSession, note: () => Promise<string | null>): Promise<unknown[]> {
  const asked: unknown[] = [];
  // Each question is answered with a yes, once; one that comes again, or any other stop, ends the test with what it says.
  await until(async () => {
    const stop = stopOf(s), wait = readRestoreWait(stop?.detail);
    if (wait !== null) { if (asked.some((x) => JSON.stringify(x) === JSON.stringify(wait))) throw new Error(`asked again: ${JSON.stringify(wait)}`); asked.push(wait); await goOnWithRestore(s, { db: w.db }, wait); await s.settled(); }
    else if (stop?.reason === 'signer-refused') throw new Error(`stopped: ${JSON.stringify(stop)}`);
    return (await note()) === null;
  }, 'the recovery finished'); await s.settled();
  return asked;
}
/** The person's yes to all that a new sign-in names. */
const yesTo = (r: Extract<RekeyResult, { reason: 'stay-removed' }>) => ({ acceptStay: { devices: [...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((x) => x.device), hidden: r.hidden, ...(r.removedHere ? { removedHere: true } : {}) } });
/** The person has forgotten the lock and signs in anew on the same phone: one run of that. */
async function signingInAnew(w: FamilyWorld, d: Awaited<ReturnType<typeof removedByOneDevice>>) {
  await d.s.close(); w.pins.set(d.g0.id, '123456');
  return (more: object, o: Hooks = {}): Promise<RekeyResult> => rekeyProfile(d.g0, { ...rekeyPorts(w), ...o }, { onUri: () => undefined, deviceLabel: 'This phone', platform: 'web', ...more });
}
async function signedInAnew(w: FamilyWorld, d: Awaited<ReturnType<typeof removedByOneDevice>>) {
  const run = await signingInAnew(w, d), asked: unknown[] = [];
  let r = await run({}); if (!r.ok && r.reason === 'stay-removed') { asked.push(r); r = await run(yesTo(r)); }
  if (!r.ok) throw new Error(JSON.stringify(r));
  const s = await w.open(w.main.runtime, r.profile); await s.settled(); return { s, live: new Set<string>(), asked };
}

describe.each([['a restore', restoredFrom], ['a new sign-in', signedInAnew]] as const)('what the replaced device had removed by itself stays removed after %s', (_name, recovered) => {
  const run = (links: 'sign' | 'skip') => { let once: Promise<{ d: Awaited<ReturnType<typeof removedByOneDevice>>; at: ReturnType<Awaited<ReturnType<typeof removedByOneDevice>>['look']>; before: unknown; live: Set<string>; stranger: boolean; w: FamilyWorld; asked: unknown[]; me: string }> | null = null;
    return () => once ??= (async () => { const w = familyWorld(), d = await removedByOneDevice(w, links), before = d.look(d.s), { s, live, asked } = await recovered(w, d), at = d.look(s), ledger = s.snapshot()!.ledger, stranger = ledger.devices.has(d.stranger.pubkey), me = ledger.devices.get(d.g0.device)?.by ?? 'nobody'; await s.close(); return { d, at, before, live, stranger, w, asked, me }; })(); };
  const linked = run('sign'), unlinked = run('skip');

  it('as it was before', async () => {
    const { before, me, w, d } = await linked(); expect(before).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'device' }]))); expect(me).toBe('identity'); expect(w.errors).toEqual([]);
  }, 240_000);
  it('a device of the person\'s own that the record doesn\'t list', async () => { expect((await linked()).at['plain']).toEqual({ ...stays, by: 'identity' }); }, 240_000);
  it('one that the record lists: nothing it wrote since counts, nor a device it vouched for', async () => { const { at, stranger } = await linked(); expect(at['listed']).toEqual({ ...stays, by: 'identity' }); expect(stranger).toBe(false); }, 240_000);
  it('a child\'s, set up by the replaced device or by another, where the child has linked the guardian', async () => { const { at } = await linked(); expect([at['kid'], at['kidByLive']]).toEqual([{ ...stays, by: 'identity' }, { ...stays, by: 'identity' }]); }, 240_000);
  it('a child\'s without a link', async () => { const { at } = await unlinked(); expect([at['kid'], at['kidByLive']]).toEqual([{ ...stays, by: 'device' }, { ...stays, by: 'device' }]); }, 240_000);
  it('one that a device it had removed had removed before', async () => { const { at } = await linked(); expect([at['first'], at['second']]).toEqual([{ ...stays, by: 'identity' }, { ...stays, by: 'identity' }]); }, 240_000);
  if (recovered === restoredFrom) it('and none of them counts in between', async () => { for (const { live } of [await linked(), await unlinked()]) expect([...live]).toEqual([]); }, 240_000);
});

/** The devices the question names: whose they are where they are a child's. */
const named = (list: readonly { device: string; child?: string }[]): string[] => list.map((x) => `${x.child ?? ''} ${x.device}`).sort();
const all = (d: Awaited<ReturnType<typeof removedByOneDevice>>): string[] => d.names.map((n) => `${n.startsWith('kid') ? 'Sam' : ''} ${d.all[n].pubkey}`).sort();
/** How many removals My Signet has been asked for from now on. */
function removalsAsked(w: FamilyWorld): () => number { const from = w.guardianSigner.count('sign_event', 4469); return () => w.guardianSigner.count('sign_event', 4469) - from; }
const signatures = (w: FamilyWorld, from: number): number => w.guardianSigner.requests.slice(from).filter((x) => x.method === 'sign_event').length;

describe('the person is told what stays removed before anything is signed', () => {
  it('in a restore: leaving it there signs nothing and changes nothing, and a no from My Signet stops it until it is tried again', async () => {
    let no = true; const w = familyWorld({ approve: (q) => !(no && q.kind === 4469) }), d = await removedByOneDevice(w, 'sign'), r = await restoring(w, d), from = w.guardianSigner.requests.length, asked = removalsAsked(w);
    const first = await r.open(), wait = readRestoreWait(stopOf(first.s)?.detail); if (wait?.kind !== 'stay') throw new Error(`stopped at ${JSON.stringify(stopOf(first.s))}`);
    expect(first.first).toMatchObject({ kind: 'device', device: d.all.live.pubkey, unconfirmed: true }); expect(named(wait.names)).toEqual(all(d)); expect(wait.hidden).toBe(0); expect(wait.more).toBeUndefined();
    expect(signatures(w, from)).toBe(0); expect(d.look(first.s)).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'device' }]))); await first.s.close();
    const again = await r.open(); expect(readRestoreWait(stopOf(again.s)?.detail)).toEqual(wait); expect(signatures(w, from)).toBe(0);
    expect(await goOnWithRestore(again.s, { db: w.db }, wait)).toBe(true); await again.s.settled();
    await until(() => stopOf(again.s)?.detail === 'signer-refused', 'My Signet said no'); expect(asked()).toBeGreaterThan(0); expect(signatures(w, from)).toBe(asked()); // nothing of the recovery itself
    expect(again.s.snapshot()!.ledger.devices.has(again.s.profile.device)).toBe(false); expect([...again.live]).toEqual([]);
    no = false; again.s.retry(); await again.s.settled(); expect(await finished(w, again.s, r.note)).toEqual([]);
    expect(d.look(again.s)).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'identity' }]))); await again.s.close(); expect(w.errors).toEqual([]);
  }, 240_000);

  it.each([['second', 2], ['third', 3]] as const)('and where My Signet says no to the %s, none of them counts until all are signed', async (_name, nth) => {
    let left: number = nth; const w = familyWorld({ approve: (q) => q.kind !== 4469 || --left !== 0 }), d = await removedByOneDevice(w, 'sign'), r = await restoring(w, d), { s, live } = await r.open(), wait = readRestoreWait(stopOf(s)?.detail); if (wait?.kind !== 'stay') throw new Error(`stopped at ${JSON.stringify(stopOf(s))}`);
    await goOnWithRestore(s, { db: w.db }, wait); await until(() => stopOf(s)?.detail === 'signer-refused', 'My Signet said no to one'); expect(left).toBeLessThanOrEqual(0);
    expect(d.look(s)).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'device' }]))); s.retry(); await s.settled();
    expect(await finished(w, s, r.note)).toEqual([]); expect([...live]).toEqual([]); expect(d.look(s)).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'identity' }]))); await s.close();
  }, 240_000);

  it('and the restore can still be given up there', async () => {
    const w = familyWorld(), d = await removedByOneDevice(w, 'sign'), r = await restoring(w, d), { s } = await r.open(); expect(readRestoreWait(stopOf(s)?.detail)).toMatchObject({ kind: 'stay' }); await s.close();
    expect(await abandonRestore(restorePorts(w), r.profile.id)).toMatchObject({ ok: true });
  }, 240_000);

  it('in a new sign-in: it can still be given up there, and a no stops it until it is tried again', async () => {
    let no = true; const w = familyWorld({ approve: (q) => !(no && q.kind === 4469) }), d = await removedByOneDevice(w, 'sign'), run = await signingInAnew(w, d), asked = removalsAsked(w);
    const asks = await run({}); if (asks.ok || asks.reason !== 'stay-removed') throw new Error(JSON.stringify(asks)); expect(named(asks.stay)).toEqual(all(d)); expect(asks.hidden).toBe(0); expect(asks.added?.map((x) => x.device)).toEqual([d.all.live.pubkey]); expect(asks.more).toBeUndefined();
    expect(asked()).toBe(0); expect(await canCancelRekey(rekeyPorts(w), (await findRekey(w.db, d.g0.id))!.id)).toBe(true);
    const { devices } = yesTo(asks).acceptStay; for (const less of [devices.slice(1), devices.slice(0, -1)]) expect(await run({ acceptStay: { devices: less, hidden: 0 } })).toMatchObject({ reason: 'stay-removed' }); expect(asked()).toBe(0);
    expect(await run({ acceptStay: { devices, hidden: 0 } })).toMatchObject({ ok: false, reason: 'refused', detail: 'signer-refused' });
    no = false; const r = await run({}); if (!r.ok) throw new Error(JSON.stringify(r)); // The answer is kept.
    const s = await w.open(w.main.runtime, r.profile); expect(d.look(s)).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'identity' }]))); await s.close();
  }, 240_000);

  it('in a new sign-in where My Signet says no to the second: nothing of the sign-in is signed before all of them are, and all stay removed', async () => {
    let left = 2; const w = familyWorld({ approve: (q) => q.kind !== 4469 || --left !== 0 }), d = await removedByOneDevice(w, 'sign'), run = await signingInAnew(w, d), asks = await run({}); if (asks.ok || asks.reason !== 'stay-removed') throw new Error(JSON.stringify(asks));
    const from = w.guardianSigner.requests.length, asked = removalsAsked(w);
    // A yes covers what was named with the question, the live device that the old one had set up too; one for less only brings the question again (above).
    expect(await run(yesTo(asks))).toMatchObject({ ok: false, reason: 'refused', detail: 'signer-refused' }); expect(asked()).toBeGreaterThan(1); expect(signatures(w, from)).toBe(asked());
    const r = await run({}); if (!r.ok) throw new Error(JSON.stringify(r));
    const s = await w.open(w.main.runtime, r.profile); expect(d.look(s)).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'identity' }]))); await s.close();
  }, 240_000);
});

describe('a stop in between', () => {
  const crash = (at: string): Hooks => ({ checkpoint: (point) => { if (point === at) throw new Error(`crash at ${at}`); } });
  /** Every removal was asked for once, with those of the phone, of the tablet it had set up for Sam and of "live", and lies where every phone can read it. */
  const signedOnce = async (w: FamilyWorld, d: Awaited<ReturnType<typeof removedByOneDevice>>, s: ProfileSession, asked: () => number): Promise<void> => {
    expect(asked()).toBe(3 + d.names.length);
    for (const n of d.names) expect([n, await s.fathom().removalReadable(d.all[n].pubkey, n.startsWith('kid') ? d.sam : d.g0.person)]).toEqual([n, true]);
    expect(d.look(s)).toEqual(Object.fromEntries(d.names.map((n) => [n, { ...stays, by: 'identity' }])));
  };
  it.each(['after-effect:staying-signed', 'after-effect:recovered'])('of a restore, %s: nothing is asked for twice, and all of it is saved', async (point) => {
    const w = familyWorld(), d = await removedByOneDevice(w, 'sign'), r = await restoring(w, d), asked = removalsAsked(w), first = await r.open(crash(point)), wait = readRestoreWait(stopOf(first.s)?.detail);
    if (wait?.kind !== 'stay') throw new Error(`stopped at ${JSON.stringify(stopOf(first.s))}`);
    await goOnWithRestore(first.s, { db: w.db }, wait); await until(() => stopOf(first.s)?.detail === 'setup-problem', 'it stopped'); await first.s.close(); w.errors.length = 0;
    const { s, live } = await r.open(); expect(await finished(w, s, r.note)).toEqual([]); expect([...live]).toEqual([]); await signedOnce(w, d, s, asked); await s.close(); expect(w.errors).toEqual([]);
  }, 240_000);
  it('of a new sign-in, once the new device is set up', async () => {
    const kinds: number[] = [], w = familyWorld({ approve: (q) => { if (q.kind === 4461 || q.kind === 4469) kinds.push(q.kind); return true; } }), d = await removedByOneDevice(w, 'sign'), run = await signingInAnew(w, d), asked = removalsAsked(w), asks = await run({}); if (asks.ok || asks.reason !== 'stay-removed') throw new Error(JSON.stringify(asks));
    kinds.length = 0;
    await run(yesTo(asks), crash('after-recovered')).then((r) => expect(r.ok).toBe(false), () => undefined);
    expect(kinds.slice(0, d.names.length)).toEqual(d.names.map(() => 4469)); expect(kinds.slice(d.names.length)).toContain(4461); // Those first, and then the recovery's own.
    const r = await run({}); if (!r.ok) throw new Error(JSON.stringify(r)); const s = await w.open(w.main.runtime, r.profile); await signedOnce(w, d, s, asked); await s.close();
  }, 240_000);
});

describe('a replaced device that another one had removed before keeps its cut, and the person is told what stays hidden', () => {
  it.each([['asked about there', false], ['agreed to before', true]] as const)('in a restore, the other one %s', async (_name, both) => {
    const w = familyWorld(), d = await removedByOneDevice(w, 'sign'), { cut, since } = await d.removesPhone(), r = await restoring(w, d);
    if (both) await w.db.putSetting(restoreRecoverKey(r.profile.id), JSON.stringify({ ...JSON.parse((await r.note())!) as object, gone: [d.all.live.pubkey] }));
    const { s, live } = await r.open(), wait = readRestoreWait(stopOf(s)?.detail); expect(wait).toMatchObject({ kind: 'stay', hidden: since.length });
    await finished(w, s, r.note); const { ledger } = s.snapshot()!;
    expect(ledger.devices.get(d.g0.device)).toMatchObject({ by: 'identity', cut }); expect(since.map((id) => ledger.status.get(id)?.kind)).toEqual(since.map(() => 'beyond-cut'));
    expect(ledger.devices.get(d.all.live.pubkey)?.by).toBe('identity'); expect([...live]).toEqual([]); expect(ledger.devices.get(r.profile.device)).toMatchObject({ cut: null });
    expect(cutAway(s.snapshot(), d.g0.person)).toEqual([]); // no hole in a chain, which Settings would tell of
    await s.close();
  }, 240_000);
  it.each([['still in use', false], ['replaced with it', true]] as const)('and more of it is asked about again, the other one %s', async (_name, both) => {
    const w = familyWorld(), d = await removedByOneDevice(w, 'sign'); await d.removesPhone(); const snap = d.s.snapshot()!, by = [d.g0.device, ...(both ? [d.all.live.pubkey] : [])], me = 'e'.repeat(64);
    const first = stayingRemoved(snap, by, d.g0.person, me, { stay: [], hidden: 0 }); expect(first.now.hidden).toBe(2); expect(first.question).toMatchObject({ hidden: 2 });
    expect(stayingRemoved(snap, by, d.g0.person, me, { stay: first.now.stay, hidden: 1 }).question).toMatchObject({ names: [], hidden: 2 }); expect(stayingRemoved(snap, by, d.g0.person, me, first.now).question).toBeNull();
    expect(stayingRemoved(snap, by, d.g0.person, me, { stay: first.now.stay.filter((x) => x.device !== d.all.plain.pubkey), hidden: 2 }).question?.names.map((x) => x.device)).toEqual([d.all.plain.pubkey]); await d.s.close();
  }, 240_000);
  it('in a new sign-in, whose result says how many too', async () => {
    const w = familyWorld(), d = await removedByOneDevice(w, 'sign'), { cut, since } = await d.removesPhone(), run = await signingInAnew(w, d), asks = await run({}); if (asks.ok || asks.reason !== 'stay-removed') throw new Error(JSON.stringify(asks)); expect(asks.hidden).toBe(since.length);
    // "live", which the record doesn't list, had removed this phone, so it can be the one in use: that is said, and a yes to the question without it doesn't count.
    expect(asks.removedHere).toBe(true); expect(asks.added!.map((x) => x.device)).toContain(d.all.live.pubkey); const { removedHere: _, ...unsaid } = yesTo(asks).acceptStay as { removedHere?: boolean; devices: string[]; hidden: number }; expect(await run({ acceptStay: unsaid })).toEqual(asks);
    const r = await run(yesTo(asks)); if (!r.ok) throw new Error(JSON.stringify(r)); expect(r.willCut).toEqual([{ device: d.g0.device, count: since.length, why: 'removed-before' }]);
    const s = await w.open(w.main.runtime, r.profile), { ledger } = s.snapshot()!; expect(ledger.devices.get(d.g0.device)).toMatchObject({ by: 'identity', cut }); expect(since.map((id) => ledger.status.get(id)?.kind)).toEqual(since.map(() => 'beyond-cut')); await s.close();
  }, 240_000);
});
