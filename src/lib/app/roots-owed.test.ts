import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { withCreatedAt } from '../../../test/fixtures/views';
import { type Fathom, newDeviceKey, parseFamilyRecord, rootFingerprint, type Snapshot } from '../core';
import { insecureSeededRng, memoryKeyStore } from '../core/ports';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import { currentCut, DEVICE_REMOVAL_FLOW, readDeviceRemoval, successorConfig } from './device-removal';
import { DEVICE_REMOVAL_NAME, writeSealedJson } from './key-names';
import { familyFact } from './records';
import { makeOwedRoots, rootsOwed } from './roots-after-restore';
import type { ProfileSession } from './runtime';
import { currentRootOf, mayBeKnownSoon, rotateForRemovals } from './tier-rotation';

// Which vaults still wait for new roots after a removal that made none (spec 04 §6), from the accepted facts alone. Dad's phone is gone; he has a new one, and in some cases a laptop.

const rng = insecureSeededRng('roots owed'), fresh = newDeviceKey(rng), laptop = newDeviceKey(rng), [SECOND, THIRD, FOURTH] = ['5e', '6e', '7e'].map((x) => rootFingerprint(x.repeat(32))) as [string, string, string];
type S = ReturnType<typeof scenario>;
type By = 'mumPhone' | 'dadPhone' | typeof fresh;
const view = (s: S, without: readonly string[] = []): Snapshot => { const ledger = buildLedger(s.input(s.events.filter((e) => !without.includes(e.id)))); return { ledger, model: buildModel(ledger), records: s.fx.records, highWater: ledger.openedHighWater }; };
function family(o: { laptop?: true } = {}) {
  const s = scenario({ fresh: { key: fresh, owner: 'dad' }, laptop: { key: laptop, owner: 'dad' } }); s.standardFamily(); if (o.laptop) { s.bindChild('dadPhone', laptop); s.batch('dadPhone'); }
  const { mum, dad } = s.fx.people, phone = s.fx.devices.dadPhone.pubkey;
  /** `by` names the vault's next root, on what it has seen. */
  const names = (by: By, who: 'dad' | 'sam' | 'ada', fp: string, n: number, seen = view(s)) => { const e = seen.ledger.record.vaults.find((v) => v.pubkey === s.fx.vaults[who].owner)!; return s.fact(by, who, who === 'dad' ? 'private' : 'keepers', successorConfig(seen, e, fp, n, '2026-01-01T00:00:00.000Z').req.content as never); };
  /** What a restore does: the new phone binds itself and carries the identity's removal of the old one. */
  const restored = (by: typeof fresh = fresh) => { s.selfBind(by); const gone = s.removeByIdentity(by, 'dadPhone', 'dad', currentCut(view(s), phone, dad.pubkey)); s.batch(by); return gone; };
  const owed = (snap = view(s), me = fresh.pubkey, person = dad.pubkey) => { const o = rootsOwed(snap, person, me); return o && { ...o, devices: o.devices.map((d) => d.device), vaults: o.vaults.map((v) => s.fx.vaults.dad.vaultId === v.vaultId ? 'dad' : s.fx.vaults.sam.vaultId === v.vaultId ? 'sam' : 'ada').sort() }; };
  return { s, mum, dad, phone, names, restored, owed };
}
const ALL = ['ada', 'dad', 'sam'];

describe('the vaults a removal left on their roots', () => {
  it('none where nobody is removed; after a restore the person\'s own and every child\'s, until each has a root named since', () => {
    const f = family(); f.s.selfBind(fresh); expect(f.owed()).toBeNull();
    const g = family(); g.restored(); expect(g.owed()).toEqual({ devices: [g.phone], vaults: ALL, theirs: null });
    g.names(fresh, 'dad', SECOND, 2); g.names(fresh, 'sam', THIRD, 2); expect(g.owed()!.vaults).toEqual(['ada']);
    g.names(fresh, 'ada', FOURTH, 2); expect(g.owed()).toBeNull();
  });
  it('not for a child\'s device removed alone, nor for the other parent, nor on a device that is itself removed or isn\'t bound', () => {
    const f = family(); f.s.removeByIdentity('dadPhone', 'samPhone', 'dad', '0'); f.s.batch('dadPhone'); expect(f.owed(view(f.s), f.phone)).toBeNull();
    const g = family(); g.restored(); expect(g.owed(view(g.s), g.s.fx.devices.mumPhone.pubkey, g.mum.pubkey)).toBeNull(); expect([g.owed(view(g.s), g.phone), g.owed(view(g.s), laptop.pubkey)]).toEqual([null, null]);
  });
  it('a root from before the removal answers nothing, whoever named it, and one the removed device named doesn\'t either', () => {
    const f = family(); f.names('dadPhone', 'dad', SECOND, 2); f.names('mumPhone', 'sam', THIRD, 2); f.s.batch('mumPhone'); f.s.batch('dadPhone'); f.restored(); expect(f.owed()!.vaults).toEqual(ALL);
    // The removed one's third root stays the current one until another takes its place. The new phone hadn't read it when it named a second, but it had written that one's removal before, so its root is the current one
    // whatever the numbers (04 §6 "Which root notes count"), and nothing is owed.
    const g = family(), seen = view(g.s); g.names('dadPhone', 'sam', THIRD, 3); g.s.batch('dadPhone'); g.restored(); g.names(fresh, 'dad', SECOND, 2); g.names(fresh, 'ada', FOURTH, 2);
    const e = seen.ledger.record.vaults.find((v) => v.pubkey === g.s.fx.vaults.sam.owner)!, both = successorConfig(view(g.s), e, FOURTH, 2, '2026-01-02T00:00:00.000Z').req.content; ((both.set!['roots'] as Record<string, { current: boolean }>)[THIRD]!).current = true;
    expect(currentRootOf(view(g.s), e)).toBe(THIRD); expect(g.owed()!.vaults).toEqual(['sam']); g.s.fact(fresh, 'sam', 'keepers', both as never); expect(currentRootOf(view(g.s), e)).toBe(FOURTH); expect(g.owed()).toBeNull();
  });
  it('the removed device\'s root answers nothing either where only another device\'s copy of its note is here, which says whose it is', () => {
    for (const by of ['mumPhone', fresh] as const) {
      const f = family(), e = view(f.s).ledger.record.vaults.find((v) => v.pubkey === f.s.fx.vaults.sam.owner)!, own = f.names('dadPhone', 'sam', THIRD, 2); f.s.batch('dadPhone'); f.restored(); f.names(fresh, 'dad', SECOND, 2); f.names(fresh, 'ada', FOURTH, 2);
      const copy = (list: object) => f.s.fact(by, 'sam', 'keepers', { type: 'vault.config', item: e.vaultId, op: 'create', set: { vault: e.vaultId, roots: { [e.rootFp]: { current: false, n: 1 }, [THIRD]: { current: true, n: 2, ...list } }, tiers: {} } });
      copy({ by: [f.phone] }); const now = view(f.s, [own.id]); expect(currentRootOf(now, e)).toBe(THIRD); expect(f.owed(now)?.vaults).toEqual(['sam']); expect(f.owed()?.vaults).toEqual(['sam']);
    }
  });
  it('the other parent\'s root answers where it is later by its date too', () => {
    const f = family(), gone = f.restored(); f.names(fresh, 'dad', SECOND, 2); f.names(fresh, 'ada', FOURTH, 2); const hers = f.names('mumPhone', 'sam', THIRD, 2), at = (n: number) => withCreatedAt(view(f.s), { [gone.id]: 1_700_000_100, [hers.id]: n });
    expect(f.owed(at(1_700_000_099))!.vaults).toEqual(['sam']); expect(f.owed(at(1_700_000_100))).toBeNull();
    // Once this person's device has made its own, a later one by the other parent leaves nothing owed, whatever its date.
    f.names(fresh, 'sam', FOURTH, 3); f.names('mumPhone', 'sam', '8'.repeat(64), 4); expect(f.owed(at(1_700_000_099))).toBeNull();
  });
  it('a root whose note was left out since still answers: it is put back as it was', () => {
    const f = family(), gone = f.restored(), before = view(f.s); f.names(fresh, 'dad', SECOND, 2); f.names(fresh, 'ada', FOURTH, 2); f.names(fresh, 'sam', THIRD, 2); const e = before.ledger.record.vaults.find((v) => v.pubkey === f.s.fx.vaults.sam.owner)!;
    const hers = f.s.fact('mumPhone', 'sam', 'keepers', { type: 'vault.config', item: e.vaultId, op: 'create', set: { vault: e.vaultId, roots: { [e.rootFp]: { current: true, n: 1 } }, tiers: {} } });
    // Her note is dated before the removal, so it is no answer itself.
    const now = withCreatedAt(view(f.s), { [gone.id]: 1_700_000_100, [hers.id]: 1_700_000_050 }); expect(currentRootOf(now, e)).toBe(e.rootFp); expect(f.owed(now)).toBeNull();
  });
  it('the root the family\'s record had by then doesn\'t answer, though a first configuration has named it since', () => {
    const f = family(); f.s.fact('mumPhone', 'mum', 'family', familyFact(f.s.fx.recordEvents.at(-1)!).content); f.s.batch('mumPhone'); f.restored(); f.names(fresh, 'dad', SECOND, 2); f.names(fresh, 'ada', FOURTH, 2);
    const e = view(f.s).ledger.record.vaults.find((v) => v.pubkey === f.s.fx.vaults.sam.owner)!;
    // As a restored phone of an earlier version wrote it at once, and as an add-a-child that a new sign-in finishes does.
    f.s.fact(fresh, 'sam', 'keepers', { type: 'vault.config', item: e.vaultId, op: 'create', set: { vault: e.vaultId, roots: { [e.rootFp]: { current: true, n: 1 } }, tiers: {} } });
    expect(currentRootOf(view(f.s), e)).toBe(e.rootFp); expect(f.owed()?.vaults).toEqual(['sam']);
    f.names(fresh, 'sam', THIRD, 2); expect(f.owed()).toBeNull();
  });
  it('where the record had a root that nobody has by then: a vault given its next one first, during the restore, is owed no second, and one that still has the record\'s is owed its own', () => {
    const f = family(), last = JSON.parse(f.s.fx.recordEvents.at(-1)!.content) as { version: number; vaults: { pubkey: string }[] }, named = [f.dad.pubkey, f.s.fx.people.sam.pubkey];
    const event = f.s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ ...last, version: last.version + 1, vaults: last.vaults.map((v) => (named.includes(v.pubkey) ? { ...v, root_fp: SECOND, root_n: 2 } : v)) }) });
    f.s.fx.recordEvents.push(event); f.s.fx.records.push(parseFamilyRecord(event)!); f.s.fact('mumPhone', 'mum', 'family', familyFact(event).content); f.s.batch('mumPhone'); f.restored(); expect(f.owed()!.vaults).toEqual(ALL);
    f.names(fresh, 'dad', THIRD, 3); expect(f.owed()!.vaults).toEqual(['ada', 'sam']);
    // Noted since by a first configuration of the new phone's, the record's root still answers nothing.
    const e = view(f.s).ledger.record.vaults.find((v) => v.pubkey === f.s.fx.vaults.sam.owner)!; f.s.fact(fresh, 'sam', 'keepers', { type: 'vault.config', item: e.vaultId, op: 'create', set: { vault: e.vaultId, roots: { [SECOND]: { current: true, n: 2 } }, tiers: {} } });
    expect(currentRootOf(view(f.s), e)).toBe(SECOND); expect(f.owed()!.vaults).toEqual(['ada', 'sam']);
    f.names(fresh, 'sam', FOURTH, 3); f.names(fresh, 'ada', '8'.repeat(64), 2); expect(f.owed()).toBeNull();
  });
  it('one new root answers every removal before it, and a removal after it asks for the next', () => {
    const f = family({ laptop: true }); f.restored(); f.s.removeByIdentity(fresh, laptop, 'dad', '0'); f.s.batch(fresh); expect(f.owed()!.devices).toEqual([laptop.pubkey, f.phone]);
    for (const [who, fp] of [['dad', SECOND], ['sam', THIRD], ['ada', FOURTH]] as const) f.names(fresh, who, fp, 2); expect(f.owed()).toBeNull();
    // The laptop's own removal of it came first, and it is the laptop that asks here: a root between two removals answers only the first.
    const g = family({ laptop: true }); g.restored(); for (const [who, fp] of [['dad', SECOND], ['sam', THIRD], ['ada', FOURTH]] as const) g.names(fresh, who, fp, 2); g.s.batch(fresh);
    g.s.removeByIdentity(laptop, fresh, 'dad', currentCut(view(g.s), fresh.pubkey, g.dad.pubkey)); g.s.batch(laptop); expect(g.owed(view(g.s), laptop.pubkey)).toMatchObject({ devices: [fresh.pubkey], vaults: ALL, theirs: null });
  });
});

describe('whose turn it is', () => {
  it('another device of the person that removed it, and is in use, has the first go; when that was is read from its fact, or from the signature where the fact isn\'t here yet', () => {
    const f = family({ laptop: true }), gone = f.s.removeByIdentity(laptop, 'dadPhone', 'dad', currentCut(view(f.s), f.phone, f.dad.pubkey)); f.s.batch(laptop); f.s.selfBind(fresh);
    expect(f.owed(withCreatedAt(view(f.s), { [gone.id]: 1_700_000_500 }))).toEqual({ devices: [f.phone], vaults: ALL, theirs: 1_700_000_500 });
    const event = view(f.s).ledger.removals[0]!, ledger = buildLedger({ ...f.s.input(f.s.events.filter((e) => e.id !== gone.id)), removals: [event] });
    expect(f.owed({ ...view(f.s), ledger, model: buildModel(ledger) })).toEqual({ devices: [f.phone], vaults: ALL, theirs: event.event.created_at });
    // The laptop itself has made the removal, so there it is nobody else's turn.
    expect(f.owed(view(f.s), laptop.pubkey)!.theirs).toBeNull();
  });
  it('nobody else\'s where that device is gone too', () => {
    const f = family({ laptop: true }); f.s.removeByIdentity(laptop, 'dadPhone', 'dad', currentCut(view(f.s), f.phone, f.dad.pubkey)); f.s.batch(laptop); f.s.selfBind(fresh);
    f.s.removeByIdentity(fresh, laptop, 'dad', currentCut(view(f.s), laptop.pubkey, f.dad.pubkey)); f.s.batch(fresh); expect(f.owed()).toMatchObject({ devices: [laptop.pubkey, f.phone], theirs: null });
    // Removed by hand on the new phone, without the identity's word yet: gone all the same.
    const g = family({ laptop: true }); g.s.removeByIdentity(laptop, 'dadPhone', 'dad', currentCut(view(g.s), g.phone, g.dad.pubkey)); g.s.batch(laptop); g.s.selfBind(fresh); expect(g.owed()!.theirs).not.toBeNull();
    g.s.removeByDevice(fresh, laptop, currentCut(view(g.s), laptop.pubkey, g.dad.pubkey)); g.s.batch(fresh); expect(g.owed()).toMatchObject({ devices: [g.phone], theirs: null });
  });
});

describe('the wait for a configuration that can still turn up', () => {
  /** Seen by whether a first configuration of this device's own is written (tier-rotation.ts): the new roots wait by the same rule. */
  it('is the one a first configuration of this device\'s own waits by', async () => {
    const f = family(); f.restored(); f.s.removeByIdentity(fresh, 'samPhone', 'dad', '0'); f.s.batch(fresh); const snap = view(f.s), e = snap.ledger.record.vaults.find((v) => v.pubkey === f.s.fx.vaults.sam.owner)!, bound = snap.ledger.facts.get(snap.ledger.devices.get(fresh.pubkey)!.bindingFactId)!.createdAt;
    const shut = (by: string): Snapshot => ({ ...snap, ledger: { ...snap.ledger, unopened: (tier) => new Set(tier === e.tiers['keepers'] ? [by] : []) } });
    const parked: Snapshot = { ...snap, ledger: { ...snap.ledger, openedContent: new Map([...snap.ledger.openedContent, ['f'.repeat(64), { v: 1, l: '9', type: 'vault.config', item: e.vaultId, op: 'create' }]]) as never, status: new Map([...snap.ledger.status, ['f'.repeat(64), { kind: 'parked', reason: 'unknown-device' as const }]]) as never } };
    const mum = f.s.fx.devices.mumPhone.pubkey, waits: boolean[] = [];
    for (const [at, now] of [[snap, bound], [shut(mum), bound], [shut(f.phone), bound], [parked, bound], [parked, bound + 3599], [parked, bound + 3600]] as const) {
      const saveMany = vi.fn(async (_reqs: readonly { vaultOwner: string }[]) => ({ ok: false }));
      await rotateForRemovals({ person: f.dad.pubkey, writable: true, snapshot: () => at, holdsRoot: async () => true, writesUnderRoot: () => true, canReadEpoch: (tier: string) => tier === e.tiers['keepers'], epochStagingGeneration: () => 0, deliveredEpochs: async () => null, saveMany } as unknown as Fathom, { device: fresh.pubkey, now, read: true });
      const wrote = saveMany.mock.calls.some(([reqs]) => reqs[0]!.vaultOwner === e.pubkey); waits.push(!wrote); expect(mayBeKnownSoon(at, e, { device: fresh.pubkey, now, read: true })).toBe(!wrote);
    }
    expect(waits).toEqual([false, true, false, true, true, false]);
  });
});

describe('taking such a removal up', () => {
  /** Looks on the new phone, at `now`; what that answered, and the removal it wrote. */
  async function look(f: ReturnType<typeof family>, o: { snap?: Snapshot; now?: number; read?: boolean; listed?: false; mode?: 1; under?: true; me?: string } = {}) {
    const plain = o.snap ?? view(f.s), me = o.me ?? fresh.pubkey, last = plain.records.at(-1)!, record = { ...last, storage: { ...last.storage, mode: o.mode ?? 2 }, devices: { ...last.devices, [f.dad.pubkey]: o.listed === false ? [f.phone] : [me] } }, snap = { ...plain, records: [record] } as unknown as Snapshot;
    const keyStore = memoryKeyStore(), queued = vi.fn(); if (o.under) await writeSealedJson(keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: 'a'.repeat(64), confirmed: false, vaults: [], record: null, stay: [] });
    const host = { fathom: () => ({ snapshot: () => snap }), profile: { person: f.dad.pubkey }, device: { pubkey: me }, keyStore }, session = { withHost: (run: (h: unknown) => unknown) => run(host), addHostPending: queued, raiseKeysWaiting: () => undefined } as unknown as ProfileSession;
    const answered = await makeOwedRoots(session, { clock: { nowSeconds: () => o.now ?? 1_900_000_000 } as never, rng }, o.read ?? true), kept = await readDeviceRemoval(keyStore);
    return { answered, queued: queued.mock.calls.map(([id]) => id as string), kept };
  }
  const WAITS = { answered: false, queued: [] };
  it('goes on with the removal the person has said yes to, with no root chosen yet, and is done once nothing is owed', async () => {
    const f = family(); f.restored(); const cut = view(f.s).ledger.devices.get(f.phone)!.cut, got = await look(f); expect(got).toMatchObject({ answered: false, queued: [DEVICE_REMOVAL_FLOW], kept: { device: f.phone, confirmed: true, record: null, stay: [], cut } });
    expect(got.kept!.vaults).toHaveLength(3); expect(got.kept!.vaults.every((v) => v.fp === null && !v.locked && !v.configured && !v.hello)).toBe(true);
    for (const [who, fp] of [['dad', SECOND], ['sam', THIRD], ['ada', FOURTH]] as const) f.names(fresh, who, fp, 2); expect(await look(f)).toEqual({ answered: true, queued: [], kept: null });
  });
  it('waits until the newest record lists this device, with relays or without, and until the family has been read', async () => {
    const f = family(); f.restored(); expect(await look(f, { listed: false })).toMatchObject({ ...WAITS, kept: null }); expect(await look(f, { listed: false, mode: 1 })).toMatchObject({ ...WAITS, kept: null }); expect((await look(f, { mode: 1 })).queued).toEqual([DEVICE_REMOVAL_FLOW]); expect(await look(f, { read: false })).toMatchObject({ ...WAITS, kept: null });
  });
  it('waits until it can read a phone of every other guardian the family lists one of, however long that is', async () => {
    const f = family(); f.restored(); const plain = view(f.s), mum = f.s.fx.devices.mumPhone.pubkey;
    const unheard: Snapshot = { ...plain, ledger: { ...plain.ledger, devices: new Map([...plain.ledger.devices].filter(([d]) => d !== mum)) } }, gone: Snapshot = { ...plain, ledger: { ...plain.ledger, devices: new Map([...plain.ledger.devices].map(([d, b]) => [d, d === mum ? { ...b, cut: '0' } : b])) } };
    for (const snap of [unheard, gone]) expect(await look(f, { snap })).toMatchObject({ ...WAITS, kept: null });
    // Without relays nobody's keys come, so nothing waits for them; nor for a guardian the family lists no device of.
    expect((await look(f, { snap: unheard, mode: 1 })).queued).toEqual([DEVICE_REMOVAL_FLOW]);
    const without: Snapshot = { ...unheard, ledger: { ...unheard.ledger, record: { ...unheard.ledger.record, devices: { ...unheard.ledger.record.devices, [f.mum.pubkey]: [] } } } }; expect((await look(f, { snap: without })).queued).toEqual([DEVICE_REMOVAL_FLOW]);
  });
  it('waits for a removal that is under way, and leaves that one as it is', async () => {
    const f = family(); f.restored(); expect(await look(f, { under: true })).toMatchObject({ ...WAITS, kept: { device: 'a'.repeat(64), confirmed: false } });
  });
  it('waits an hour for another device of the person that made the removal, and no longer; a date ahead of the clock holds nothing up', async () => {
    const f = family({ laptop: true }), gone = f.s.removeByIdentity(laptop, 'dadPhone', 'dad', currentCut(view(f.s), f.phone, f.dad.pubkey)); f.s.batch(laptop); f.s.selfBind(fresh); const at = 1_800_000_000, snap = withCreatedAt(view(f.s), { [gone.id]: at });
    expect(await look(f, { snap, now: at + 3599 })).toMatchObject({ ...WAITS, kept: null }); expect((await look(f, { snap, now: at + 3600 })).queued).toEqual([DEVICE_REMOVAL_FLOW]); expect((await look(f, { snap, now: at - 1 })).queued).toEqual([DEVICE_REMOVAL_FLOW]);
  });
  it('waits for a configuration that can still turn up in one of those vaults, an hour from this device\'s binding at most', async () => {
    const f = family(); f.restored(); const plain = view(f.s), tier = plain.ledger.record.vaults.find((v) => v.pubkey === f.s.fx.vaults.ada.owner)!.tiers['keepers'], bound = plain.ledger.facts.get(plain.ledger.devices.get(fresh.pubkey)!.bindingFactId)!.createdAt;
    const snap: Snapshot = { ...plain, ledger: { ...plain.ledger, unopened: (t) => new Set(t === tier ? [f.s.fx.devices.mumPhone.pubkey] : []) } };
    expect(await look(f, { snap, now: bound + 3599 })).toMatchObject({ ...WAITS, kept: null }); expect((await look(f, { snap, now: bound + 3600 })).queued).toEqual([DEVICE_REMOVAL_FLOW]);
    // One that is here already is what the next root follows: there is nothing to wait for.
    const g = family(); g.names('mumPhone', 'ada', SECOND, 2); g.s.batch('mumPhone'); g.restored(); const has = view(g.s), its = has.ledger.record.vaults.find((v) => v.pubkey === g.s.fx.vaults.ada.owner)!.tiers['keepers'], when = has.ledger.facts.get(has.ledger.devices.get(fresh.pubkey)!.bindingFactId)!.createdAt;
    expect((await look(g, { snap: { ...has, ledger: { ...has.ledger, unopened: (t) => new Set(t === its ? [g.s.fx.devices.mumPhone.pubkey] : []) } }, now: when })).queued).toEqual([DEVICE_REMOVAL_FLOW]);
  });
  it('a device that isn\'t bound, or is itself removed, is never done and does nothing', async () => {
    const f = family(); f.restored(); expect(await look(f, { me: laptop.pubkey })).toMatchObject({ ...WAITS, kept: null }); expect(await look(f, { me: f.phone })).toMatchObject({ ...WAITS, kept: null });
  });
});
