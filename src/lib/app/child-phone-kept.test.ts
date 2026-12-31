import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeSigner } from '../../../test/fake-signer';
import { familyWorld } from '../../../test/fakes/family-world';
import { type Family, familyOnRelay, type Phone, removeKidDevice, save, shows, takes } from '../../../test/fixtures/family-on-relay';
import { whileTimePasses } from '../../../test/fixtures/restored-family';
import { deviceItemId, newDeviceKey } from '../core';
import { insecureSeededRng } from '../core/ports';
import { canOpen, todo } from '../../../test/fixtures/restored-family';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { watchAfterRecovery } from './after-recovery';
import { goOnWithRestore, makeExport, RECOVERY_ID, restoreFromFile, resumeRecovery } from './backup';
import { pendingCuts, readTell } from './child-devices';
import { restoreRecoverKey, restoreTellKey } from './device-db';
import { heldDevices } from './family-making';
import { answerUsedBefore, signIn } from './first-run';
import type { ProfileRow } from './profiles';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import { canCancelRekey, findRekey, type RekeyOptions, type RekeyPorts, type RekeyResult, rekeyProfile } from './rekey';
import { readRestoreWait, type RestoreWait } from './restore-wait';
import { rootsOwed } from './roots-after-restore';
import type { ProfileSession } from './runtime';

// A parent restores on a new phone, or signs in anew, and a child has a phone of their own that the replaced one had set up (spec 02 §2). Whole apps over one relay (family-on-relay.ts): Mum's phone set up
// Sam's phone, Sam's tablet and Ada's tablet, and her own tablet set up a profile of Sam's. Mum manages the family. Only Sam's phone is an app here.

let f: Family; afterEach(async () => { await f.close(); });
type Any = Pick<Phone, 'session'>;
type Answers = (wait: RestoreWait) => RestoreWait | null;

const backupOf = async (p: Any): Promise<Uint8Array> => { const made = await p.session.withHost((h) => makeExport(h, { clock: f.w.clock, rng: f.w.rng, app: 'fathom test' })); if (!made.ok) throw new Error(made.reason); return made.bytes; };
/** A device of that parent's with a new key, over the same relay and in the same minutes. */
function newDevice(who: 'mum' | 'dad') {
  const w = familyWorld({ identity: f.sc.fx.people[who].key, outboxEndpoints: browserEndpointCodec, seed: `${who} anew`, clock: f.w.clock }), open: { session: ProfileSession | null } = { session: null };
  w.main.ports.loadOutboxTransport = async () => f.relay.transport() as never;
  const ports = { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e: unknown) => void f.errors.push(String(e)) };
  const at = async (id: string) => {
    const key = (await w.db.profile(id))!.device, start = async (): Promise<void> => {
      p.session = await w.open(w.main.runtime, (await w.db.profile(id))!); p.session.subscribeSyncStatus(() => undefined); open.session = p.session;
      const lists = (): void => void p.session.wantListDevices({ ...w.familyPorts, confirm: async () => true, onError: ports.onError });
      if (!(await resumeRecovery(p.session, { db: w.db, clock: w.clock, onError: ports.onError }, lists))) lists();
    };
    const p = { w, ports, id, key, session: null as unknown as ProfileSession, start, close: () => w.main.runtime.closeProfile(), left: async () => (await w.db.setting(restoreRecoverKey(id))) !== null, wait: () => readRestoreWait(p.session.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail) };
    await start(); return p;
  };
  return { w, ports, at, open, close: async () => { if (open.session && !open.session.closed) await w.main.runtime.closeProfile(); } };
}
const opened: ReturnType<typeof newDevice>[] = []; afterEach(async () => { for (const d of opened.splice(0)) await d.close(); });

async function restored(who: 'mum' | 'dad', file: Uint8Array) {
  const d = newDevice(who); opened.push(d); const { w, ports } = d, r = await signIn(w.signInPorts, { onUri: () => undefined }); if (!r.ok) throw new Error(r.reason); await answerUsedBefore(w.db, r.profile.id, true);
  const out = await restoreFromFile((await w.db.profile(r.profile.id))!, file, ports, { confirmAnchor: async () => true, deviceLabel: 'New phone', platform: 'web' }); if (!out.ok) throw new Error(JSON.stringify(out));
  return d.at(out.profile.id);
}
type Restored = Awaited<ReturnType<typeof restored>>;
/** Minutes go by until the restore is through, or until a question stays without an answer; what was asked, in turn. */
async function finish(p: Restored, answers: Answers, most = 60): Promise<RestoreWait[]> {
  const asked: RestoreWait[] = [];
  for (let minutes = 0; minutes < most && await p.left(); minutes++) {
    const wait = p.wait();
    if (wait) { if (!asked.some((x) => JSON.stringify(x) === JSON.stringify(wait))) asked.push(wait); const back = answers(wait); if (back === null) return asked; await goOnWithRestore(p.session, { db: p.w.db }, back); }
    await f.pass(1); await setTimeout(20);
  }
  expect(await p.left()).toBe(false); return asked;
}
/** Minutes go by until `check` holds. What an app loads on first use takes real time, so each minute has a little of it. */
async function until(check: () => boolean, most: number): Promise<void> { for (let minutes = 0; minutes < most && !check(); minutes++) { await f.pass(1); await setTimeout(20); } }
const device = (name: 'samPhone' | 'tabletSam' | 'tabletAda'): string => f.sc.fx.devices[name].pubkey;
/** Who reads which of these entries. */
const read = (by: Any[], ns: number[]): boolean[][] => by.map((p) => ns.map((n) => shows(p as Phone, n)));
/** The person no longer has any other device of their own; of the children's, those in `gone` are removed and the rest stay. */
const answering = (gone: string[], first: () => unknown = () => undefined): Answers => (w) => { first(); return w.kind === 'child' && gone.includes(w.device) ? { ...w, remove: true } : w; };
const about = (asked: RestoreWait[]): string[] => asked.map((w) => (w.kind === 'child' ? `${w.name}: ${w.device}` : w.kind === 'device' ? w.device : w.kind));
/** The devices a phone takes for removed, of the children's here. */
const removed = (p: Any): string[] => [device('samPhone'), device('tabletSam'), device('tabletAda'), f.kid.pubkey].filter((d) => takes(p as Phone, d) !== 'live').sort();
const others = (): string[] => [device('tabletSam'), device('tabletAda'), f.kid.pubkey].sort();
const saveAs = (p: Any, owner: string, n: number, tier?: 'own'): Promise<string> => save(p as Phone, owner, n, tier);
/** The record lists Dad's phone alone. With two of his, a restored phone of Mum's can't tell which of them is in use and sends it to neither: he hears of that phone only once he presses in Settings, Sync (05 §5). */
const oneOfDads = (): void => f.nextRecord(({ devices }) => ({ devices: { ...devices, [f.dad.pubkey]: [f.sc.fx.devices.dadPhone.pubkey] } }));
/** Settings, Sync: "Open them with My Signet". What it needs takes real time, so the minutes go by in small steps. */
async function press(p: Any): Promise<void> { p.session.openMessages(); for (let n = 0; n < 150; n++) { await f.w.clock.advance(200); await setTimeout(20); } }
/** Mum, Dad and Sam on their phones; Sam has written entry 1. `before` runs before the phones are opened. */
async function family(seed: string, before: () => void = oneOfDads) {
  f = await familyOnRelay(seed); before(); const phones = { mum: await f.phone('mum'), dad: await f.phone('dad'), sam: await f.phone('sam') }; await f.pass(5);
  await saveAs(phones.sam, f.sam.pubkey, 1, 'own'); await f.pass(5); return phones;
}

describe('a child\'s own phone, when the parent whose phone had set it up restores on a new one', { timeout: 900_000 }, () => {
  it('goes on counting, and both parents read what the child wrote before, during and after it, with nothing pressed there; what the parent no longer knows in use is removed', async () => {
    // Dad has a phone and a laptop here, so he hears of the restore when he presses; what Sam writes reaches him all the while.
    const { mum, dad, sam } = await family('kept', () => undefined), file = await backupOf(mum); await mum.close(); await saveAs(sam, f.sam.pubkey, 2, 'own'); await f.pass(2);
    const p = await restored('mum', file); let during: Promise<string> | null = null;
    const asked = await finish(p, answering(others(), () => { during ??= saveAs(sam, f.sam.pubkey, 3, 'own'); })); await during; await f.pass(10);
    await saveAs(sam, f.sam.pubkey, 4, 'own'); await saveAs(p, f.mum.pubkey, 5); await until(() => shows(dad, 4) && shows(p as never, 4) && shows(sam, 5), 60);
    expect(read([dad, p], [1, 2, 3, 4])).toEqual([Array(4).fill(true), Array(4).fill(true)]); expect(shows(sam, 5)).toBe(true);
    expect(removed(dad)).toEqual([]); await press(dad); await until(() => removed(dad).length === 3, 60);
    expect([dad, p, sam].map((x) => takes(x as Phone, device('samPhone')))).toEqual(['live', 'live', 'live']); expect([dad, p].map(removed)).toEqual([others(), others()]);
    // Both of Mum's other devices first, then each child's: once each.
    expect(about(asked).slice(0, 2).sort()).toEqual([f.laptop.pubkey, f.tablet.pubkey].sort()); expect(about(asked).slice(2).sort()).toEqual([`Sam: ${device('samPhone')}`, `Sam: ${device('tabletSam')}`, `Ada: ${device('tabletAda')}`, `Sam: ${f.kid.pubkey}`].sort());
    expect(readTell(await p.w.db.setting(restoreTellKey(p.id))).sort()).toEqual(others()); expect(f.errors).toEqual([]);
  });

  // The recovery that is taken up again has no note of the answers of the first one. What the lost phone had set up isn't part of it: the identity had removed that phone before.
  it('stays in use, and isn\'t asked about again, when the recovery is taken up again because the managing parent had listed one more device of theirs meanwhile', async () => {
    f = await familyOnRelay('taken up again', { samBy: 'dad', oneOfDads: true }); /* Mum's phone signs the version by hand below, so she reads on her laptop. */ const mum = await f.phone('laptop'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(5); await saveAs(sam, f.sam.pubkey, 1, 'own'); await f.pass(5);
    const file = await backupOf(dad); await dad.close(); const p = await restored('dad', file), first = await finish(p, answering([])); expect(about(first)).toContain(`Sam: ${device('samPhone')}`);
    // Mum has three devices, so she hears of his new phone once she presses.
    await press(mum); await until(() => takes(mum, p.key) === 'live', 60); expect([mum, p].map((x) => takes(x as Phone, p.key))).toEqual(['live', 'live']); const off = watchAfterRecovery(p.session, { db: p.w.db, clock: p.w.clock, onError: p.ports.onError });
    const late = newDeviceKey(insecureSeededRng('one more of his')).pubkey; f.nextRecord(({ devices }) => ({ devices: { ...devices, [f.dad.pubkey]: [...devices[f.dad.pubkey]!, late] } }));
    for (let n = 0; n < 60 && !(await p.left()); n++) { await f.pass(1); await setTimeout(20); } expect(await p.left()).toBe(true);
    const again = await finish(p, answering([])); expect(about(again)).toContain(late); expect(again.filter((w) => w.kind === 'child' || w.kind === 'stay')).toEqual([]); off();
    await saveAs(sam, f.sam.pubkey, 2, 'own'); await saveAs(p, f.dad.pubkey, 3); await until(() => shows(mum, 2) && shows(p as never, 2) && shows(mum, 3), 60);
    expect([mum, p, sam].map((x) => takes(x as Phone, device('samPhone')))).toEqual(['live', 'live', 'live']); expect(read([mum, p], [1, 2, 3])).toEqual([[true, true, true], [true, true, true]]); expect(f.errors).toEqual([]);
  });

  it('is removed on the parent\'s word: nothing it writes afterwards counts, and the parent is told to say so', async () => {
    const { mum, dad, sam } = await family('removed'), file = await backupOf(mum); await mum.close();
    // Sam's phone has no connection meanwhile and goes on writing.
    const p = await restored('mum', file), all = [device('samPhone'), ...others()].sort(); sam.env.set({ online: false }); await finish(p, answering(all)); await until(() => takes(dad, device('samPhone')) === 'removed', 60);
    await saveAs(sam, f.sam.pubkey, 2, 'own'); sam.env.set({ online: true }); await until(() => takes(sam, device('samPhone')) === 'removed', 60); await f.pass(15);
    expect(read([dad, p], [1, 2])).toEqual([[true, false], [true, false]]); expect([dad, p].map(removed)).toEqual([all, all]);
    // Once it has heard of it, it keeps nothing more.
    await expect(saveAs(sam, f.sam.pubkey, 3, 'own')).rejects.toThrow('beyond-cut');
    expect(readTell(await p.w.db.setting(restoreTellKey(p.id))).sort()).toEqual(all); expect(f.errors).toEqual([]);
  });
  it('and once the restore has given the family new roots, neither that phone nor the lost one opens what is written afterwards', async () => {
    const { mum, dad, sam } = await family('new roots'), file = await backupOf(mum); await mum.close(); const was = [...sam.session.snapshot()!.model.items.values()].find((x) => shows(sam, 1) && x.item === (1).toString(16).padStart(32, '0'))!.result.state!.factIds[0]!;
    const p = await restored('mum', file), all = [device('samPhone'), ...others()].sort(), numbers = (x: Any): number[] => { const { vaults } = x.session.snapshot()!.records.at(-1)!; return (['mum', 'sam', 'ada'] as const).map((who) => vaults.find((v) => v.vaultId === f.sc.fx.vaults[who].vaultId)!.rootN); }, newer = (x: Any): boolean => numbers(x).every((n) => n === 2);
    await finish(p, answering(all)); await until(() => [p, dad].every((x) => newer(x) && rootsOwed(x.session.snapshot()!, f.mum.pubkey, p.key) === null), 90); await f.pass(10); expect([p, dad].map(numbers)).toEqual([[2, 2, 2], [2, 2, 2]]);
    const wrote = [await saveAs(p, f.mum.pubkey, 2), await saveAs(dad, f.dad.pubkey, 3), await todo(p as never, f.sam.pubkey, 4), await todo(dad, f.sam.pubkey, 5)]; await until(() => [p, dad].every((x) => [2, 3, 4, 5].every((n) => shows(x as Phone, n))), 60);
    expect(read([p, dad], [1, 2, 3, 4, 5])).toEqual([Array(5).fill(true), Array(5).fill(true)]);
    // What Sam wrote before opens on both, so what follows says something.
    for (const lost of [sam, mum]) { expect(await canOpen(f, lost, was)).toBe(true); expect(await Promise.all(wrote.map((id) => canOpen(f, lost, id)))).toEqual([false, false, false, false]); }
  });

  it('that the family never confirmed is named before anything is signed, and goes with the lost one', async () => {
    f = await familyOnRelay('unconfirmed', { unlisted: 'sam' }); oneOfDads(); const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(5); const file = await backupOf(mum); await mum.close();
    const p = await restored('mum', file), asked = await finish(p, answering([])), told = asked.filter((w) => w.kind === 'stay'); await until(() => takes(dad, device('samPhone')) === 'removed', 60);
    expect(about(asked)).not.toContain(`Sam: ${device('samPhone')}`); expect(told).toMatchObject([{ kids: { named: [{ device: device('samPhone'), child: 'Sam' }], more: [], lived: false } }]);
    expect([dad, p].map(removed)).toEqual([[device('samPhone')], [device('samPhone')]]); expect(await p.w.db.setting(restoreTellKey(p.id))).toBeNull();
  });

  it('is asked about again after the app was closed on the question, and an answer given before that stands', async () => {
    const { mum, dad, sam } = await family('closed'), file = await backupOf(mum); await mum.close(); const p = await restored('mum', file), kids: string[] = [];
    const first = await finish(p, (w) => { if (w.kind !== 'child') return w; kids.push(w.device); return kids.length > 1 ? null : { ...w, ...(w.device === device('samPhone') ? {} : { remove: true as const }) }; });
    const open = p.wait(); expect(open).toEqual(first.at(-1)); expect(p.session.state().finishingRestore).toBe(true); expect(p.session.snapshot()!.ledger.devices.has(p.key)).toBe(false); expect(removed(p)).toEqual([]);
    await p.close(); await p.start(); await until(() => p.wait() !== null, 30); expect(p.wait()).toEqual(open);
    const later = await finish(p, answering(others())); expect(about(later).filter((x) => x.endsWith(kids[0]!))).toEqual([]); expect(later).toHaveLength(3);
    await saveAs(sam, f.sam.pubkey, 2, 'own'); await until(() => shows(dad, 2) && shows(p as never, 2), 60); await until(() => removed(dad).length === 3, 60);
    expect(read([dad, p], [1, 2])).toEqual([[true, true], [true, true]]); expect(removed(dad)).toEqual(others());
  });

  it('isn\'t asked about where the child has no link to that parent: it stays in use, nothing of it counts as missing, and Settings asks afterwards', async () => {
    f = await familyOnRelay('unlinked'); oneOfDads(); type Last = { children: { pubkey: string; links: { tags: string[][] }[] }[] };
    f.nextRecord(((last: Last) => ({ children: last.children.map((c) => (c.pubkey !== f.sam.pubkey ? c : { ...c, links: c.links.filter((l) => !l.tags.some((x) => x[1] === f.mum.pubkey)) })) })) as never);
    // Of what Sam wrote on the tablet, the first never arrived anywhere.
    const wrote = [21, 22].map((n) => f.sc.fact('tabletSam', 'sam', 'own', { type: 'entry', item: n.toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `entry ${n}` } })); f.sc.events.splice(f.sc.events.indexOf(wrote[0]!), 1); f.relay.publish(wrote[1]!);
    const mum = await f.phone('mum'), dad = await f.phone('dad'), sam = await f.phone('sam'); await f.pass(5); expect(mum.session.snapshot()!.records.at(-1)!.children.map((c) => c.links.length).sort()).toEqual([1, 2]);
    const file = await backupOf(mum); await mum.close(); const p = await restored('mum', file), asked = await finish(p, answering([device('tabletAda')]));
    expect(about(asked).slice(0, 2).sort()).toEqual([f.laptop.pubkey, f.tablet.pubkey].sort()); expect(about(asked).slice(2)).toEqual([`Ada: ${device('tabletAda')}`]);
    // What Settings, Devices goes by (family-host.svelte.ts).
    const asks = async (): Promise<string[]> => pendingCuts(p.session.snapshot(), f.mum.pubkey, await heldDevices(p.w.db, p.id)).map((c) => `${c.name}: ${c.device}`).sort(), sams = [device('samPhone'), device('tabletSam'), f.kid.pubkey].map((d) => `Sam: ${d}`).sort();
    expect(await asks()).toEqual(sams); await saveAs(sam, f.sam.pubkey, 2, 'own'); await until(() => shows(dad, 2) && shows(p as never, 2), 60); expect(read([dad, p], [2])).toEqual([[true], [true]]);
    await removeKidDevice(f, { session: p.session, db: p.w.db } as never, device('samPhone')); await until(() => takes(dad, device('samPhone')) === 'removed', 60);
    expect([dad, p].map((x) => takes(x as Phone, device('samPhone')))).toEqual(['removed', 'removed']); expect(await asks()).toEqual(sams.filter((x) => !x.endsWith(device('samPhone'))));
  });

  // The managing parent's new phone can make two versions of the record, one listing itself and one listing the other parent's new phone, before it has made a copy of the first: both are owed (05 §5 "No version goes missing").
  it('learns of both when both parents restore on new phones the same day, and reads and is read by both', async () => {
    const { mum, dad, sam } = await family('both'), files = { mum: await backupOf(mum), dad: await backupOf(dad) }; await mum.close(); await dad.close();
    const dad2 = await restored('dad', files.dad), mum2 = await restored('mum', files.mum); await finish(dad2, answering([])); await finish(mum2, answering(others()));
    const version = (p: Any): number => p.session.snapshot()!.records.at(-1)!.version, lists = (p: Any): boolean => [mum2.key, dad2.key].every((d) => Object.values(p.session.snapshot()!.records.at(-1)!.devices).flat().includes(d));
    await until(() => [mum2, dad2, sam].every(lists), 120); await saveAs(sam, f.sam.pubkey, 2, 'own'); await saveAs(mum2, f.mum.pubkey, 3); await saveAs(dad2, f.dad.pubkey, 4); await until(() => read([mum2, dad2, sam], [2, 3, 4]).flat().every(Boolean), 120);
    expect([mum2, dad2, sam].map(lists)).toEqual([true, true, true]); expect(version(sam)).toBe(Math.max(version(mum2), version(dad2)));
    expect([mum.key.pubkey, dad.key.pubkey, device('samPhone')].map((d) => takes(sam, d))).toEqual(['removed', 'removed', 'live']);
    expect(read([mum2, dad2, sam], [1, 2, 3, 4])).toEqual([Array(4).fill(true), Array(4).fill(true), Array(4).fill(true)]);
  });
});

describe('the same when that parent signs in anew on the phone, having forgotten the PIN', { timeout: 900_000 }, () => {
  /** Mum's laptop and her tablet aren't listed any more: a listed one would be asked about first. */
  const onlyHerPhone = async (mum: Phone): Promise<void> => {
    const made = await signRecord(fakeSigner({ key: f.mum.key, clock: f.w.clock }), nextRecord(latestRecordEvent(mum.session.snapshot()!)!, { devices: { ...mum.session.snapshot()!.records.at(-1)!.devices, [f.mum.pubkey]: [mum.key.pubkey] } } as never), f.w.clock.nowSeconds());
    expect(await mum.session.fathom().saveMany([familyFact(made)])).toMatchObject({ ok: true }); await f.pass(3);
  };
  /** One run of the new sign-in of `old`, whose PIN is forgotten. */
  const signingInAnew = (d: Pick<ReturnType<typeof newDevice>, 'w' | 'ports'>, old: ProfileRow) => {
    const { w } = d, ports = { ...d.ports, timers: w.clock, env: w.main.env, outboxEndpoints: browserEndpointCodec, loadOutboxTransport: async () => f.relay.transport() as never, pairSigner: w.signInPorts.pairSigner, checkAllowAlways: async () => undefined, keyStoreFor: (id: string) => { const ks = w.keyStoreFor(id); return id !== old.id ? ks : Object.assign(ks, { keyState: async () => 'lost' as const }); }, chooseLock: async () => ({ secret: '123456', kind: 'pin' as const }) } as RekeyPorts;
    return { ports, run: (o: Partial<RekeyOptions>): Promise<RekeyResult> => whileTimePasses(f, rekeyProfile(old, ports, { onUri: () => undefined, deviceLabel: 'Phone', platform: 'web', ...o })) };
  };
  type Stop = Extract<RekeyResult, { reason: 'stay-removed' }>;
  const yesTo = (r: Stop, more = true): Partial<RekeyOptions> => ({ acceptStay: { devices: [...[...r.stay, ...(r.added ?? []), ...(r.kids?.named ?? [])].map((x) => x.device), ...(more ? [...(r.more ?? []), ...(r.kids?.more ?? [])] : [])], hidden: r.hidden } });

  it('asks about each before the first signature, keeps the answers over a stop there, tells how many the family never confirmed, and the phone goes on counting', async () => {
    // Ten more that Mum's phone set up for Sam, and that nobody has listed.
    const spare = Array.from({ length: 10 }, (_, n) => newDeviceKey(insecureSeededRng(`spare ${n}`)).pubkey);
    const { mum, dad, sam } = await family('anew', () => { oneOfDads(); for (const d of spare) f.relay.publish(f.sc.fact('mumPhone', 'sam', 'own', { type: 'device', item: deviceItemId(d), op: 'create', set: { device: d, label: 'Spare', platform: 'web' } })); });
    const d = newDevice('mum'); opened.push(d); const { w } = d, old = (await mum.db.profiles())[0]!; await onlyHerPhone(mum);
    await mum.session.settled(); await mum.close(); await w.db.addProfile({ ...old, lock: 'pin' }); w.stores.set(old.device, mum.store);
    const { ports, run } = signingInAnew(d, old), asked: string[] = [], sign = (): number => w.count(w.guardianSigner, 'sign_event', 4461) + w.count(w.guardianSigner, 'sign_event', 4469), signedAt: number[] = [];
    let r = await run({});
    for (let n = 0; n < 8 && !r.ok && r.reason === 'child-device'; n++) {
      asked.push(`${r.name}: ${r.device} ${r.here}`); signedAt.push(sign()); expect(await canCancelRekey(ports, (await findRekey(w.db, old.id))!.id)).toBe(true);
      expect(await run({})).toEqual(r); r = await run({ childAnswer: { device: r.device, remove: r.device !== device('samPhone') } });
    }
    expect(asked.map((x) => x.split(' ')[1]).sort()).toEqual([device('samPhone'), ...others()].sort()); expect(new Set(signedAt)).toEqual(new Set([0]));
    if (r.ok || r.reason !== 'stay-removed') throw new Error(JSON.stringify(r)); expect(r.kids).toMatchObject({ lived: false }); expect(r.kids!.named.map((x) => x.device)).toEqual(spare.slice(2).reverse()); expect(r.kids!.more).toEqual([spare[1], spare[0]]);
    expect(await run(yesTo(r, false))).toEqual(r); expect(sign()).toBe(0); r = await run(yesTo(r)); if (!r.ok) throw new Error(JSON.stringify(r)); expect(r.tell.map((x) => x.device).sort()).toEqual(others());
    const p = await d.at(r.profile.id); await f.pass(5); await saveAs(sam, f.sam.pubkey, 2, 'own'); await until(() => shows(dad, 2) && shows(p as never, 2) && removed(dad).length === 3, 60);
    expect(read([dad, p], [1, 2])).toEqual([[true, true], [true, true]]); expect(removed(dad)).toEqual(others()); expect(new Set(spare.map((x) => takes(p as never, x)))).toEqual(new Set(['removed']));
  });

  it('asks nothing again that was answered in a restore which it takes over', async () => {
    const { mum, dad, sam } = await family('taken over'); await onlyHerPhone(mum); const file = await backupOf(mum); await mum.close(); const p = await restored('mum', file), answered: string[] = [];
    // Sam's phone comes last. My Signet doesn't answer from then on, so the restore stops there with every answer given.
    await finish(p, (w) => { if (w.kind !== 'child') return w; if (w.device === device('samPhone')) return null; answered.push(w.device); return { ...w, remove: true }; });
    expect(answered.sort()).toEqual(others()); p.w.guardianSigner.asleep(); expect(await goOnWithRestore(p.session, { db: p.w.db }, p.wait()!)).toBe(true); await f.pass(2); expect([await p.left(), p.wait()]).toEqual([true, null]); await p.close(); p.w.guardianSigner.wake();
    const { run } = signingInAnew(p, (await p.w.db.profile(p.id))!); let r = await run({}); expect(r).not.toMatchObject({ reason: 'child-device' });
    if (!r.ok && r.reason === 'stay-removed') r = await run(yesTo(r)); if (!r.ok) throw new Error(JSON.stringify(r)); expect(r.tell.map((x) => x.device).sort()).toEqual(others());
    const q = await opened.at(-1)!.at(r.profile.id); await f.pass(5); await saveAs(sam, f.sam.pubkey, 2, 'own'); await until(() => shows(dad, 2) && shows(q as never, 2) && removed(dad).length === 3, 60);
    expect(read([dad, q], [1, 2])).toEqual([[true, true], [true, true]]); expect([dad, q].map(removed)).toEqual([others(), others()]);
  });
});
