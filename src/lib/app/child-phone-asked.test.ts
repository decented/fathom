import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { type DeviceKey, newDeviceKey, type Snapshot } from '../core';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import { insecureSeededRng } from '../core/ports';
import type { RecoverOptions, RecoverResult } from '../core/pipeline/recover';
import { goOnWithRestore, readRecoverNote, recoverRestored } from './backup';
import { restoreRecoverKey } from './device-db';
import { memoryDeviceDb } from './device-db-memory';
import { readRestoreWait, type RestoreWait } from './restore-wait';

// What a restore asks about the children's devices before its recovery begins, and what it then tells core (spec 02 §2), from a real ledger with core's recovery stood in for. Whole apps: child-phone-kept.test.ts.

const ID = 'a'.repeat(32), NEW = 'f'.repeat(64), key = (seed: string): DeviceKey => newDeviceKey(insecureSeededRng(`child phone asked ${seed}`));

/** Mum's phone set up Sam's phone and a tablet with both children's profiles, `late` for Sam, and `laptop`, which set up `onLaptop`. `before` runs before all that is confirmed. */
function asking(o: { mode?: 1 | 2; confirmed?: boolean; laptop?: boolean; many?: number } = {}) {
  const laptop = key('laptop'), onLaptop = key('on laptop'), late = key('late'), many = Array.from({ length: o.many ?? 0 }, (_, i) => key(`many ${i}`));
  const s = scenario({ laptop: { key: laptop, owner: 'mum' }, onLaptop: { key: onLaptop, owner: 'sam' }, late: { key: late, owner: 'sam' }, ...Object.fromEntries(many.map((k, i) => [`many${i}`, { key: k, owner: 'sam' as const }])) });
  s.standardFamily(); if (o.laptop) { s.bindChild('mumPhone', laptop); } if (o.confirmed !== false) s.batch('mumPhone'); if (o.laptop) { s.bindChild(laptop, onLaptop); s.batch(laptop); }
  for (const k of many) s.bindChild('mumPhone', k);
  const { mumPhone, samPhone, tabletSam, tabletAda } = s.fx.devices, mum = s.fx.people.mum.pubkey, sam = s.fx.people.sam.pubkey;
  const look = (): Snapshot => { const ledger = buildLedger(s.input()), last = s.fx.records.at(-1)!, record = { ...last, storage: { ...last.storage, mode: o.mode ?? 2 }, devices: { ...last.devices, ...(o.laptop ? { [mum]: [mumPhone.pubkey, laptop.pubkey], [sam]: [...last.devices[sam]!, onLaptop.pubkey] } : {}) } } as typeof last; return { records: [...s.fx.records.slice(0, -1), record], ledger, model: buildModel(ledger), highWater: '0' }; };
  let snap = look(); const db = memoryDeviceDb(), told: RecoverOptions[] = [], says: RecoverResult[] = [], held: unknown[] = [], noteKey = restoreRecoverKey(ID);
  const fathom = { snapshot: () => snap, holdUnseen: (seen: unknown) => void held.push(seen), recover: async (_: unknown, opts: RecoverOptions): Promise<RecoverResult> => { told.push(opts); return says.shift() ?? { ok: false, reason: 'waiting-for-signer' }; } };
  const host = { profile: { id: ID, person: mum }, device: { pubkey: NEW }, fathom: () => fathom, signer: { pubkey: mum }, keyStore: null, store: null } as never, session = { closed: false, profile: { id: ID, role: 'guardian' }, retry: () => undefined } as never;
  const note = async () => { const n = readRecoverNote(await db.setting(noteKey)); if (n === null || n === 'corrupt') throw new Error('no note'); return n; };
  return {
    s, laptop, onLaptop, late, many, samPhone, tabletSam, tabletAda, phone: mumPhone, told, held, says, note, again: () => { snap = look(); },
    begin: (more: object = {}) => db.putSetting(noteKey, JSON.stringify({ from: mumPhone.pubkey, label: 'New phone', platform: 'web', ...more })),
    /** One round: what it asks, or null when it has gone on to core. */
    round: async (): Promise<RestoreWait | null> => { const r = await recoverRestored(host, { db, clock: { nowSeconds: () => 1 } }, await note(), new AbortController().signal); return r.status === 'refused' ? readRestoreWait(r.detail) : null; },
    answer: (w: RestoreWait, remove = false) => goOnWithRestore(session, { db }, w.kind === 'child' && remove ? { ...w, remove } : w),
  };
}
const keys = (...d: { pubkey: string }[]): string[] => d.map((x) => x.pubkey).sort();
const kid = (w: RestoreWait | null): string => { if (w?.kind !== 'child') throw new Error(`asked ${JSON.stringify(w)}`); return w.device; };

describe('the children\'s devices in a restore, over relays', () => {
  it('each is asked about once, and only those the person gave up go to core as replaced', async () => {
    const f = asking(); await f.begin(); const seen: string[] = [];
    for (let n = 0; n < 3; n++) { const w = (await f.round())!; seen.push(kid(w)); expect(w).toMatchObject({ name: f.tabletAda.pubkey === kid(w) ? 'Ada' : 'Sam' }); expect(await f.round()).toEqual(w); expect(f.told).toEqual([]); await f.answer(w, kid(w) !== f.samPhone.pubkey); }
    expect(seen.sort()).toEqual(keys(f.samPhone, f.tabletSam, f.tabletAda)); expect(await f.round()).toBeNull();
    expect({ ...f.told[0], replaces: [...f.told[0]!.replaces!].sort() }).toMatchObject({ replaces: keys(f.phone, f.tabletSam, f.tabletAda), asked: [f.phone.pubkey], leaves: [f.samPhone.pubkey] });
    // Any other that shows later is sent nothing: only the one that stays is known.
    expect(f.held).toEqual([{ makers: [f.phone.pubkey], known: [f.samPhone.pubkey] }]);
    expect(await f.note()).toMatchObject({ kidsKept: [f.samPhone.pubkey], kidsGone: expect.arrayContaining([f.tabletSam.pubkey, f.tabletAda.pubkey]) as unknown });
  });
  it('after another device of the person\'s, whose children are asked about too and not announced as going', async () => {
    const f = asking({ laptop: true }); await f.begin(); const w = (await f.round())!; expect(w).toMatchObject({ kind: 'device', device: f.laptop.pubkey, children: [] }); await f.answer(w);
    const seen: string[] = []; for (let n = 0; n < 4; n++) { const k = (await f.round())!; seen.push(kid(k)); await f.answer(k); } expect(seen.sort()).toEqual(keys(f.samPhone, f.tabletSam, f.tabletAda, f.onLaptop)); expect(await f.round()).toBeNull();
    expect([...f.told[0]!.replaces!].sort()).toEqual(keys(f.phone, f.laptop)); expect([...f.told[0]!.leaves!].sort()).toEqual(keys(f.samPhone, f.tabletSam, f.tabletAda, f.onLaptop));
  });
  it('those the family never confirmed are named at the stop before the first signature, the last eight by name, and go', async () => {
    const f = asking({ many: 10 }); await f.begin({ kidsKept: keys(f.samPhone, f.tabletSam, f.tabletAda) }); const w = await f.round(); if (w?.kind !== 'stay' || !w.kids) throw new Error(JSON.stringify(w));
    expect(w.kids.lived).toBe(false); expect(w.kids.named.map((d) => d.device)).toEqual(f.many.slice(-8).reverse().map((d) => d.pubkey)); expect(w.kids.more).toEqual([f.many[1]!.pubkey, f.many[0]!.pubkey]); expect(w.kids.named[0]).toMatchObject({ child: 'Sam' }); expect(f.told).toEqual([]); await f.answer(w);
    expect(await f.round()).toBeNull(); expect([...f.told[0]!.replaces!].sort()).toEqual(keys(f.phone, ...f.many)); expect([...f.told[0]!.leaves!].sort()).toEqual(keys(f.samPhone, f.tabletSam, f.tabletAda));
    // More than are named were told: another that turns up now goes with them, so the questions end.
    f.s.bindChild('mumPhone', f.late); f.again(); expect(await f.round()).toBeNull(); expect(f.told.at(-1)!.replaces).toContain(f.late.pubkey);
  });
  it('one that core finds nobody was asked about is asked about, or named, before anything more is signed', async () => {
    const f = asking(); await f.begin({ later: true, kidsKept: keys(f.samPhone, f.tabletSam, f.tabletAda) });
    f.s.bindChild('mumPhone', f.late); f.again(); f.says.push({ ok: false, reason: 'waiting-for-signer', moved: true, unasked: [f.late.pubkey] });
    // The person had agreed that what still arrives may be cut, so core says whether this one would count.
    const w = await f.round(); expect([...f.told[0]!.replaces!, ...f.told[0]!.leaves!]).not.toContain(f.late.pubkey); expect(w).toMatchObject({ kind: 'stay', kids: { named: [{ device: f.late.pubkey, child: 'Sam' }], more: [], lived: false } });
    await f.answer(w!); expect(await f.round()).toBeNull(); expect(f.told[1]!.replaces).toContain(f.late.pubkey);
  });
  it('taken up again for another device of the person\'s, it leaves the phones that were kept without asking about them once more', async () => {
    const f = asking({ laptop: true }); f.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', f.s.closeBy('mumPhone', 'mumPhone').cut); f.again(); await f.begin();
    const w = (await f.round())!; expect(w).toMatchObject({ kind: 'device', device: f.laptop.pubkey }); await f.answer(w); const k = (await f.round())!; expect(kid(k)).toBe(f.onLaptop.pubkey); await f.answer(k);
    expect(await f.round()).toBeNull(); expect(f.told[0]!.replaces).not.toContain(f.samPhone.pubkey); expect(f.told[0]!.replaces).toContain(f.laptop.pubkey); expect([...f.told[0]!.leaves!].sort()).toEqual(keys(f.samPhone, f.tabletSam, f.tabletAda, f.onLaptop));
  });
});

describe('without relays', () => {
  it('nothing is asked: the person is told whose profiles go with the old device, and goes on', async () => {
    const f = asking({ mode: 1 }); await f.begin({ apart: true }); /* asked before: two-adults-without-sync.test.ts */ const w = await f.round(); if (w?.kind !== 'stay' || !w.kids) throw new Error(JSON.stringify(w));
    expect(w.kids).toMatchObject({ lived: true, more: [] }); expect(w.kids.named.map((d) => d.child).sort()).toEqual(['Ada', 'Sam', 'Sam']); await f.answer(w);
    expect(await f.round()).toBeNull(); expect([...f.told[0]!.replaces!].sort()).toEqual(keys(f.phone, f.samPhone, f.tabletSam, f.tabletAda));
  });
});
