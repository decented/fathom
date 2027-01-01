import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { countedContent, deviceItemId, type Snapshot } from '../core';
import { newDeviceKey, readFactTags } from '../core/events/fact-event';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import { insecureSeededRng } from '../core/ports';
import { childrenLeft, cutAway, pendingCuts, readSeenKids, readTell, seenToo, staysInUse, toTell, unbatchedCount, unreadChildren, unseenKids } from './child-devices';
import { setUpAgainLoss } from './child-removal';
import { chosenChildDevice } from './tier-rotation';
import { devices } from '../views/people';

// What a recovery cut, and what removing a child device would cut, from a real ledger (spec 02 §2). `ledger.facts` holds accepted facts only, so a fake that lists a fact beyond a cut there hides a count that never matches.

const ENTRY = (i: number) => ({ type: 'entry' as const, item: (i + 1).toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text: `entry ${i}` } });

/** The snapshot over `s`'s events, with no key for `hidden`'s tier: its rows are held and can't be read. */
function snapshotOf(s: ReturnType<typeof scenario>, hidden?: Parameters<typeof readFactTags>[0]): Snapshot {
  const input = s.input();
  const tier = hidden ? readFactTags(hidden)!.tierId : null;
  const ledger = buildLedger({ ...input, keyFor: (t, e) => (t === tier ? null : input.keyFor(t, e)) });
  return { records: s.fx.records, ledger, model: buildModel(ledger), highWater: '0' };
}

describe('cutAway', () => {
  it('counts what is held beyond the cut of the person\'s own retired devices: not batches, facts within the cut, live devices, children\'s devices or deliberate device removals', () => {
    const s = scenario();
    s.standardFamily();
    const { mumPhone, tabletSam, dadPhone } = s.fx.devices;
    const mum = s.fx.people.mum.pubkey;
    // Within the cut, readable and not.
    s.fact('mumPhone', 'mum', 'family', ENTRY(2));
    const hiddenWithin = s.fact('mumPhone', 'mum', 'private', ENTRY(3));
    const { cut } = s.closeBy('mumPhone', 'mumPhone');
    // Beyond the cut: two entries, one that can't be read, and a batch.
    const beyond = [s.fact('mumPhone', 'mum', 'family', ENTRY(4)), s.fact('mumPhone', 'mum', 'family', ENTRY(5))];
    const hiddenBeyond = s.fact('mumPhone', 'mum', 'private', ENTRY(6));
    s.batch('mumPhone');
    // A child's device retired by its guardian, and a live device.
    s.fact('tabletSam', 'sam', 'own', ENTRY(7));
    s.removeByIdentity('dadPhone', 'tabletSam', 'mum', '0');
    s.fact('dadPhone', 'dad', 'family', ENTRY(8));
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cut);

    const snap = snapshotOf(s, hiddenWithin);
    expect(snap.ledger.status.get(beyond[0]!.id)).toEqual({ kind: 'beyond-cut' });
    expect(snap.ledger.status.get(hiddenBeyond.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    expect(snap.ledger.devices.get(mumPhone.pubkey)?.by).toBe('identity');
    expect(snap.ledger.devices.get(tabletSam.pubkey)?.by).toBe('identity');
    expect(snap.ledger.devices.get(dadPhone.pubkey)?.by).toBeNull();
    expect(cutAway(snap, mum)).toEqual([{ device: mumPhone.pubkey, count: 3 }]);
    expect(cutAway(null, mum)).toEqual([]);
  });

  it('does not count a device.session fact: it holds nothing the person wrote (03 §3)', () => {
    const beyond = (withEntry: boolean) => {
      const s = scenario();
      s.standardFamily();
      const mumPhone = s.fx.devices.mumPhone.pubkey;
      s.fact('mumPhone', 'mum', 'family', ENTRY(1));
      const { cut } = s.closeBy('mumPhone', 'mumPhone');
      const session = s.fact('mumPhone', 'mum', 'private', { type: 'device.session', item: deviceItemId(mumPhone), op: 'create', set: { session: 'ab'.repeat(32) } });
      if (withEntry) s.fact('mumPhone', 'mum', 'family', ENTRY(2));
      s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cut);
      const snap = snapshotOf(s);
      expect(snap.ledger.status.get(session.id)).toEqual({ kind: 'beyond-cut' });
      return { snap, mumPhone, mum: s.fx.people.mum.pubkey };
    };
    const both = beyond(true);
    expect(cutAway(both.snap, both.mum)).toEqual([{ device: both.mumPhone, count: 1 }]);
    const alone = beyond(false);
    expect(cutAway(alone.snap, alone.mum)).toEqual([]);
  });

  it('says nothing of a device the person removed from another device, on purpose', () => {
    const tablet = newDeviceKey(insecureSeededRng('cut-away-tablet'));
    const s = scenario({ mumTablet: { key: tablet, owner: 'mum' } });
    s.standardFamily();
    s.bindChild('mumPhone', tablet);
    const late = s.fact(tablet, 'mum', 'family', ENTRY(1));
    s.removeByDevice('mumPhone', tablet, '0');
    s.closeBy('mumPhone', 'mumPhone');
    const snap = snapshotOf(s);
    expect(snap.ledger.devices.get(tablet.pubkey)?.by).toBe('device');
    expect(snap.ledger.status.get(late.id)).toEqual({ kind: 'beyond-cut' });
    expect(cutAway(snap, s.fx.people.mum.pubkey)).toEqual([]);
  });

  it('says nothing when nothing is beyond the cut', () => {
    const s = scenario();
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', ENTRY(1));
    const { cut } = s.closeBy('mumPhone', 'mumPhone');
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cut);
    expect(cutAway(snapshotOf(s), s.fx.people.mum.pubkey)).toEqual([]);
  });
});

describe('countedContent', () => {
  it('leaves out a batch fact and a session fact and keeps everything else', () => {
    expect(countedContent({ type: 'batch' })).toBe(false);
    expect(countedContent({ type: 'device.session' })).toBe(false);
    expect(countedContent({ type: 'entry' })).toBe(true);
  });
});

describe('pendingCuts', () => {
  it('counts a live child device\'s rows past its chain whether or not they can be read: spec 02 §2, what a removal would cut', () => {
    const s = scenario({}, { noLink: [['sam', 'mum']] });
    s.standardFamily();
    const { tabletSam, samPhone, tabletAda } = s.fx.devices;
    const sam = s.fx.people.sam.pubkey;
    s.fact('tabletSam', 'sam', 'own', ENTRY(1));
    s.batch('tabletSam');
    s.fact('tabletSam', 'sam', 'own', ENTRY(2));
    s.fact('tabletSam', 'sam', 'own', ENTRY(3));
    // A fact in a tier this guardian holds no key for: parked here, and still gone if the device is removed.
    const hidden = s.fact('tabletSam', 'dad', 'private', ENTRY(4));
    const { cut } = s.closeBy('mumPhone', 'mumPhone');
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cut);

    const snap = snapshotOf(s, hidden);
    expect(snap.ledger.status.get(hidden.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    expect(unbatchedCount(snap, tabletSam.pubkey, sam)).toBe(3);
    const cuts = pendingCuts(snap, s.fx.people.mum.pubkey, new Set([samPhone.pubkey, tabletAda.pubkey]));
    expect(cuts).toEqual([{ child: sam, name: expect.any(String), device: tabletSam.pubkey, count: 3 }]);
    expect(unbatchedCount(null, tabletSam.pubkey, sam)).toBe(0);
  });

  it('two rows at one counter are one saved item: the confirm tells the one the ledger kept (spec 05 §3)', () => {
    const s = scenario({}, { noLink: [['sam', 'mum']] });
    s.standardFamily();
    const { tabletSam, samPhone, tabletAda } = s.fx.devices;
    const sam = s.fx.people.sam.pubkey;
    s.fact('tabletSam', 'sam', 'own', ENTRY(1));
    s.batch('tabletSam');
    const kept = s.fact('tabletSam', 'sam', 'own', ENTRY(2));
    // A second row at the same counter: the ledger refuses one of the two `duplicate-counter`, and the person wrote one item there.
    const twin = s.fx.sealWith(tabletSam, 'sam', 'own', { ...ENTRY(3), l: '900' }, readFactTags(kept)!.counter);
    s.events.push(twin);
    const { cut } = s.closeBy('mumPhone', 'mumPhone');
    s.removeByIdentity('dadPhone', 'mumPhone', 'mum', cut);

    const snap = snapshotOf(s);
    expect([kept.id, twin.id].map((id) => snap.ledger.status.get(id)?.kind).sort()).toEqual(['accepted', 'refused']);
    expect(unbatchedCount(snap, tabletSam.pubkey, sam)).toBe(1);
    expect(pendingCuts(snap, s.fx.people.mum.pubkey, new Set([samPhone.pubkey, tabletAda.pubkey]))).toEqual([{ child: sam, name: expect.any(String), device: tabletSam.pubkey, count: 1 }]);
  });
});

describe('setUpAgainLoss', () => {
  it('without a guardian link the first warning counts a row this profile cannot read, as the removal will cut it (spec 15 §3, 02 §2)', async () => {
    const s = scenario({}, { noLink: [['sam', 'mum']] });
    s.standardFamily();
    const { tabletSam } = s.fx.devices;
    const sam = s.fx.people.sam.pubkey;
    s.fact('tabletSam', 'sam', 'own', ENTRY(1));
    s.batch('tabletSam');
    s.fact('tabletSam', 'sam', 'own', ENTRY(2));
    // A fact in a tier this guardian holds no key for: parked here, so the ledger holds it as no accepted fact, and the removal at the last batch still cuts it.
    const hidden = s.fact('tabletSam', 'dad', 'private', ENTRY(4));
    const snap = snapshotOf(s, hidden);
    expect(snap.ledger.status.get(hidden.id)).toEqual({ kind: 'parked', reason: 'no-key' });
    const row = { id: 'aa'.repeat(16), person: sam, device: tabletSam.pubkey, role: 'child' };
    const host = { profile: { person: s.fx.people.mum.pubkey }, fathom: () => ({ writable: false, snapshot: () => snap }) };
    const ports = { db: { profile: async () => row }, openStore: async () => ({ events: async () => [], draftIds: async () => [], close: async () => undefined }) };
    expect(await setUpAgainLoss(host as never, ports as never, row.id)).toMatchObject({ ok: true, lost: 2, linked: false });
  });
});

describe('unbatchedCount', () => {
  it('counts what the person would lose: not batch facts, and not a device.session fact (03 §3)', () => {
    const s = scenario();
    s.standardFamily();
    const dad = s.fx.devices.dadPhone.pubkey, who = s.fx.people.dad.pubkey;
    s.fact('dadPhone', 'dad', 'private', { type: 'device.session', item: deviceItemId(dad), op: 'create', set: { session: 'ab'.repeat(32) } });
    expect(unbatchedCount(snapshotOf(s), dad, who)).toBe(0);
    s.fact('dadPhone', 'dad', 'private', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'hello' } });
    expect(unbatchedCount(snapshotOf(s), dad, who)).toBe(1);
    expect(unbatchedCount(null, dad, who)).toBe(0);
  });
});

describe('childrenLeft', () => {
  /** Mum's phone set up Sam's phone and the tablet with both children's profiles. `relays`: mode 2. */
  const family = (relays: boolean, change?: (s: ReturnType<typeof scenario>) => void) => {
    const s = scenario(); s.standardFamily(); change?.(s); const snap = snapshotOf(s), last = snap.records.at(-1)!, { mumPhone, samPhone, tabletSam, tabletAda } = s.fx.devices, mum = s.fx.people.mum.pubkey;
    const at = { ...snap, records: [...snap.records.slice(0, -1), { ...last, storage: { ...last.storage, mode: relays ? 2 : 1 } } as typeof last] }, sorted = (...d: { pubkey: string }[]): string[] => d.map((x) => x.pubkey).sort();
    return { s, at, mum, phone: mumPhone.pubkey, samPhone, tabletSam, tabletAda, sorted, left: (said: Parameters<typeof childrenLeft>[4] = {}, here: string[] = [], most = 8) => childrenLeft(at, mum, [mumPhone.pubkey], new Set(here), said, most) };
  };
  const batched = (s: ReturnType<typeof scenario>): void => void s.batch('mumPhone');

  it('with relays asks about each the family has confirmed, until the person has said whether it stays or goes', () => {
    const f = family(true, batched), all = f.sorted(f.samPhone, f.tabletSam, f.tabletAda);
    expect(f.left()).toEqual({ all, ask: all, tell: [], lived: false, goes: [] });
    expect(f.left({ kept: [f.samPhone.pubkey], gone: [f.tabletSam.pubkey] })).toEqual({ all, ask: [f.tabletAda.pubkey], tell: [], lived: false, goes: [f.tabletSam.pubkey] });
    expect(f.left({}, [f.tabletAda.pubkey])).toMatchObject({ all, ask: f.sorted(f.samPhone, f.tabletSam), goes: [] }); // that one lives on this device
  });
  it('names one the family never confirmed, and removes it', () => {
    const f = family(true), all = f.sorted(f.samPhone, f.tabletSam, f.tabletAda), lastFirst = [f.tabletAda, f.tabletSam, f.samPhone].map((d) => d.pubkey); expect(f.left()).toEqual({ all, ask: [], tell: lastFirst, lived: false, goes: all }); // the one added last first
    const g = family(true, batched), last = g.at.records.at(-1)!; g.at.records.splice(-1, 1, { ...last, devices: { ...last.devices, [g.s.fx.people.sam.pubkey]: [g.tabletSam.pubkey] } });
    expect(g.left()).toMatchObject({ ask: g.sorted(g.tabletSam, g.tabletAda), tell: [g.samPhone.pubkey], goes: [g.samPhone.pubkey] });
    expect(g.left({ gone: ['1', '2'] }, [], 1)).toMatchObject({ tell: [], goes: [g.samPhone.pubkey] }); // more than are told of were told before
  });
  it('without relays asks nothing and tells which children\'s profiles go', () => {
    const f = family(false, batched), all = f.sorted(f.samPhone, f.tabletSam, f.tabletAda); expect({ ...f.left(), tell: [...f.left().tell].sort() }).toEqual({ all, ask: [], tell: all, lived: true, goes: all }); expect(f.left({ gone: all })).toMatchObject({ tell: [], goes: all });
  });
  it('leaves out one whose maker was removed before, and doesn\'t ask about a child without a link', () => {
    const f = family(true, (s) => { batched(s); s.removeByIdentity('dadPhone', 'mumPhone', 'mum', s.closeBy('mumPhone', 'mumPhone').cut); }); expect(f.left()).toMatchObject({ ask: [], tell: [], goes: [] }); expect(f.left().all).toHaveLength(3);
    const g = family(true, batched), last = g.at.records.at(-1)!; g.at.records.splice(-1, 1, { ...last, children: last.children.map((c) => (c.name === 'Sam' ? { ...c, links: [] } : c)) });
    expect(g.left()).toMatchObject({ ask: [g.tabletAda.pubkey], tell: [], goes: g.sorted(g.samPhone, g.tabletSam) }); // core leaves these, and Settings asks
  });
  it('and that one is on the Devices page like any other: in use, and it can be removed there', () => {
    const f = family(true, (s) => { batched(s); s.removeByIdentity('dadPhone', 'mumPhone', 'mum', s.closeBy('mumPhone', 'mumPhone').cut); }), sam = f.s.fx.people.sam.pubkey;
    expect(devices(f.at, sam).filter((d) => d.status === 'active').map((d) => d.device).sort()).toEqual(f.sorted(f.samPhone, f.tabletSam));
    expect(chosenChildDevice(f.at, f.mum, f.samPhone.pubkey, new Set())).toMatchObject({ name: 'Sam', device: f.samPhone.pubkey });
  });
  it('afterwards names the removed ones the child is to be told of, and reads a list it can\'t understand as none', () => {
    const f = family(true, (s) => { batched(s); s.removeByIdentity('dadPhone', 'samPhone', 'mum', '0'); }), gone = [f.samPhone.pubkey, f.tabletSam.pubkey]; expect(toTell(f.at, gone)).toEqual([f.samPhone.pubkey]);
    const g = family(false, (s) => { batched(s); s.removeByIdentity('dadPhone', 'samPhone', 'mum', '0'); }); expect(toTell(g.at, gone)).toEqual([]);
    expect([readTell(null), readTell('{'), readTell('["a",1]')]).toEqual([[], [], ['a']]);
  });
  it('one that was to go and is left all the same is asked about afterwards, once its maker is removed; one that stays isn\'t, nor one without a link, which the banner of old devices has', () => {
    const f = family(true, (s) => { batched(s); s.removeByIdentity('dadPhone', 'mumPhone', 'mum', s.closeBy('mumPhone', 'mumPhone').cut); }), all = f.sorted(f.samPhone, f.tabletSam, f.tabletAda), makers = [f.phone];
    const stay = staysInUse(f.at, f.mum, { all, goes: [f.tabletSam.pubkey] }); expect(stay.sort()).toEqual(f.sorted(f.samPhone, f.tabletAda));
    expect(unseenKids(f.at, f.mum, { makers, known: stay }, new Set())).toEqual([{ device: f.tabletSam.pubkey, name: 'Sam', label: expect.any(String) as string }]);
    expect(unseenKids(f.at, f.mum, { makers, known: stay }, new Set([f.tabletSam.pubkey]))).toEqual([]); expect(unseenKids(f.at, f.mum, null, new Set())).toEqual([]); // a profile here; no restore here
    const before = family(true, batched); expect(unseenKids(before.at, before.mum, { makers, known: [] }, new Set())).toEqual([]); // its maker is in use
    const last = f.at.records.at(-1)!; f.at.records.splice(-1, 1, { ...last, children: last.children.map((c) => (c.name === 'Sam' ? { ...c, links: [] } : c)) });
    expect(staysInUse(f.at, f.mum, { all, goes: [f.tabletSam.pubkey] }).sort()).toEqual(all); expect(unseenKids(f.at, f.mum, { makers, known: [] }, new Set()).map((d) => d.device)).toEqual([f.tabletAda.pubkey]);
  });
  it('names a child of whose vault nothing opens where the lost phone wrote, and no other', () => {
    const s = scenario(); s.standardFamily(); const { mumPhone, dadPhone, tabletSam } = s.fx.devices, tier = s.fx.vaults.sam.tiers.own!, bound = s.events.find((e) => readFactTags(e)?.tierId === tier)!;
    expect(unreadChildren(snapshotOf(s, bound), [mumPhone.pubkey])).toEqual([{ pubkey: s.fx.people.sam.pubkey, name: 'Sam' }]); expect(unreadChildren(snapshotOf(s, bound), [dadPhone.pubkey])).toEqual([]);
    expect(unreadChildren(snapshotOf(s), [mumPhone.pubkey, tabletSam.pubkey])).toEqual([]);
  });
  it('reads what a restore kept, adds to it, and takes one it can\'t understand as none', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(64)) as [string, string, string]; expect(readSeenKids(JSON.stringify(seenToo({ makers: [a], known: [b] }, { makers: [a, c], known: [b] })))).toEqual({ makers: [a, c], known: [b] });
    expect([readSeenKids(null), readSeenKids('{'), readSeenKids('null'), readSeenKids('{"makers":[1,"x"]}')]).toEqual([null, null, null, { makers: [], known: [] }]);
  });
});
