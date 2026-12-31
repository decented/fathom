import { describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import type { PersonName } from '../../../../test/fixtures/family';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import type { VerifiedEvent } from '../events/event';
import { type DeviceKey, newDeviceKey, readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { writeExport } from '../export/export';
import { restore } from '../export/restore';
import { buildRootLock } from '../keys/root-lock';
import { type IdentitySigner, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import type { EventRow } from '../store/store';
import type { RecoverOptions } from './recover';
import { standingCut, wouldReturn } from './standing-cut';

// A recovery and the person's other devices (spec 02 §2, §4): one that is removed already stays removed where it was cut, whatever it wrote since, and any other is removed with the replaced one.

vi.setConfig({ testTimeout: 60_000 });

const key = (seed: string): DeviceKey => newDeviceKey(insecureSeededRng(`recover-removed ${seed}`));
const row = (ev: VerifiedEvent): EventRow => ({ id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: readFactTags(ev)?.tierId ?? null, c: readFactTags(ev)?.counter ?? null, authored: false, storedAt: 0 });
let entries = 0;

/** The family with more devices of Mum's, `laptop` and `tablet` set up by her phone; `lost` belongs to whoever has the laptop, and only the laptop vouches for it. */
function family() {
  const laptop = key('laptop'), tablet = key('tablet'), lost = key('lost'), kid = key('kid'), s = scenario({ laptop: { key: laptop, owner: 'mum' }, tablet: { key: tablet, owner: 'mum' }, lost: { key: lost, owner: 'mum' }, kid: { key: kid, owner: 'sam' } });
  s.standardFamily(); s.bindChild('mumPhone', laptop); s.bindChild('mumPhone', tablet); s.batch('mumPhone');
  const entry = (by: Parameters<typeof s.fact>[0], owner: PersonName = 'mum'): string => s.fact(by, owner, owner === 'sam' ? 'own' : 'family', { type: 'entry', item: (++entries).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'text' } }).id;
  /** The device's next batch; the cut that names it. */
  const batched = (by: DeviceKey | 'mumPhone'): string => { const { cut } = s.closeBy(by, by); return cut; };
  /** Mum's phone was all that is left: its records and what it holds, restored to a new device of hers. */
  const restored = async () => {
    for (const [i, record] of s.fx.recordEvents.entries()) s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: i === 0 ? 'create' : 'edit', set: { record } });
    let time = 1_800_000_000; const clock = { nowSeconds: () => time++ }, rng = insecureSeededRng('recover-removed'), { mum } = s.fx.people, my = { answers: Infinity }, signer = fakeSigner({ key: mum.key, available: () => my.answers-- > 0 });
    const locks = Object.values(s.fx.vaults).map((v) => buildRootLock({ device: s.fx.devices.mumPhone, recipient: mum.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
    const from = memoryStore(); await from.commit({ events: { put: [...s.events, ...locks].map(row) } });
    const file = await writeExport({ keyStore: memoryKeyStore(), store: from, device: s.fx.devices.mumPhone, person: mum.pubkey, record: s.fx.records.at(-1)!, app: 'fathom-test', rng, clock });
    const store = memoryStore(), keyStore = memoryKeyStore(), fresh = key('fresh');
    const f = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng, device: fresh, person: mum.pubkey, signer });
    expect((await restore({ file, signer, fathom: f, store, anchor: mum.pubkey, familyId: s.fx.familyId, keyStore })).ok).toBe(true);
    const of = (device: DeviceKey) => f.snapshot()!.ledger.devices.get(device.pubkey), status = (id: string) => f.snapshot()!.ledger.status.get(id)?.kind;
    return { f, my, later: () => void (time += 400), fresh, of, status, recover: (o: RecoverOptions = {}, by: IdentitySigner = signer) => f.recover(by, { replaces: [s.fx.devices.mumPhone.pubkey], ...o }) };
  };
  return { s, laptop, tablet, lost, kid, entry, batched, restored, phone: s.fx.devices.mumPhone };
}

describe('a recovery leaves a removed device removed, where it was cut (spec 02 §2, §4)', () => {
  it.each([['no batch covers', false], ['its own later batch covers', true]] as const)('one the record lists, removed only by the replaced device: what it wrote since, which %s, never counts, nor does a device it vouched for', async (_name, later) => {
    const h = family(), { s, laptop, lost } = h; listDevices(s, 'mum', laptop);
    const kept = h.entry(laptop), cut = h.batched(laptop); s.batch('mumPhone'); s.removeByDevice('mumPhone', laptop, cut); s.batch('mumPhone');
    const since = h.entry(laptop); s.bindChild(laptop, lost); if (later) h.batched(laptop); h.entry(laptop);
    const r = await h.restored(); expect(r.of(laptop)).toMatchObject({ by: 'device', cut }); expect([r.status(kept), r.status(since)]).toEqual(['accepted', 'beyond-cut']); expect(r.of(lost)).toBeUndefined();
    expect(await r.recover()).toEqual({ ok: true, removed: [laptop.pubkey, h.tablet.pubkey, h.phone.pubkey].sort() });
    expect(r.of(r.fresh)).toMatchObject({ cut: null }); expect(r.of(laptop)).toMatchObject({ by: 'identity', cut });
    expect([r.status(kept), r.status(since)]).toEqual(['accepted', 'beyond-cut']); expect(r.of(lost)).toBeUndefined();
  });

  it('one the record lists that another device which counts had removed: the recovery goes through, at the cut it has', async () => {
    const h = family(), { s, laptop, tablet } = h; listDevices(s, 'mum', laptop);
    const kept = h.entry(laptop), cut = h.batched(laptop); s.removeByDevice(tablet, laptop, cut); s.batch(tablet); const since = h.entry(laptop);
    const r = await h.restored(); expect(r.of(laptop)).toMatchObject({ by: 'device', cut });
    expect(await r.recover()).toEqual({ ok: true, removed: [laptop.pubkey, h.tablet.pubkey, h.phone.pubkey].sort() });
    expect(r.of(laptop)).toMatchObject({ by: 'identity', cut }); expect([r.status(kept), r.status(since)]).toEqual(['accepted', 'beyond-cut']);
  });

  it('the replaced device itself, removed by another device before, whether that one is named as replaced or not', async () => {
    for (const both of [false, true]) {
      const h = family(), { s, tablet } = h, kept = h.entry('mumPhone'), cut = h.batched('mumPhone'); s.removeByDevice(tablet, 'mumPhone', cut); s.batch(tablet); const since = h.entry('mumPhone');
      const r = await h.restored(); expect(r.of(h.phone)).toMatchObject({ by: 'device', cut });
      expect(await r.recover({ replaces: [h.phone.pubkey, ...(both ? [tablet.pubkey] : [])] }), String(both)).toEqual({ ok: true, removed: [h.phone.pubkey, tablet.pubkey, h.laptop.pubkey].sort(), willCut: [{ device: h.phone.pubkey, count: 1 + s.fx.recordEvents.length, why: 'removed-before' }] });
      expect(r.of(h.phone), String(both)).toMatchObject({ by: 'identity', cut }); expect([r.status(kept), r.status(since)], String(both)).toEqual(['accepted', 'beyond-cut']);
    }
  });

  it('a device that only removed itself counts as an old one like any other: all it saved is kept', async () => {
    const h = family(), { s, laptop } = h; listDevices(s, 'mum', laptop); const saved = [h.entry(laptop), h.entry(laptop)]; h.batched(laptop); s.removeByDevice(laptop, laptop, '0'); h.batched(laptop); saved.push(h.entry(laptop));
    const r = await h.restored(); expect(r.of(laptop)).toMatchObject({ by: 'device', cut: '0' }); expect(await r.recover()).toMatchObject({ ok: true });
    expect(r.of(laptop)).toMatchObject({ by: 'identity' }); expect(saved.map(r.status)).toEqual(['accepted', 'accepted', 'accepted']);
  });

  it.each([['before it has answered', 0], ['after it has signed the closing batches and the removals', 4]] as const)('a removal that arrives while My Signet is asked, %s, moves the cut back: nothing signed for a later one is used', async (_name, answers) => {
    const h = family(), { s, laptop, tablet } = h; listDevices(s, 'mum', laptop); h.entry(laptop); const cut = h.batched(laptop), since = h.entry(laptop);
    s.removeByDevice(tablet, laptop, cut); s.batch(tablet); const late = s.events.splice(-2);
    const r = await h.restored(); expect(r.of(laptop)).toMatchObject({ by: null });
    r.my.answers = answers; expect(await r.recover()).toMatchObject({ ok: false, reason: 'waiting-for-signer' });
    await r.f.receive(late.map((e) => JSON.parse(wireJson(e)) as unknown)); expect(r.of(laptop)).toMatchObject({ by: 'device', cut }); r.my.answers = Infinity;
    let last = await r.recover(); for (let n = 0; n < 4 && !last.ok; n++) { r.later(); last = await r.recover(); }
    expect(last).toMatchObject({ ok: true }); expect(r.of(laptop)).toMatchObject({ by: 'identity', cut }); expect(r.status(since)).toBe('beyond-cut');
  });

  /** What `late` holds back until My Signet is first asked, and what the recovery answers then. */
  const inBetween = async (h: ReturnType<typeof family>, late: readonly VerifiedEvent[]) => {
    const r = await h.restored(), my = fakeSigner({ key: h.s.fx.people.mum.key }); let told = false;
    const signer = { ...my, signEvent: async (t: Parameters<typeof my.signEvent>[0]) => { if (!told) { told = true; await r.f.receive(late.map((e) => JSON.parse(wireJson(e)) as unknown)); } return my.signEvent(t); } };
    expect(await r.recover({}, signer)).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true }); expect(told).toBe(true); expect(r.of(r.fresh)).toBeUndefined(); return r;
  };
  it('where a removal of the replaced device\'s arrives just before the save, the recovery stops to have it signed first', async () => {
    const h = family(), { s, tablet } = h; h.entry(tablet); const cut = h.batched(tablet); s.removeByDevice('mumPhone', tablet, cut); s.batch('mumPhone');
    const r = await inBetween(h, s.events.splice(-2)); expect(r.of(tablet)).toMatchObject({ by: 'device', cut });
  });
  it('so it does where that is a removal by a device that the replaced one had removed', async () => {
    // Of `lost` nothing is known here before: a device that counts goes with the recovery anyway.
    const h = family(), { s, tablet, lost } = h; s.bindChild(tablet, lost); s.removeByDevice(tablet, lost, '0'); const late = s.events.splice(-2); s.removeByDevice('mumPhone', tablet, h.batched(tablet)); s.batch('mumPhone');
    const r = await inBetween(h, late); expect(r.of(lost)).toMatchObject({ by: 'device', cut: '0' });
  });
  it('and where another device\'s removal of a listed one arrives then, nothing signed for a later cut is saved', async () => {
    const h = family(), { s, tablet, laptop } = h; listDevices(s, 'mum', laptop); h.entry(laptop); const cut = h.batched(laptop), since = h.entry(laptop); s.removeByDevice(tablet, laptop, cut); s.batch(tablet);
    const r = await inBetween(h, s.events.splice(-2)); expect(r.of(laptop)).toMatchObject({ by: 'device', cut });
    let last = await r.recover(); for (let n = 0; n < 4 && !last.ok; n++) { r.later(); last = await r.recover(); }
    expect(last).toMatchObject({ ok: true }); expect(r.of(laptop)).toMatchObject({ by: 'identity', cut }); expect(r.status(since)).toBe('beyond-cut');
  });

  it('a child\'s device without a guardian link is removed by the new device as it is bound, at the cut it has', async () => {
    const h = family(), { s } = h, sams = s.fx.devices.tabletSam; h.entry('tabletSam', 'sam'); const { cut } = s.closeBy('tabletSam', 'tabletSam', { signer: 'mum' }); s.removeByDevice('mumPhone', 'tabletSam', cut); s.batch('mumPhone'); const since = h.entry('tabletSam', 'sam');
    const r = await h.restored(), live: unknown[] = []; expect(r.of(sams)).toMatchObject({ by: 'device', cut }); r.f.subscribe(() => { if (r.of(sams)?.cut !== cut) live.push(r.of(sams)); });
    expect(await r.recover({ stay: [sams.pubkey] })).toMatchObject({ ok: true }); expect(r.of(sams)).toMatchObject({ by: 'device', cut }); expect(r.status(since)).toBe('beyond-cut'); expect(live).toEqual([]);
  });
});

describe('a recovery removes every other device of the person, listed or not (spec 02 §2)', () => {
  const settled = async (r: Awaited<ReturnType<ReturnType<typeof family>['restored']>>, o: RecoverOptions = {}) => {
    let last = await r.recover(o); for (let n = 0; n < 4 && !last.ok && !last.unasked; n++) { r.later(); last = await r.recover(o); }
    return last;
  };
  const wires = (events: readonly VerifiedEvent[]): unknown[] => events.map((e) => JSON.parse(wireJson(e)) as unknown);

  it('one the record doesn\'t list goes in the same save, one it had added included, and what they saved is kept', async () => {
    const h = family(), { s, laptop, tablet, lost } = h; s.bindChild(tablet, lost); const saved = [h.entry(tablet), h.entry(lost)];
    const r = await h.restored(), live: boolean[] = []; expect(r.of(lost)).toMatchObject({ by: null }); r.f.subscribe(() => { if (r.of(r.fresh)) live.push([laptop, tablet, lost].some((d) => r.of(d)?.by === null)); });
    expect(await r.recover()).toEqual({ ok: true, removed: [h.phone, laptop, tablet, lost].map((d) => d.pubkey).sort() });
    for (const d of [laptop, tablet, lost]) expect(r.of(d)).toMatchObject({ by: 'identity' });
    expect(saved.map(r.status)).toEqual(['accepted', 'accepted']); expect(live.length).toBeGreaterThan(0); expect(live).not.toContain(true);
  });

  it('one the caller hasn\'t asked about ends the call before My Signet is asked for anything', async () => {
    const h = family(), { laptop, tablet } = h, r = await h.restored(), signer = fakeSigner({ key: h.s.fx.people.mum.key });
    expect(await r.recover({ asked: [h.phone.pubkey] }, signer)).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true, unasked: expect.arrayContaining([laptop.pubkey, tablet.pubkey]) as unknown });
    expect(await r.recover({ asked: [laptop.pubkey] }, signer)).toMatchObject({ unasked: [tablet.pubkey] });
    expect(signer.count('sign_event')).toBe(0); expect(r.of(h.phone)).toMatchObject({ by: null });
    expect(await r.recover({ asked: [laptop.pubkey, tablet.pubkey] }, signer)).toMatchObject({ ok: true });
  });

  it('one that turns up while My Signet is asked stops the save, and the next call asks about it', async () => {
    const h = family(), { s, laptop, tablet, lost } = h; s.bindChild(tablet, lost); const late = s.events.splice(-1), r = await h.restored(), my = fakeSigner({ key: s.fx.people.mum.key });
    const asked = [laptop.pubkey, tablet.pubkey]; let told = false;
    const signer = { ...my, signEvent: async (t: Parameters<typeof my.signEvent>[0]) => { if (!told) { told = true; await r.f.receive(wires(late)); } return my.signEvent(t); } };
    expect(await r.recover({ asked }, signer)).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true }); expect(r.of(r.fresh)).toBeUndefined(); r.later();
    expect(await r.recover({ asked })).toMatchObject({ ok: false, unasked: [lost.pubkey] }); expect(r.of(r.fresh)).toBeUndefined();
    expect(await settled(r, { asked: [...asked, lost.pubkey] })).toMatchObject({ ok: true }); expect(r.of(lost)).toMatchObject({ by: 'identity' });
  });

  it('a child\'s device the replaced one set up is left alone where the caller says so, and what it writes goes on counting; one it says nothing of ends the call first', async () => {
    const h = family(), { s, laptop, tablet } = h, { samPhone, tabletSam, tabletAda } = s.fx.devices, wrote = h.entry('samPhone', 'sam'), r = await h.restored(), signer = fakeSigner({ key: s.fx.people.mum.key }), asked = [laptop.pubkey, tablet.pubkey];
    expect(await r.recover({ asked, leaves: [] }, signer)).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true, unasked: expect.arrayContaining([samPhone.pubkey, tabletSam.pubkey, tabletAda.pubkey]) as unknown }); expect(signer.count('sign_event')).toBe(0);
    const o = { asked, leaves: [samPhone.pubkey], replaces: [h.phone.pubkey, tabletSam.pubkey] }; expect(await r.recover(o, signer)).toMatchObject({ unasked: [tabletAda.pubkey] });
    expect(await settled(r, { ...o, replaces: [...o.replaces, tabletAda.pubkey] })).toMatchObject({ ok: true });
    expect(r.of(samPhone)).toMatchObject({ by: null, cut: null }); expect([tabletSam, tabletAda].map((d) => r.of(d)?.by)).toEqual(['identity', 'identity']);
    const since = h.entry('samPhone', 'sam'); await r.f.receive(wires(s.events.slice(-1))); expect([wrote, since].map(r.status)).toEqual(['accepted', 'accepted']);
  });

  it('and one of a child\'s that turns up while My Signet is asked stops the save too', async () => {
    const h = family(), { s, laptop, tablet, kid } = h; s.bindChild('mumPhone', kid); const late = s.events.splice(-1), r = await h.restored(), my = fakeSigner({ key: s.fx.people.mum.key }), { samPhone, tabletSam, tabletAda } = s.fx.devices;
    const o = { asked: [laptop.pubkey, tablet.pubkey], leaves: [samPhone, tabletSam, tabletAda].map((d) => d.pubkey) }; let told = false;
    const signer = { ...my, signEvent: async (t: Parameters<typeof my.signEvent>[0]) => { if (!told) { told = true; await r.f.receive(wires(late)); } return my.signEvent(t); } };
    expect(await r.recover(o, signer)).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true }); expect(r.of(r.fresh)).toBeUndefined(); r.later();
    expect(await r.recover(o)).toMatchObject({ ok: false, unasked: [kid.pubkey] }); expect(r.of(r.fresh)).toBeUndefined();
    expect(await settled(r, { ...o, leaves: [...o.leaves, kid.pubkey] })).toMatchObject({ ok: true }); expect(r.of(kid)).toMatchObject({ by: null });
  });

  it('so does one that a device removed before had set up, though nothing of what is being signed changes by it', async () => {
    const h = family(), { s, laptop, tablet, lost } = h; s.bindChild(tablet, lost); const cut = h.batched(tablet), late = s.events.splice(-2, 1); s.removeByDevice(laptop, tablet, cut); s.batch(laptop);
    const r = await h.restored(), my = fakeSigner({ key: s.fx.people.mum.key }), asked = [laptop.pubkey, tablet.pubkey]; let told = false; expect(r.of(lost)).toBeUndefined();
    const signer = { ...my, signEvent: async (t: Parameters<typeof my.signEvent>[0]) => { if (!told) { told = true; await r.f.receive(wires(late)); } return my.signEvent(t); } };
    expect(await r.recover({ asked }, signer)).toEqual({ ok: false, reason: 'waiting-for-signer', moved: true }); expect(r.of(lost)).toMatchObject({ by: null }); expect(r.of(r.fresh)).toBeUndefined(); r.later();
    expect(await r.recover({ asked })).toMatchObject({ ok: false, unasked: [lost.pubkey] });
  });

  it('once the person agreed that what still arrives may be cut, one that only the replaced device\'s later work adds is cut with it and holds nothing up', async () => {
    const h = family(), { s, laptop, tablet, lost } = h, asked = [laptop.pubkey, tablet.pubkey]; s.bindChild('mumPhone', lost); const late = [...s.events.splice(-1), (h.entry(lost), s.events.pop()!)];
    const r = await h.restored(); r.my.answers = 0; expect(await r.recover({ asked, dropLater: true })).toMatchObject({ ok: false, reason: 'waiting-for-signer' });
    await r.f.receive(wires(late)); expect(r.of(lost)).toMatchObject({ by: null }); r.my.answers = Infinity; r.later();
    expect(await r.recover({ asked, dropLater: true })).toMatchObject({ ok: true, removed: [h.phone, laptop, tablet].map((d) => d.pubkey).sort() });
    expect(r.of(lost)).toBeUndefined(); expect(r.status(late[1]!.id)).not.toBe('accepted'); expect(r.of(r.fresh)).toMatchObject({ cut: null });
  });

  it('but not one that what is signed already would let count', async () => {
    const h = family(), { s, laptop, tablet, lost } = h, asked = [laptop.pubkey, tablet.pubkey]; s.bindChild('mumPhone', lost); s.batch('mumPhone');
    const r = await h.restored(); expect(await r.recover({ asked, dropLater: true })).toMatchObject({ ok: false, unasked: [lost.pubkey] });
  });

  /** After a recovery, the family's record comes to list `lost`, which the replaced phone had added, and which this device had not seen then. */
  const listedSince = async (known: boolean) => {
    const h = family(), { s, lost } = h; s.bindChild('mumPhone', lost); h.entry(lost); const late = s.events.splice(-2), r = await h.restored(); expect(await r.recover()).toMatchObject({ ok: true }); expect(r.of(r.fresh)).toMatchObject({ cut: null });
    if (known) await r.f.receive(wires(late)); expect(r.of(lost)).toBeUndefined(); listDevices(s, 'mum', lost);
    await r.f.setFamily({ anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, records: s.fx.recordEvents }); expect(r.of(r.fresh)).toBeUndefined();
    return { ...h, r, late };
  };
  it.each([['of which nothing is held here', false], ['whose adding is past the cut', true]] as const)('one that the record lists afterwards, %s, is removed by the identity, and this device counts again with the `device` fact it had', async (_, known) => {
    const { r, s, lost } = await listedSince(known), mum = s.fx.people.mum.pubkey;
    expect(await r.recover({ asked: [] })).toMatchObject({ ok: false, unasked: [lost.pubkey] });
    expect(await settled(r, { asked: [lost.pubkey] })).toEqual({ ok: true, removed: [lost.pubkey] });
    expect(r.of(r.fresh)).toMatchObject({ person: mum, cut: null }); expect(r.f.snapshot()!.ledger.identityCuts(lost.pubkey, mum)).toEqual(['0']); expect(r.of(lost)?.by ?? 'identity').toBe('identity');
    expect(r.f.snapshot()!.ledger.heldFacts(r.fresh.pubkey).filter((x) => x.content?.type === 'device' && x.content.op === 'create')).toHaveLength(1);
  });
  it('the identity can remove a listed device that is bound to nobody: the removal alone lets this device count again', async () => {
    const { r, s, lost } = await listedSince(true), mum = s.fx.people.mum.pubkey;
    await r.f.confirmRemovals([{ device: lost.pubkey, person: mum, cut: '0' }], false, { together: true });
    expect(r.f.snapshot()!.ledger.identityCuts(lost.pubkey, mum)).toEqual(['0']); expect(r.of(r.fresh)).toMatchObject({ person: mum, cut: null });
  });
});

describe('what a device\'s removal rests on (spec 02 §4)', () => {
  it('what would count again without some devices: what only those had removed, and what those had; not what another one removed too, nor what a device did to itself alone', async () => {
    const h = family(), { s, laptop, tablet, lost } = h, extra = (s.bindChild('mumPhone', lost), s.batch('mumPhone'), h.entry(lost), h.batched(lost)); s.removeByDevice(tablet, lost, extra); const cut = h.batched(tablet); s.removeByDevice('mumPhone', tablet, cut); s.batch('mumPhone');
    const r = await h.restored(), snap = r.f.snapshot()!, mum = s.fx.people.mum.pubkey, all = (by: DeviceKey[]) => wouldReturn(snap, by.map((d) => d.pubkey), mum, r.fresh.pubkey).map((d) => d.device);
    expect(all([h.phone])).toEqual([tablet.pubkey, lost.pubkey].sort()); expect(all([laptop])).toEqual([]); expect(all([tablet])).toEqual([lost.pubkey]); expect(standingCut(snap, tablet.pubkey)).toBe(cut); expect(standingCut(snap, laptop.pubkey)).toBeNull();
  });
  it('one that a device still in use had removed too, but at a later cut, keeps the earlier one: nothing it wrote in between counts again', async () => {
    const h = family(), { s, laptop, tablet } = h, mum = s.fx.people.mum.pubkey; h.entry(laptop); const cut = h.batched(laptop), between = h.entry(laptop), later = h.batched(laptop);
    s.removeByDevice(tablet, laptop, later); s.batch(tablet); s.removeByDevice('mumPhone', laptop, cut); s.batch('mumPhone');
    const r = await h.restored(), stay = wouldReturn(r.f.snapshot()!, [h.phone.pubkey], mum, r.fresh.pubkey); expect(r.of(laptop)).toMatchObject({ by: 'device', cut }); expect(r.status(between)).toBe('beyond-cut');
    expect(wouldReturn(r.f.snapshot()!, [tablet.pubkey], mum, r.fresh.pubkey)).toEqual([]); expect(stay).toEqual([{ device: laptop.pubkey, person: mum, cut }]);
    await r.f.confirmRemovals(stay, false, { together: true }); expect(await r.recover()).toMatchObject({ ok: true }); expect(r.of(laptop)).toMatchObject({ by: 'identity', cut }); expect(r.status(between)).toBe('beyond-cut');
  });
  it('two devices that removed each other are both removed: replacing one, the other would count again', async () => {
    const h = family(), { s, tablet } = h; h.entry(tablet); h.entry('mumPhone'); const theirs = h.batched(tablet), ours = h.batched('mumPhone');
    s.removeByDevice('mumPhone', tablet, theirs); s.batch('mumPhone'); s.removeByDevice(tablet, 'mumPhone', ours); s.batch(tablet);
    const r = await h.restored(), snap = r.f.snapshot()!, mum = s.fx.people.mum.pubkey; expect(r.of(tablet)).toMatchObject({ by: 'device', cut: theirs }); expect(r.of(h.phone)).toMatchObject({ by: 'device', cut: ours });
    expect(wouldReturn(snap, [h.phone.pubkey], mum, r.fresh.pubkey)).toEqual([{ device: tablet.pubkey, person: mum, cut: theirs }]); expect(wouldReturn(snap, [tablet.pubkey], mum, r.fresh.pubkey)).toEqual([{ device: h.phone.pubkey, person: mum, cut: ours }]);
    expect(wouldReturn(snap, [h.laptop.pubkey], mum, r.fresh.pubkey)).toEqual([]);
  });
  it('and a third one\'s removal of it that no batch covers yet holds nothing', async () => {
    const h = family(), { s, tablet, laptop } = h; h.entry(tablet); h.entry('mumPhone'); const theirs = h.batched(tablet), ours = h.batched('mumPhone'); s.removeByDevice(laptop, tablet, theirs);
    s.removeByDevice('mumPhone', tablet, theirs); s.batch('mumPhone'); s.removeByDevice(tablet, 'mumPhone', ours); s.batch(tablet);
    const r = await h.restored(), mum = s.fx.people.mum.pubkey; expect(r.of(h.phone)).toMatchObject({ by: 'device', cut: ours });
    expect(wouldReturn(r.f.snapshot()!, [h.phone.pubkey], mum, r.fresh.pubkey)).toEqual([{ device: tablet.pubkey, person: mum, cut: theirs }]);
  });
  it('a removal that the identity has cancelled since keeps nothing removed', async () => {
    const h = family(), { s, laptop, tablet } = h, cut = (h.entry(tablet), h.batched(tablet)); s.removeByDevice(laptop, tablet, cut); const last = h.batched(laptop); s.removeByDevice('mumPhone', tablet, cut); s.batch('mumPhone'); s.removeByIdentity('mumPhone', laptop, 'mum', last); s.batch('mumPhone');
    const r = await h.restored(); expect(r.of(laptop)).toMatchObject({ by: 'identity' }); expect(r.of(tablet)).toMatchObject({ by: 'device', cut });
    expect(wouldReturn(r.f.snapshot()!, [h.phone.pubkey], s.fx.people.mum.pubkey, r.fresh.pubkey)).toEqual([{ device: tablet.pubkey, person: s.fx.people.mum.pubkey, cut }]);
  });
  it('a device that removed itself counts as removed once another one that counts has removed it too, where that one cut it', async () => {
    const h = family(), { s, laptop, tablet } = h; h.entry(laptop); s.removeByDevice(laptop, laptop, '0'); const own = h.batched(laptop);
    const alone = await h.restored(); expect(standingCut(alone.f.snapshot()!, laptop.pubkey)).toBeNull();
    s.removeByDevice(tablet, laptop, own); s.batch(tablet);
    const both = await h.restored(); expect(both.of(laptop)?.cuts.length).toBe(2); expect(standingCut(both.f.snapshot()!, laptop.pubkey)).toBe(own);
    // Both at the same cut: the other one's stands.
    const h2 = family(); h2.entry(h2.laptop); const same = h2.batched(h2.laptop); h2.s.removeByDevice(h2.laptop, h2.laptop, same); h2.batched(h2.laptop); h2.s.removeByDevice(h2.tablet, h2.laptop, same); h2.s.batch(h2.tablet);
    expect(standingCut((await h2.restored()).f.snapshot()!, h2.laptop.pubkey)).toBe(same);
  });
});
