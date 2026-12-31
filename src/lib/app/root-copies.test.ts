import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemKey } from '../core';
import { removedHere } from '../core/bindings/signer-only';
import type { VerifiedEvent } from '../core/events/event';
import { newDeviceKey } from '../core/events/fact-event';
import { judgeRemovedRoot, lostRoot } from '../core/keys/lost-root';
import { rootNotes } from '../core/keys/root-notes';
import { rootFingerprint } from '../core/keys/vault';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import type { Snapshot } from '../core/pipeline/rebuild';
import { insecureSeededRng } from '../core/ports';
import { removedForGood, rootStands, successorConfig } from './device-removal';
import { lostRoots } from './settle-removal';
import { currentRootOf, rootBack, rotationConfig } from './tier-rotation';

// A root's note that another phone has written on says whose root it is (spec 04 §6 "A copied note"), so that it goes the way of the device that made it. From the accepted facts alone.

const laptop = newDeviceKey(insecureSeededRng('laptop')), tablet = newDeviceKey(insecureSeededRng('tablet')), root = (c: string) => rootFingerprint(c.repeat(32));
const [A, B, C, D] = [root('d2'), root('d3'), root('d4'), root('d5')] as const, day = '2026-01-02T00:00:00.000Z';
type Dev = 'dadPhone' | 'mumPhone' | typeof laptop;
type Notes = Record<string, { current?: boolean; n?: number; by?: string[] }>;

/** Sam's vault, or Dad's own (`dads`), with Dad's phone, laptop and tablet and Mum's phone; `bare` without a first configuration. */
function family(o: { bare?: true; dads?: true } = {}) {
  const [whose, tier] = o.dads ? ['dad', 'private'] as const : ['sam', 'keepers'] as const;
  const s = scenario({ laptop: { key: laptop, owner: 'dad' }, tablet: { key: tablet, owner: 'dad' } }); s.standardFamily(); s.bindChild('dadPhone', laptop); s.bindChild('dadPhone', tablet); s.batch('dadPhone');
  const view = (without: readonly VerifiedEvent[] = []): Snapshot => { const ledger = buildLedger(s.input(s.events.filter((e) => !without.some((w) => w.id === e.id)))); return { ledger, model: buildModel(ledger), records: s.fx.records, highWater: '0' } as unknown as Snapshot; };
  const entry = view().records.at(-1)!.vaults.find((v) => v.vaultId === s.fx.vaults[whose].vaultId)!, FIRST = entry.rootFp;
  const writes = (by: Dev, set: Record<string, unknown>, op: 'create' | 'edit' = 'edit'): VerifiedEvent => s.fact(by, whose, tier, { type: 'vault.config', item: entry.vaultId, op, set } as never);
  if (!o.bare) { writes('dadPhone', { vault: entry.vaultId, roots: { [FIRST]: { current: true, n: 1 } }, tiers: {} }, 'create'); s.batch('dadPhone'); }
  const names = (by: Dev, fp: string, n: number, more: object = {}, earlier: object = { [FIRST]: { current: false, n: 1 } }) => writes(by, { roots: { ...earlier, [fp]: { current: true, n, ...more } } });
  const leavesOut = (by: Dev) => writes(by, { roots: {}, tiers: {} });
  /** Writes what the app writes on `snap`, in full. */
  const app = (by: Dev, req: { req: { content: object } } | null): VerifiedEvent => { if (!req) throw new Error('nothing to write'); return s.fact(by, whose, tier, req.req.content as never); };
  const putsBack = (by: Dev, snap = view()) => app(by, rootBack(snap, entry)), makes = (by: Dev, fp: string, snap = view()) => app(by, successorConfig(snap, entry, fp, rootNotes(snap, entry).next!, day));
  /** `by` removes a device at the last batch it has, for itself and with its person's identity; what it wrote since isn't counted any more. */
  const removes = (by: Dev, device: Dev) => {
    const key = typeof device === 'string' ? s.fx.devices[device] : device, person = device === 'mumPhone' ? 'mum' as const : 'dad' as const, chain = view().ledger.chainFor(key.pubkey, s.fx.people[person].pubkey), cut = chain.length ? `${chain.length}:${chain.at(-1)!.eventId}` : '0';
    const facts = [...person === 'dad' ? [s.removeByDevice(by, device, cut)] : [], s.removeByIdentity(by, device, person, cut)]; s.batch(by); return facts;
  };
  const current = (without?: readonly VerifiedEvent[]) => currentRootOf(view(without), entry);
  const notes = (e: VerifiedEvent): Notes => view().ledger.facts.get(e.id)!.content.set!['roots'] as Notes;
  return { s, FIRST, entry, view, writes, names, leavesOut, app, putsBack, makes, removes, current, notes, stands: (fp: string, n: number) => rootStands(view(), { vaultId: entry.vaultId, owner: entry.pubkey, fp, n }) };
}
/** What becomes of a root's message to Mum, sent by a device of Dad's, once the ordinary rule has refused its sender. */
const sent = (f: ReturnType<typeof family>, sender: string, fp: string, o: { without?: readonly VerifiedEvent[]; binding?: string; contested?: true; unlisted?: true } = {}) => {
  // The record goes on listing a removed device (01 §3).
  const seen = f.view(o.without), dad = f.s.fx.people.dad.pubkey, last = seen.records.at(-1)!, records = o.unlisted ? seen.records : [...seen.records.slice(0, -1), { ...last, devices: { ...last.devices, [dad]: [...(last.devices[dad] ?? []), laptop.pubkey, tablet.pubkey] } }];
  const snapshot = { ...seen, records, ...(o.contested ? { ledger: { ...seen.ledger, conflicts: new Set([sender]) } } : {}) }, r = judgeRemovedRoot({ snapshot, device: f.s.fx.devices.mumPhone.pubkey, person: f.s.fx.people.mum.pubkey, sender, recipientBinding: o.binding ?? null, vaultId: f.entry.vaultId, rootFp: fp }); return r.ok ? 'taken' : r.reason;
};
const gone = (f: ReturnType<typeof family>, e: VerifiedEvent) => expect(f.view().ledger.facts.has(e.id), 'its own version isn\'t counted any more').toBe(false);
/** The vault's current root once nobody has a note left to put back. */
function rests(f: ReturnType<typeof family>): string {
  for (let i = 0; i < 4; i++) { if (rootBack(f.view(), f.entry) === null) return f.current(); f.putsBack('mumPhone'); }
  throw new Error('it never rests');
}

describe('a root of a device that is removed, whose note another phone had put back', () => {
  it.each([[2, 'before'], [5, 'before'], [2, 'after'], [5, 'after']] as const)('with number %s: gives way to the next one, which was made without that copy, here written %s it', (n, order) => {
    const f = family(), its = f.names(laptop, A, n); f.leavesOut('mumPhone'); const seen = f.view(), copy = order === 'before' ? [f.putsBack('mumPhone')] : [];
    if (copy.length > 0) { f.s.batch('mumPhone'); expect(f.current()).toBe(A); }
    f.removes('dadPhone', laptop); gone(f, its); f.makes('dadPhone', B, f.view(copy)); f.s.batch('dadPhone');
    if (order === 'after') { copy.push(f.putsBack('mumPhone', seen)); f.s.batch('mumPhone'); }
    expect([f.current(), f.current(copy), f.stands(B, 2), f.stands(C, 1), lostRoot(f.view(), f.entry), rests(f)]).toEqual([B, B, true, true, null, B]);
  });
  it('stays the current one, held or not, until the next is there', () => {
    const f = family(), its = f.names(laptop, A, 2); f.leavesOut('mumPhone'); f.putsBack('mumPhone'); f.s.batch('mumPhone'); f.removes('dadPhone', laptop); gone(f, its); expect([f.current(), f.stands(C, 1)]).toEqual([A, false]);
    f.makes('dadPhone', B); f.s.batch('dadPhone'); expect([f.current(), f.stands(B, 3)]).toEqual([B, true]);
  });

  it('never gives way to the vault\'s first root, whether its version lists that one or not, and whoever noted it since', () => {
    const f = family(); f.names(laptop, A, 2, {}, {}); f.s.batch(laptop); f.removes('dadPhone', laptop); expect(f.current()).toBe(A);
    f.writes('mumPhone', { roots: { [f.FIRST]: { current: false, n: 1 }, [A]: { current: true, n: 2, by: [laptop.pubkey] } } }); f.names('dadPhone', f.FIRST, 1, {}, { [A]: { current: true, n: 2, by: [laptop.pubkey] } }); f.s.batch('dadPhone'); expect(f.current()).toBe(A);
  });
  it('gives way also where the phone that put it back had seen the next one, and not yet that the device was removed', () => {
    const f = family(), its = f.names(laptop, A, 5), removal = f.removes('dadPhone', laptop); f.makes('dadPhone', B); f.s.batch('dadPhone');
    const early = f.view(removal); expect(lostRoot(early, f.entry)).toEqual({ fp: A, n: 5 });
    const copy = f.putsBack('mumPhone', early); f.s.batch('mumPhone'); expect([f.notes(copy)[A]!.current, f.notes(copy)[B]!.current]).toEqual([true, false]);
    gone(f, its); expect([f.current(), f.stands(B, 2)]).toEqual([B, true]);
    // The phone that made the next one is removed later, and nothing goes back.
    f.removes(tablet, 'dadPhone'); expect(f.current()).toBe(B);
  });
  it('stays before one of a phone that had only heard of the removal, and the removal goes on to make the next', () => {
    const f = family(), its = f.names(laptop, A, 5); f.names('mumPhone', C, 2); f.s.batch('mumPhone'); const seen = f.view(); expect(lostRoot(seen, f.entry)).toEqual({ fp: A, n: 5 });
    f.removes('dadPhone', laptop); const copy = f.putsBack(tablet, seen); f.s.batch(tablet); gone(f, its); expect(f.notes(copy)[C]!.current).toBe(false);
    expect([f.current(), f.stands(C, 2), f.stands(B, 0)]).toEqual([A, false, false]);
    f.makes('dadPhone', B); f.s.batch('dadPhone'); expect([f.current(), rootNotes(f.view(), f.entry).first.get(B)!.n, f.stands(B, 6), rests(f)]).toEqual([B, 6, true, B]);
  });
  it('is the one whose number and maker the record has, but no version here names, or only a copy: the root made in the removal doesn\'t stand', () => {
    for (const how of ['nowhere', 'copied'] as const) {
      const f = family(), its = f.names(laptop, A, 5); f.leavesOut('mumPhone'); const seen = f.view(); f.removes('dadPhone', laptop); f.makes('dadPhone', B); f.s.batch('dadPhone'); if (how === 'copied') { f.putsBack('mumPhone', seen); f.s.batch('mumPhone'); }
      gone(f, its); const snap = f.view(), entry = { ...f.entry, rootFp: A, rootN: 5 }, record = snap.records.at(-1)!, listed = { ...snap, records: [...snap.records, { ...record, vaults: record.vaults.map((v) => (v.vaultId === entry.vaultId ? entry : v)) }] };
      expect([how, currentRootOf(listed, entry), rootStands(listed, { vaultId: entry.vaultId, owner: entry.pubkey, fp: B, n: 2 }), rootNotes(listed, entry).next]).toEqual([how, A, false, 6]);
      const next = f.app('dadPhone', successorConfig(listed, entry, D, 6, day)); f.s.batch('dadPhone'); const after = { ...f.view(), records: listed.records };
      expect([f.notes(next)[D]!.by, currentRootOf(after, entry), rootStands(after, { vaultId: entry.vaultId, owner: entry.pubkey, fp: D, n: 6 })]).toEqual([undefined, D, true]);
    }
  });
  it('isn\'t taken for one that the phone made which put it back', () => {
    const f = family(), its = f.names(laptop, A, 5); f.leavesOut('dadPhone'); f.putsBack('dadPhone'); f.s.batch('dadPhone'); f.removes('dadPhone', laptop); gone(f, its);
    expect([f.current(), lostRoots(f.view(), f.s.fx.people.dad.pubkey, f.s.fx.devices.dadPhone.pubkey)]).toEqual([A, null]); // the removal itself makes the next one
    f.leavesOut('dadPhone'); f.makes('dadPhone', B); f.s.batch('dadPhone'); expect([f.current(), lostRoots(f.view(), f.s.fx.people.dad.pubkey, f.s.fx.devices.dadPhone.pubkey)]).toEqual([B, null]);
  });

  it('isn\'t the new root that ends a removal for good', () => {
    const f = family({ dads: true }), dad = f.entry.pubkey; f.names(laptop, A, 5); f.leavesOut(tablet); const seen = f.view(); f.removes('dadPhone', laptop); f.putsBack(tablet, seen); f.s.batch(tablet);
    expect([f.current(), removedForGood(f.view(), dad, laptop.pubkey)]).toEqual([A, false]);
    f.makes('dadPhone', B); f.s.batch('dadPhone'); expect([f.current(), removedForGood(f.view(), dad, laptop.pubkey)]).toEqual([B, true]);
  });

  it.each(['first', 'second'] as const)('gives way also where a second phone put it back from the first one\'s copy, with the %s copy counted alone', (only) => {
    const f = family(), its = f.names(laptop, A, 5); f.leavesOut('mumPhone'); const one = f.putsBack('mumPhone'); f.leavesOut(tablet);
    const two = f.putsBack(tablet, f.view([its])); f.s.batch('mumPhone'); f.s.batch(tablet); f.removes('dadPhone', laptop); f.makes('dadPhone', B, f.view([one, two])); f.s.batch('dadPhone');
    expect(f.notes(two)[A]!.by).toEqual([f.s.fx.devices.mumPhone.pubkey, laptop.pubkey]);
    const without = only === 'first' ? two : one; expect([f.current(), f.current([without]), lostRoot(f.view([without]), f.entry), rests(f)]).toEqual([B, B, null, B]);
  });

  it.each(['mumPhone', 'nobody\'s', 'many', 'no list', 'no keys'] as const)('is named in a copy by its writer first and then by devices of the family only, whatever its own list has (%s), and gives way', (whose) => {
    const f = family(), mum = f.s.fx.devices.mumPhone.pubkey, strange = Array.from({ length: 40 }, (_, i) => (i + 16).toString(16).repeat(32));
    const says = { mumPhone: [mum], 'nobody\'s': ['ab'.repeat(32)], many: [...strange, mum], 'no list': mum, 'no keys': [1, null, 'x', [mum], mum.toUpperCase(), `${mum} `] }[whose], known = whose === 'mumPhone' ? [mum] : [];
    const its = f.names(laptop, A, 5, { by: says }); if (whose.startsWith('no ')) expect(rootNotes(f.view(), f.entry).first.get(A)).toMatchObject({ n: 5, by: [laptop.pubkey] }); f.leavesOut('mumPhone');
    const one = f.putsBack('mumPhone'), two = (f.leavesOut(tablet), f.putsBack(tablet, f.view([its]))); f.s.batch('mumPhone'); f.s.batch(tablet); expect(f.current()).toBe(A);
    expect([f.notes(one)[A]!.by, f.notes(two)[A]!.by]).toEqual([[laptop.pubkey, ...known], [mum, laptop.pubkey]]);
    f.removes('dadPhone', laptop); gone(f, its); f.makes('dadPhone', B, f.view([one, two])); f.s.batch('dadPhone');
    expect([f.current(), f.current([one]), f.current([two]), rests(f)]).toEqual([B, B, B, B]);
  });
  it('gives way also after three phones had put it back in turn, again and again, each from what it had: the list grows no longer than the family', () => {
    const f = family(), its = [f.names(laptop, A, 5)], copies: VerifiedEvent[] = [], phones = ['mumPhone', tablet, 'dadPhone'] as const;
    for (let i = 0; i < 9; i++) { its.push(f.leavesOut(laptop)); copies.push(f.putsBack(phones[i % 3]!, f.view(i === 0 ? [] : [its[0]!, ...copies.slice(0, -1)]))); }
    for (const phone of phones) f.s.batch(phone); expect(f.current()).toBe(A); const lists = copies.map((e) => f.notes(e)[A]!.by!); expect(lists.every((by) => by.includes(laptop.pubkey))).toBe(true); expect(Math.max(...lists.map((by) => by.length))).toBe(4);
    f.removes('dadPhone', laptop); f.makes('dadPhone', B, f.view(copies)); f.s.batch('dadPhone'); for (let i = 0; i <= copies.length; i++) expect(f.current(copies.slice(0, i)), `without ${i}`).toBe(B); expect(rests(f)).toBe(B);
  });

  it('is still that one\'s where the phone that removed it writes the note on afterwards, since the note says so', () => {
    const f = family(), its = f.names(laptop, A, 5); f.s.batch(laptop); f.removes('dadPhone', laptop); const copy = f.writes('dadPhone', { roots: { [A]: { current: true, n: 5, by: [laptop.pubkey] } } }); f.s.batch('dadPhone');
    for (const without of [[], [its]]) expect(rootNotes(f.view(without), f.entry).first.get(A)!.gone, without.length ? 'the copy alone' : 'both').toEqual([laptop.pubkey]);
    expect([f.current(), f.stands(C, 1)]).toEqual([A, false]); expect(f.notes(copy)[A]!.by).toEqual([laptop.pubkey]); f.makes('dadPhone', B); f.s.batch('dadPhone'); expect([f.current(), rests(f)]).toEqual([B, B]);
  });

  it('gives way also where the copy went along in the first configuration that a rotation wrote', () => {
    const f = family({ bare: true }), its = f.names(laptop, A, 5), seen = f.view(); expect(seen.model.items.get(itemKey(f.entry.pubkey, f.entry.vaultId, 'vault.config'))?.result.state ?? null).toBeNull();
    const copy = f.app('mumPhone', rotationConfig(seen, f.entry, ['own'])); f.s.batch('mumPhone'); expect(f.notes(copy)[A]).toMatchObject({ current: true, by: [laptop.pubkey] });
    f.removes('dadPhone', laptop); gone(f, its); f.makes('dadPhone', B, f.view([copy])); f.s.batch('dadPhone'); expect([f.current(), rests(f)]).toEqual([B, B]);
  });

  it('is never the current one again after another phone\'s new root, whose configuration had taken it along as an earlier one', () => {
    const f = family(); f.names(laptop, A, 5); const next = f.makes('mumPhone', C); f.s.batch('mumPhone'); expect([f.current(), f.notes(next)[A]!.current]).toEqual([C, false]);
    f.removes('dadPhone', laptop); expect(f.current()).toBe(C); f.leavesOut('dadPhone'); const copy = f.putsBack('dadPhone'); expect(f.current()).toBe(C);
    const mum = f.s.fx.devices.mumPhone.pubkey; expect([f.notes(next)[A]!.by, f.notes(copy)[A]!.by, f.notes(copy)[C]!.by, f.notes(next)[C]!.by]).toEqual([[laptop.pubkey], [laptop.pubkey], [mum], undefined]);
    f.s.batch('dadPhone'); f.removes('dadPhone', 'mumPhone'); f.makes('dadPhone', B); f.s.batch('dadPhone'); expect([f.current(), rests(f)]).toEqual([B, B]);
  });
});

describe('a root that a removed device had named too', () => {
  it('is its maker\'s: number and maker are those of the maker\'s version, whatever came before it by the Lamport values', () => {
    const f = family(), its = f.names(laptop, B, 9); f.leavesOut('mumPhone'); const copy = f.putsBack('mumPhone'); f.s.batch('mumPhone'); expect(f.notes(copy)[B]).toMatchObject({ n: 9, by: [laptop.pubkey] });
    f.removes('dadPhone', laptop); gone(f, its); const made = f.names('dadPhone', B, 2); f.s.batch('dadPhone'); expect(f.view().ledger.facts.get(made.id)!.l > f.view().ledger.facts.get(copy.id)!.l).toBe(true);
    expect([f.current(), f.stands(B, 2), f.stands(C, 1), rests(f)]).toEqual([B, true, true, B]); expect(rootNotes(f.view(), f.entry)).toMatchObject({ next: 3 }); expect(rootNotes(f.view(), f.entry).first.get(B)).toMatchObject({ n: 2, by: [f.s.fx.devices.dadPhone.pubkey], gone: [] });
  });
  it('isn\'t taken for the removed one\'s where the maker\'s version isn\'t here yet, once a device that had written the removal has copied it from there; without that it is, until that version comes', () => {
    const f = family(), its = f.names(laptop, B, 2); f.leavesOut('mumPhone'); f.putsBack('mumPhone'); f.s.batch('mumPhone'); f.removes('dadPhone', laptop); gone(f, its);
    const made = f.names(tablet, B, 2); f.s.batch(tablet); expect([f.stands(C, 1), rootNotes(f.view([made]), f.entry).stoodBehind(B)]).toEqual([true, false]);
    f.leavesOut('mumPhone'); f.putsBack('dadPhone'); f.s.batch('dadPhone'); expect(rootNotes(f.view([made]), f.entry).stoodBehind(B)).toBe(true);
    // Once its maker is removed too, it is a removed device's root, whoever had copied it.
    f.removes('dadPhone', tablet); expect([rootNotes(f.view(), f.entry).first.get(B)!.gone, f.stands(C, 1)]).toEqual([[tablet.pubkey], false]);
  });
});

describe('two devices that have each removed the other', () => {
  it.each([[2, 2], [2, 3], [3, 2]])('before they made their roots: neither root gives way to the other, and none from before comes back (numbers %s and %s)', (a, b) => {
    const f = family(), his = f.s.fx.devices.dadPhone.pubkey;
    f.s.removeByDevice(laptop, 'dadPhone', `9:${'f'.repeat(64)}`); f.names(laptop, A, a); f.s.batch(laptop); f.removes('dadPhone', laptop); f.names('dadPhone', B, b); f.s.batch('dadPhone'); f.removes(tablet, 'dadPhone');
    const { ledger } = f.view(), wrote = [...ledger.facts.values()].filter((x) => x.content.type === 'device' && x.content.set?.['removal'] !== undefined).map((x) => x.author);
    expect([removedHere(ledger, laptop.pubkey), removedHere(ledger, his), wrote.includes(laptop.pubkey), wrote.includes(his)], 'the check itself').toEqual([true, true, true, true]);
    const { counts } = rootNotes(f.view(), f.entry), low = [A, B].sort()[0]!; expect([counts(A), counts(B)]).toEqual([a !== b || low === A, a !== b || low === B]);
    // The later configuration has only the second in it, so with two numbers that one is current; with one number the one that is taken everywhere.
    expect(f.current()).toBe(a === b ? low : B);
    f.makes(tablet, C); f.s.batch(tablet); expect([f.current(), f.stands(C, 4)]).toEqual([C, true]);
  });
});

describe('a root of a device in use, whose note another phone had put back', () => {
  it('stays the current one, though its own version isn\'t in a batch and another device is removed', () => {
    const f = family(), its = f.names(tablet, A, 2); f.leavesOut('mumPhone'); const copy = f.putsBack('mumPhone'); f.s.batch('mumPhone'); f.removes('dadPhone', laptop);
    expect([f.current(), f.current([its]), f.stands(C, 1), rootNotes(f.view([its]), f.entry).next, rests(f)]).toEqual([A, A, true, 3, A]); expect(f.notes(copy)[A]!.by).toEqual([tablet.pubkey]);
  });
  it('is written alike by whoever puts it back, the device that made it too', () => {
    const f = family(); f.names(tablet, A, 2); f.leavesOut('mumPhone'); const seen = f.view(), [hers, his] = [f.putsBack('mumPhone', seen), f.putsBack(tablet, seen)]; expect(f.notes(hers)).toEqual(f.notes(his));
  });
});

describe('a root\'s message whose sender is removed', () => {
  const refused = 'sender-not-a-root-holder';
  /** Dad's laptop named A, confirmed, and his phone removed it. */
  const lost = (o: { sign?: false } = {}) => { const f = family(); const its = f.names(laptop, A, 2); if (o.sign !== false) f.s.batch(laptop); f.removes('dadPhone', laptop); return { f, its }; };
  it('is taken for the root it named itself in a version that counts, current or not, and for no other root', () => {
    const { f } = lost(); expect([sent(f, laptop.pubkey, A), sent(f, laptop.pubkey, B), sent(f, laptop.pubkey, f.FIRST)]).toEqual(['taken', refused, refused]);
    f.makes('dadPhone', B); f.s.batch('dadPhone'); expect(f.current()).toBe(B); expect([sent(f, laptop.pubkey, A), sent(f, laptop.pubkey, B)]).toEqual(['taken', refused]);
  });
  it('is refused where only a copy names it, whoever wrote that, and where its own version lies beyond the cut', () => {
    const { f, its } = lost({ sign: false }); gone(f, its); expect(sent(f, laptop.pubkey, A)).toBe(refused);
    const copy = f.writes('mumPhone', { roots: { [A]: { current: true, n: 2, by: [laptop.pubkey] } } }); f.s.batch('mumPhone'); expect(rootNotes(f.view(), f.entry).first.get(A)!.gone).toEqual([laptop.pubkey]);
    expect(sent(f, laptop.pubkey, A)).toBe(refused); f.writes('mumPhone', { roots: { [A]: { current: true, n: 2 } } }); f.s.batch('mumPhone'); expect(sent(f, laptop.pubkey, A)).toBe(refused); expect(f.view().ledger.facts.has(copy.id)).toBe(true);
  });
  it('is refused as a message to a device, from one that two people are said to have, and from one that isn\'t removed or that nobody knows', () => {
    const { f } = lost(), snap = f.view(), mine = snap.ledger.devices.get(f.s.fx.devices.mumPhone.pubkey)!.bindingFactId;
    expect([sent(f, laptop.pubkey, A), sent(f, laptop.pubkey, A, { binding: mine }), sent(f, laptop.pubkey, A, { contested: true }), sent(f, 'ab'.repeat(32), A), sent(f, laptop.pubkey, A, { unlisted: true })]).toEqual(['taken', refused, refused, refused, 'sender-not-listed']);
    f.names(tablet, C, 5); f.s.batch(tablet); expect(sent(f, tablet.pubkey, C)).not.toBe('taken'); // the ordinary rule judges that one
  });
});
