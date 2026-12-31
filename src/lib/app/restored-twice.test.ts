import { setImmediate, setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Family, familyOnRelay, opensWith, type Phone, removeDevice, save, takes } from '../../../test/fixtures/family-on-relay';
import { familyWorld, type FamilyWorld } from '../../../test/fakes/family-world';
import { newDeviceKey, readFactTags } from '../core';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { deviceItemId } from '../core/facts/fields';
import { insecureSeededRng } from '../core/ports';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { watchAfterRecovery } from './after-recovery';
import { goOnWithRestore, makeExport, RECOVERY_ID, restoreFromFile, resumeRecovery } from './backup';
import { restoreRecoverKey } from './device-db';
import { answerUsedBefore, signIn } from './first-run';
import type { ProfileRow } from './profiles';
import { type RekeyPorts, rekeyProfile } from './rekey';
import { readRestoreWait } from './restore-wait';
import type { ProfileSession } from './runtime';
import { rotationConfig } from './tier-rotation';
import { unreadGuardians } from './unread-guardians';

// A parent restores twice, or restores and then signs in anew, while another phone of the family is off (spec 02 §2, 04 §5, §6). A phone gives its keys only to a device whose introduction it can read, and takes
// them only from such a one. So each new phone introduces itself under the key the person's first one did, and everybody reads everybody once all are on.

/** `on`: new phones introduce themselves under the newest key, as versions up to 0.4.0 do from the second one on. */
const before = vi.hoisted(() => ({ on: false }));
vi.mock('../core/pipeline/readable-removal', async (load) => {
  const real = await load<typeof import('../core/pipeline/readable-removal')>();
  return { ...real, introductionEpoch: (...a: Parameters<typeof real.introductionEpoch>) => (before.on ? null : real.introductionEpoch(...a)) };
});

const open: (() => Promise<unknown>)[] = [];
afterEach(async () => { before.on = false; for (const close of open.splice(0).reverse()) await close().catch(() => undefined); });

type Parent = 'mum' | 'dad';
/** A parent's new phone: an app of its own over the family's relay. */
interface NewPhone { who: Parent; w: FamilyWorld; row: ProfileRow; session: ProfileSession; key: string }
const item = (n: number): string => n.toString(16).padStart(32, '0');
const has = (s: ProfileSession, n: number): boolean => [...s.snapshot()!.model.items.values()].some((x) => x.item === item(n));
const keyOf = (s: ProfileSession): Promise<string> => s.withHost(async (h) => h.device.pubkey);

/** The family, each parent with one phone or with all their devices, and the new phones as they come. */
async function family(seed: string, devices: Partial<Record<Parent, 'one'>>) {
  const f = await familyOnRelay(`restored twice ${seed}`), fresh = new Set<NewPhone>(); open.push(() => f.close());
  const { mumPhone, dadPhone } = f.sc.fx.devices; f.nextRecord((last) => ({ devices: { ...last.devices, ...(devices.mum ? { [f.mum.pubkey]: [mumPhone.pubkey] } : {}), ...(devices.dad ? { [f.dad.pubkey]: [dadPhone.pubkey] } : {}) } }));
  /** Minutes for every phone that is on, until `done`. */
  const pass = async (minutes: number, done: () => boolean | Promise<boolean> = () => false): Promise<boolean> => {
    for (let t = 0; t < minutes; t++) { if (await done()) return true; await f.pass(1); for (const p of fresh) await p.w.clock.advance(60_000); for (let k = 0; k < 60; k++) await setImmediate(); }
    return done();
  };
  const file = async (p: Phone): Promise<Uint8Array> => { const made = await p.session.withHost((h) => makeExport(h, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' })); if (!made.ok) throw new Error(made.reason); return made.bytes; };
  const put = async (s: ProfileSession, n: number, tierName: 'family' | 'private' | 'own' = 'family', owner = s.profile.person): Promise<void> => { const r = await s.fathom().save({ vaultOwner: owner, tierName, content: { type: 'entry', item: item(n), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } } }); if (!r.ok) throw new Error(JSON.stringify(r)); };
  const saysYes = (w: Pick<FamilyWorld, 'db' | 'clock'>) => ({ db: w.db, clock: w.clock, confirm: async () => true, onError: (e: unknown) => void f.errors.push(String(e)) });
  /** The recovery of a new phone to its end; each question is answered with yes. */
  const recovered = async (p: NewPhone): Promise<NewPhone> => {
    fresh.add(p); void resumeRecovery(p.session, saysYes(p.w) as never, () => { if (!p.session.closed) p.session.wantListDevices(saysYes(p.w) as never); });
    const ended = await pass(120, async () => {
      const wait = readRestoreWait(p.session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail); if (wait) { await goOnWithRestore(p.session, { db: p.w.db }, wait); p.session.retry(); }
      return (await p.w.db.setting(restoreRecoverKey(p.row.id))) === null;
    });
    expect(ended, 'the recovery ended').toBe(true); await pass(70); return p;
  };
  const restored = async (who: Parent, bytes: Uint8Array, name: string): Promise<NewPhone> => {
    const w = familyWorld({ identity: f[who].key, seed: `${seed} ${name}`, outboxEndpoints: browserEndpointCodec, startMs: f.w.clock.nowMs() }); w.main.ports.loadOutboxTransport = async () => f.relay.transport() as never;
    const r = await signIn(w.signInPorts, { onUri: () => undefined }); if (!r.ok) throw new Error(r.reason); await answerUsedBefore(w.db, r.profile.id, true);
    const out = await restoreFromFile((await w.db.profile(r.profile.id))!, bytes, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e) => void w.errors.push(e) },
      { confirmBackup: async () => true, confirmAnchor: async () => true, deviceLabel: 'New phone', platform: 'web' } as never);
    if (!out.ok) throw new Error(JSON.stringify(out));
    const session = await w.open(w.main.runtime, out.profile); open.push(() => w.main.runtime.closeProfile()); return recovered({ who, w, row: out.profile, session, key: await keyOf(session) });
  };
  const off = async (p: NewPhone): Promise<void> => { fresh.delete(p); await p.w.main.runtime.closeProfile(); };
  const on = async (p: NewPhone): Promise<void> => { await p.w.clock.advance(f.w.clock.nowMs() - p.w.clock.nowMs()); p.session = await p.w.open(p.w.main.runtime, (await p.w.db.profile(p.row.id))!); fresh.add(p); p.session.wantListDevices(saysYes(p.w) as never); };
  /** "Forgotten your PIN?": the same person signs in anew on that phone, which gets a new key. */
  const signedInAnew = async (p: NewPhone): Promise<NewPhone> => {
    const { w } = p, gone = () => Promise.reject(Object.assign(new Error('the profile key is gone'), { name: 'KeyLost' })); await off(p);
    const ports: RekeyPorts = { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, pairSigner: w.signInPorts.pairSigner, checkAllowAlways: async () => undefined, onError: (e) => void w.errors.push(e),
      keyStoreFor: (id) => { const ks = w.keyStoreFor(id); return id !== p.row.id ? ks : Object.assign(ks, { unlockGrace: gone, unlockPin: gone, keyState: async () => 'lost' as const }); } };
    const made = await rekeyProfile((await w.db.profile(p.row.id))!, ports, { onUri: () => undefined, deviceLabel: 'Phone', platform: 'web' }); if (!made.ok) throw new Error(JSON.stringify(made));
    const session = await w.open(w.main.runtime, made.profile), next = { ...p, row: made.profile, session, key: await keyOf(session) }; fresh.add(next); session.wantListDevices(saysYes(w) as never); await pass(70); return next;
  };
  let n = 0x60;
  /** Each of the two writes something: whether the other shows it, as [the first's on the second, the second's on the first]. */
  const bothWays = async (a: ProfileSession, b: ProfileSession, minutes = 200): Promise<boolean[]> => { const [x, y] = [(n += 2), n + 1]; await put(a, x, a.profile.role === 'child' ? 'own' : 'family'); await put(b, y, b.profile.role === 'child' ? 'own' : 'family'); await pass(minutes, () => has(b, x) && has(a, y)); return [has(b, x), has(a, y)]; };
  /** "Open them with My Signet" under Settings, Sync, which a phone needs where its person has several devices. */
  const presses = async (p: Phone): Promise<void> => { p.session.openMessages(); for (let k = 0; k < 250; k++) { await f.w.clock.advance(200); await setTimeout(20); } await pass(5); };
  /** The key the new phone introduced itself under, from the open header on the relay. */
  const introducedUnder = (p: NewPhone): string => readFactHeader(f.relay.events.find((e) => e.id === p.session.snapshot()!.ledger.devices.get(p.key)?.bindingFactId)!.content).epochId;
  return { f, pass, file, put, restored, signedInAnew, off, on, bothWays, presses, introducedUnder, saysYes };
}
const BOTH = [true, true];

describe('one parent\'s phone is replaced twice', { timeout: 900_000 }, () => {
  it.each([
    ['one new phone, the other parent has two devices and presses', false, true, 'two'], ['two, and they press after each', true, true, 'two'], ['two, and they press only after the second', true, false, 'two'],
    ['one, while the other parent\'s only phone was off', false, false, 'one'], ['two, while it was off', true, false, 'one'],
  ] as const)('%s: both read each other, and nothing written on the way is lost', async (name, second, between, his) => {
    const h = await family(name, his === 'one' ? { dad: 'one' } : {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), off = his === 'one'; await h.pass(10);
    await save(mum, f.mum.pubkey, 1); await h.put(mum.session, 3, 'private'); await h.pass(5); const file = await h.file(mum); await save(mum, f.mum.pubkey, 2); await h.pass(5); await mum.close(); if (off) await dad.close();
    let last = await h.restored('mum', file, 'first'); await h.put(last.session, 4); await h.put(last.session, 5, 'private'); await h.pass(5);
    if (between) { await h.presses(dad); expect(await h.bothWays(last.session, dad.session)).toEqual(BOTH); }
    if (second) { await h.off(last); last = await h.restored('mum', file, 'second'); }
    if (off) await dad.open(); else if (!between || second) await h.presses(dad);
    expect(await h.bothWays(last.session, dad.session)).toEqual(BOTH);
    expect([1, 2, 3, 4, 5].filter((n) => !has(last.session, n)), 'lost on her last phone').toEqual([]); expect([1, 2, 4].filter((n) => !has(dad.session, n)), 'not on his').toEqual([]); expect([3, 5].filter((n) => has(dad.session, n)), 'private, on his').toEqual([]);
    expect(unreadGuardians(last.session.snapshot()!, f.mum.pubkey, last.key)).toEqual([]); expect(unreadGuardians(dad.session.snapshot()!, f.dad.pubkey, dad.key.pubkey)).toEqual([]);
  });

  it('the second time by a new sign-in on the new phone, while the other parent\'s phone was off', async () => {
    const h = await family('anew', { dad: 'one' }), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'); await h.pass(10); const file = await h.file(mum); await mum.close(); await dad.close();
    const last = await h.signedInAnew(await h.restored('mum', file, 'first')); await dad.open();
    expect(await h.bothWays(last.session, dad.session)).toEqual(BOTH);
  });

  it('a child\'s phone that was off reads the last one, and is read', async () => {
    // Mum's phone set up Sam's, and a restore of hers would remove it (02 §2): so it is Dad who restores, and Mum's phone lists his new ones.
    const h = await family('child', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); mum.session.wantListDevices(h.saysYes({ db: mum.db, clock: f.w.clock } as never) as never);
    await h.pass(10); const file = await h.file(dad); await dad.close(); await sam.close();
    await h.off(await h.restored('dad', file, 'first')); const last = await h.restored('dad', file, 'second'); await sam.open();
    expect(await h.bothWays(last.session, sam.session)).toEqual(BOTH); expect(takes(sam, last.key)).toBe('live');
  });

  it('from a backup made before a removal: the removed device reads how the new phones introduce themselves and which devices they remove, nothing else', async () => {
    const h = await family('older backup', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), tier = f.sc.fx.vaults.mum.tiers.family!; await h.pass(10); const file = await h.file(mum);
    expect((await removeDevice(f, dad, f.dadLaptop.pubkey)).waiting).toEqual([]); await h.pass(60); await save(mum, f.mum.pubkey, 2); await h.pass(5);
    const newest = readFactHeader(f.relay.events.filter((e) => readFactTags(e)?.tierId === tier && e.pubkey === mum.key.pubkey).at(-1)!.content).epochId; await mum.close(); await dad.close();
    const first = await h.restored('mum', file, 'first'), under = h.introducedUnder(first); expect(under).not.toBe(newest); await h.off(first);
    const last = await h.restored('mum', file, 'second'); expect(h.introducedUnder(last)).toBe(under); await dad.open();
    expect(await h.bothWays(last.session, dad.session)).toEqual(BOTH);
    const opened = last.session.snapshot()!.ledger.openedContent, reads = f.relay.events.filter((e) => e.pubkey === last.key && e.kind === 4460 && opensWith(f, e.id, [f.dadLaptop], [])).map((e) => { const c = opened.get(e.id)!; return `${c.type} ${c.op} ${Object.keys(c.set ?? {}).sort().join()}`; });
    expect([...new Set(reads)].sort()).toEqual(['batch create batch', 'device create device,label,platform,record_version', 'device edit removal']); expect(reads.filter((x) => !x.startsWith('device edit'))).toHaveLength(2);
  });

  it('phones that a version up to 0.4.0 left apart stay apart, until that parent restores once more', async () => {
    const h = await family('apart', { dad: 'one' }), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'); await h.pass(10); const file = await h.file(mum); await mum.close(); await dad.close(); before.on = true;
    // Those versions made the next key of her tier as soon as a restored phone had removed the one before it; this one waits with new roots until his phone has been heard from.
    const first = await h.restored('mum', file, 'first'), held = first.session.snapshot()!, next = rotationConfig(held, held.records.at(-1)!.vaults.find((v) => v.pubkey === f.mum.pubkey)!, ['family'])!;
    expect(await first.session.fathom().save(next.req)).toMatchObject({ ok: true }); await h.pass(5); await h.off(first);
    const apart = await h.restored('mum', file, 'second'); expect(h.introducedUnder(apart)).toMatch(/^e2-/); before.on = false; await dad.open();
    expect(await h.bothWays(apart.session, dad.session, 60)).toEqual([false, false]); expect(takes(dad, apart.key)).toBe('unknown');
    const again = await h.file({ session: apart.session } as Phone); await h.off(apart); const last = await h.restored('mum', again, 'third');
    expect(await h.bothWays(last.session, dad.session)).toEqual(BOTH);
  });
});

it('one parent\'s phone is replaced three times while the other\'s is off, so that more messages wait for them than one press opens: Settings goes on saying that some wait, and with a second press both read each other', { timeout: 900_000 }, async () => {
  const h = await family('past one press', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'); await h.pass(10); const file = await h.file(mum); await mum.close(); await dad.close();
  for (const name of ['first', 'second']) await h.off(await h.restored('mum', file, name));
  const last = await h.restored('mum', file, 'third'); await dad.open(); await h.pass(5);
  const waiting = (): number => { let n = 0; dad.session.subscribeSyncStatus((x) => { n = x.kind === 'ready' ? x.transport.messagesWaiting ?? 0 : 0; })(); return n; };
  expect(waiting()).toBeGreaterThan(16); await h.presses(dad); expect(waiting()).toBeGreaterThan(0);
  await h.presses(dad); expect(takes(dad, last.key)).toBe('live'); expect(await h.bothWays(last.session, dad.session)).toEqual(BOTH);
});

it('each parent\'s phone is replaced, each while the other\'s is off: they read each other', { timeout: 900_000 }, async () => {
  const h = await family('both', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'); await h.pass(10); const hers = await h.file(mum), his = await h.file(dad); await mum.close(); await dad.close();
  const her = await h.restored('mum', hers, 'her new one'); await h.off(her); const him = await h.restored('dad', his, 'his new one'); await h.on(her);
  expect(await h.bothWays(her.session, him.session, 300)).toEqual(BOTH);
});

describe('a parent restores right after the managing guardian changed the record', { timeout: 900_000 }, () => {
  it.each([['nothing', false], ['one entry', true]] as const)('and wrote %s since: the managing guardian is asked about the new phone, and after the yes both read each other', async (name, writes) => {
    // A restored phone can't open the managing guardian's family tier, so it can't tell how far on the version is that its first fact may name (05 §3).
    const h = await family(`the record last, then ${name}`, { mum: 'one' }), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), version = (s: ProfileSession): number => s.snapshot()!.records.at(-1)!.version, first = version(mum.session); await h.pass(30);
    const asks = (yes: (device: string) => boolean): void => { mum.session.wantListDevices({ ...h.saysYes({ db: mum.db, clock: f.w.clock }), confirm: async (ask: { device: string }) => yes(ask.device) } as never); };
    const listed = (): boolean => [f.laptop.pubkey, f.tablet.pubkey].every((d) => mum.session.snapshot()!.records.at(-1)!.devices[f.mum.pubkey]!.includes(d));
    asks(() => true); for (let t = 0; t < 60 && !(listed() && version(dad.session) === version(mum.session)); t++) { await h.pass(1); await setTimeout(20); }
    expect([listed(), version(dad.session) > first, version(dad.session)], 'she listed her other devices, and his phone knows').toEqual([true, true, version(mum.session)]);
    if (writes) await h.put(dad.session, 1); await h.pass(5); const file = await h.file(dad); await dad.close(); await mum.close();
    const last = await h.restored('dad', file, 'only'), asked: string[] = []; await mum.open(); asks((device) => { asked.push(device); return true; });
    for (let t = 0; t < 60 && !asked.includes(last.key); t++) { await h.pass(1); await setTimeout(20); }
    expect([...mum.session.snapshot()!.ledger.conflicts]).toEqual([]); expect(asked).toEqual([last.key]);
    expect(await h.bothWays(mum.session, last.session)).toEqual(BOTH);
  });
});

it('one parent\'s phone is replaced twice while the managing parent\'s is off, and the second one\'s message arrives while the question about the first is open: she is asked about the second instead, which after her yes saves, and both read each other', { timeout: 900_000 }, async () => {
  const h = await family('two waiting', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), me = f.dad.pubkey; await h.pass(10); const file = await h.file(dad); await dad.close(); await mum.close();
  const first = await h.restored('dad', file, 'first'); await h.off(first);
  const before = new Set(f.relay.events.map((e) => e.id)), last = await h.restored('dad', file, 'second');
  const later = f.relay.events.filter((e) => !before.has(e.id) && e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === f.mum.pubkey)); for (const e of later) f.relay.events.splice(f.relay.events.indexOf(e), 1);
  const asked: string[] = []; let answer: (yes: boolean) => void = () => undefined;
  await mum.open(); mum.session.wantListDevices({ ...h.saysYes({ db: mum.db, clock: f.w.clock }), confirm: (ask: { device: string }) => (asked.push(ask.device) === 1 ? new Promise<boolean>((r) => { answer = r; }) : Promise.resolve(true)) } as never);
  const listed = (): string[] => mum.session.snapshot()!.ledger.record.devices[me]!;
  expect(await h.pass(90, () => asked.length > 0)).toBe(true); expect(asked).toEqual([first.key]);
  for (const e of later) f.relay.publish(e); await h.pass(60);
  // Her yes to the question she had open: it was taken back, so it lists nothing by itself.
  answer(true); await h.pass(120, () => listed().includes(last.key)); await h.pass(70);
  expect(takes(mum, last.key)).toBe('live');
  await h.put(last.session, 7);
  expect(await h.bothWays(last.session, mum.session)).toEqual(BOTH);
  // She is asked about the first again, and says yes: both are listed, and only the second counts.
  expect(await h.pass(120, () => listed().includes(first.key))).toBe(true);
  expect(asked.slice(0, 3)).toEqual([first.key, last.key, first.key]);
  expect([listed().includes(last.key), takes(mum, first.key), takes(mum, last.key)]).toEqual([true, 'unknown', 'live']);
});

/** The managing parent's phone holds what binds his first new phone; it is closed with that question unanswered, and then he restores again. */
async function askedThenClosed(seed: string) {
  const h = await family(seed, {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), me = f.dad.pubkey; await h.pass(10); const file = await h.file(dad); await dad.close(); await mum.close();
  const first = await h.restored('dad', file, 'first'); await h.off(first); const asked: string[] = [];
  const asks = (answer: () => Promise<boolean>): void => void mum.session.wantListDevices({ ...h.saysYes({ db: mum.db, clock: f.w.clock }), confirm: (q: { device: string }) => { asked.push(q.device); return answer(); } } as never);
  await mum.open(); asks(() => new Promise<boolean>(() => undefined)); expect(await h.pass(90, () => asked.length > 0)).toBe(true); expect(asked).toEqual([first.key]); await h.pass(20); await mum.close(); asked.length = 0;
  const last = await h.restored('dad', file, 'second');
  return { h, f, mum, first, last, asked, asks, listed: (): string[] => mum.session.snapshot()!.ledger.record.devices[me]! };
}

it('the managing parent\'s phone is opened again after the second restore, and the first question there is answered with yes at once: it is about the second, which saves, and both read each other', { timeout: 900_000 }, async () => {
  const { h, mum, last, asked, asks, listed } = await askedThenClosed('opened again');
  await mum.open(); asks(() => Promise.resolve(true));
  await h.pass(120, () => listed().includes(last.key)); await h.pass(70);
  expect(takes(mum, last.key)).toBe('live');
  expect(asked[0]).toBe(last.key);
  await h.put(last.session, 7);
  expect(await h.bothWays(last.session, mum.session)).toEqual(BOTH);
});

it('a restored phone has added a laptop by camera before the managing parent says yes to it: she is asked about the phone first, also right after her app is opened again, and both stay live', { timeout: 900_000 }, async () => {
  const h = await family('phone and laptop', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), me = f.dad.pubkey; await h.pass(10); const file = await h.file(dad); await dad.close(); await mum.close();
  const phone = await h.restored('dad', file, 'only'), asked: string[] = [];
  // The laptop's key sorts before the phone's, so the order of the keys alone would put it first.
  let n = 0, laptop = newDeviceKey(insecureSeededRng('laptop 0')); while (laptop.pubkey > phone.key) laptop = newDeviceKey(insecureSeededRng(`laptop ${++n}`));
  const added = await phone.session.fathom().save({ vaultOwner: me, tierName: 'family', content: { type: 'device', item: deviceItemId(laptop.pubkey), op: 'create', set: { device: laptop.pubkey, label: 'Laptop', platform: 'web', record_version: phone.session.snapshot()!.records.at(-1)!.version } } } as never); expect(added.ok).toBe(true);
  const asks = (answer: () => Promise<boolean>): void => void mum.session.wantListDevices({ ...h.saysYes({ db: mum.db, clock: f.w.clock }), confirm: (q: { device: string }) => { asked.push(q.device); return answer(); } } as never);
  await mum.open(); asks(() => new Promise<boolean>(() => undefined)); expect(await h.pass(200, () => takes(mum, laptop.pubkey) === 'live')).toBe(true); await h.pass(5); await mum.close(); asked.length = 0;
  await mum.open(); asks(() => Promise.resolve(true)); await h.pass(60);
  expect(asked).toEqual([phone.key, laptop.pubkey]); expect(mum.session.snapshot()!.records.at(-1)!.devices[me]!.slice(-2)).toEqual([phone.key, laptop.pubkey]);
  expect([phone.key, laptop.pubkey].map((d) => takes(mum, d))).toEqual(['live', 'live']);
  expect(await h.bothWays(phone.session, mum.session)).toEqual(BOTH);
});

it('the managing parent has said yes to the first new phone before any message of the second reached her: the second asks about the first, and once that is removed it counts, and both read each other', { timeout: 900_000 }, async () => {
  const h = await family('yes to the first', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), me = f.dad.pubkey; await h.pass(10); const file = await h.file(dad); await dad.close(); await mum.close();
  const first = await h.restored('dad', file, 'first'); await h.off(first); const before = new Set(f.relay.events.map((e) => e.id)), last = await h.restored('dad', file, 'second');
  // What the second one sent her comes only after her yes.
  const late = f.relay.events.filter((e) => !before.has(e.id) && e.kind === 1059 && e.tags.some((t) => t[0] === 'p' && t[1] === f.mum.pubkey)); expect(late.length).toBeGreaterThan(0); for (const e of late) f.relay.events.splice(f.relay.events.indexOf(e), 1);
  const listed = (): string[] => mum.session.snapshot()!.records.at(-1)!.devices[me]!;
  await mum.open(); mum.session.wantListDevices(h.saysYes({ db: mum.db, clock: f.w.clock }) as never); expect(await h.pass(90, () => listed().includes(first.key))).toBe(true); for (const e of late) f.relay.publish(e); await h.pass(30);
  expect([takes(mum, first.key), takes(mum, last.key)]).toEqual(['live', 'unknown']);
  // As the app does whenever a profile is open (family-host.svelte.ts).
  const off = watchAfterRecovery(last.session, h.saysYes(last.w) as never), asked: string[] = [];
  await h.pass(150, async () => {
    const wait = readRestoreWait(last.session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail);
    if (wait) { expect(wait).toMatchObject({ kind: 'device', again: true }); asked.push(wait.kind === 'device' ? wait.device : wait.kind); await goOnWithRestore(last.session, { db: last.w.db }, wait); last.session.retry(); }
    return takes(mum, last.key) === 'live' && listed().includes(last.key);
  });
  expect(asked).toEqual([first.key]); expect([takes(mum, first.key), takes(mum, last.key)]).toEqual(['removed', 'live']);
  expect(await h.bothWays(last.session, mum.session)).toEqual(BOTH); off();
});

it('the managing parent has said yes to the first new phone before the second restore begins: that restore removes the first, she is asked about the second, and both read each other', { timeout: 900_000 }, async () => {
  const h = await family('yes before', {}), { f } = h, mum = await f.phone('mum'), dad = await f.phone('dad'), me = f.dad.pubkey; await h.pass(10); const file = await h.file(dad); await dad.close();
  const listed = (): string[] => mum.session.snapshot()!.records.at(-1)!.devices[me]!, asked: string[] = [];
  mum.session.wantListDevices({ ...h.saysYes({ db: mum.db, clock: f.w.clock }), confirm: async (q: { device: string }) => { asked.push(q.device); return true; } } as never);
  const first = await h.restored('dad', file, 'first'); expect(await h.pass(90, () => listed().includes(first.key))).toBe(true); await h.pass(10); await h.off(first);
  const last = await h.restored('dad', file, 'second'); await h.pass(120, () => listed().includes(last.key));
  expect(asked).toEqual([first.key, last.key]); expect([takes(mum, first.key), takes(mum, last.key)]).toEqual(['removed', 'live']);
  expect(await h.bothWays(last.session, mum.session)).toEqual(BOTH);
});

it('with a relay that never answers, the question about a self-bound device is asked after two minutes and not before, and closing while it waits leaves no timer', { timeout: 900_000 }, async () => {
  const { f, mum, first, asked, asks } = await askedThenClosed('no relay');
  for (const kind of ['facts', 'wraps', 'notices'] as const) f.relay.slow(kind);
  const waits: { over: boolean }[] = [], schedule = f.w.clock.schedule.bind(f.w.clock);
  const spy = vi.spyOn(f.w.clock, 'schedule').mockImplementation((ms, fn) => { if (ms !== 120_000) return schedule(ms, fn); const wait = { over: false }; waits.push(wait); const cancel = schedule(ms, () => { wait.over = true; fn(); }); return () => { wait.over = true; cancel(); }; });
  const settle = async (ms: number): Promise<void> => { await f.w.clock.advance(ms); for (let k = 0; k < 200; k++) await setImmediate(); await vi.dynamicImportSettled(); };
  try {
    await mum.open(); asks(() => Promise.resolve(false)); await mum.close();
    expect([waits.length, waits.every((w) => w.over), asked]).toEqual([1, true, []]);
    await mum.open(); asks(() => new Promise<boolean>(() => undefined));
    await settle(60_000); await settle(59_000); expect(asked, 'not before two minutes').toEqual([]);
    await settle(1_000); await settle(0); expect(asked, 'after two minutes, at once').toEqual([first.key]);
  } finally { spy.mockRestore(); for (const kind of ['facts', 'wraps', 'notices'] as const) f.relay.answer(kind); }
});

it('a device added by camera from another one is asked about without waiting for the messages', { timeout: 900_000 }, async () => {
  const f = await familyOnRelay('restored twice camera', { unlisted: 'dadLaptop' }); open.push(() => f.close());
  for (const kind of ['facts', 'wraps', 'notices'] as const) f.relay.slow(kind);
  const mum = await f.phone('mum'), asked: string[] = [];
  mum.session.wantListDevices({ db: mum.db, clock: f.w.clock, confirm: (q: { device: string }) => { asked.push(q.device); return new Promise<boolean>(() => undefined); } } as never);
  for (let k = 0; k < 20 && asked.length === 0; k++) { await f.w.clock.advance(1_000); for (let n = 0; n < 60; n++) await setImmediate(); await vi.dynamicImportSettled(); }
  expect(asked).toEqual([f.dadLaptop.pubkey]);
  for (const kind of ['facts', 'wraps', 'notices'] as const) f.relay.answer(kind);
});
