import { describe, expect, it } from 'vitest';
import { itemKey } from '../core/model/context';
import type { VaultEntry } from '../core/family/record';
import type { Snapshot } from '../core/pipeline/rebuild';
import { successorConfig } from './device-removal';
import { vaultConfigFact } from './records';
import { judgeLostRoot, lostRoot } from '../core/keys/lost-root';
import { currentEpochOf, currentRootOf, pendingRotations, rootBack, rotateForRemovals, rotationConfig } from './tier-rotation';
import { scenario } from '../../../test/fixtures/scenario';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import type { VerifiedEvent } from '../core/events/event';
import { parseEpochId, rootFingerprint } from '../core/keys/vault';
import { captureSourceEpochMetadata } from '../core/sync/epoch-fanout-metadata';
import { newDeviceKey } from '../core/events/fact-event';
import { insecureSeededRng } from '../core/ports';

// A rotation moves a tier to the next epoch of the vault's CURRENT root (04 §6), chosen by the key ring's own rule (`currentRootFp`, 06 §6).

const owner = 'a'.repeat(64), vaultId = 'b'.repeat(32), own = 'c'.repeat(32), keepers = 'd'.repeat(32);
const record = '1'.repeat(64), left = '2'.repeat(64), right = '3'.repeat(64);
const entry = { pubkey: owner, vaultId, rootFp: record, rootN: 1, tiers: { own, keepers } } as unknown as VaultEntry;
function snap(roots: Record<string, unknown>, tiers: Record<string, unknown> = {}, vault = vaultId): Snapshot {
  const fields = { vault, roots, tiers }, fact = { id: 'f', author: '5'.repeat(64), vaultOwner: owner, l: '1', content: { type: 'vault.config', item: vaultId, op: 'create', set: fields } };
  return { model: { items: new Map([[itemKey(owner, vaultId, 'vault.config'), { result: { state: { tombstoned: false, fields, factIds: ['f'] }, refused: [] } }]]) },
    ledger: { facts: new Map([['f', fact]]), devices: new Map([[fact.author, { person: owner, cut: null, cuts: [] }]]), identityCuts: () => [], record: { devices: {} } } } as unknown as Snapshot;
}
const next = (s: Snapshot): string => rotationConfig(s, entry, ['own'])!.epochs[own]!;

describe('the root a rotation follows', () => {
  it('two successor notes tied at the highest n are no usable successor: the record\'s root stays, as the key ring decides', () => {
    expect(next(snap({ [left]: { current: true, n: 2 }, [right]: { current: true, n: 2 } }))).toBe(`e2-${record.slice(0, 8)}`);
    // The order the notes are listed in never decides it.
    expect(next(snap({ [right]: { current: true, n: 2 }, [left]: { current: true, n: 2 } }))).toBe(`e2-${record.slice(0, 8)}`);
  });

  it('a single successor with a higher n is the current root; one no higher than the record\'s root_n is not', () => {
    expect(next(snap({ [left]: { current: true, n: 2 } }))).toBe(`e2-${left.slice(0, 8)}`);
    expect(next(snap({ [left]: { current: true, n: 1 } }))).toBe(`e2-${record.slice(0, 8)}`);
    // A tie below a higher single note: the higher one wins.
    expect(next(snap({ [left]: { current: true, n: 2 }, [right]: { current: true, n: 2 }, ['4'.repeat(64)]: { current: true, n: 3 } }))).toBe(`e2-${'4'.repeat(8)}`);
  });
});

describe('which epoch numbers count (04 §1)', () => {
  const TOP = 999_999_999, id = (n: number): string => `e${n}-${record.slice(0, 8)}`;
  const listing = (numbers: readonly number[], vault = vaultId): Snapshot => snap({}, { [own]: { name: 'own', members: [owner], epochs: numbers.map((n) => ({ id: id(n), root_fp: record })) } }, vault);
  /** The epoch a tier with these numbers is written under, and the one it moves to. */
  const goes = (numbers: readonly number[]): [string, string] => [currentEpochOf(listing(numbers), entry, own), next(listing(numbers))];

  it.each([
    ['the highest number there is', [1, TOP], 1], ['the one before it', [1, 2, TOP - 1], 2], ['only such a one', [TOP], 1], ['two of them side by side', [1, TOP - 1, TOP], 1],
    ['one 1,002 above the last', [1, 2, 1004], 2],
  ] as const)('%s counts as none: the tier stays on the last that does and moves on from there', (_name, numbers, last) => {
    expect(goes(numbers)).toEqual([id(last), id(last + 1)]);
  });

  it.each([
    ['a number up to 1,000', [1, 1000], 1000], ['one exactly 1,000 above the last', [1, 1001], 1001], ['the one after that', [1, 1001, 1002], 1002], ['one 1,000 above a root\'s first, which every root has, listed or not', [1001], 1001], ['one with others missing below it', [7, 3], 7],
    ['no number at all', [], 1], ['three hundred in a row', Array.from({ length: 300 }, (_, i) => i + 1), 300],
  ] as const)('%s counts as before, in whatever order the list is', (_name, numbers, last) => {
    expect(goes(numbers)).toEqual([id(last), id(last + 1)]); expect(goes([...numbers].reverse())).toEqual([id(last), id(last + 1)]);
  });

  it('where the next number leads up to one that didn\'t count before, the tier goes past that one too', () => {
    expect(goes([1, 1002])).toEqual([id(1), id(1003)]); expect(goes([1002])).toEqual([id(1), id(1003)]);
    // Sam's removed phone can have the key of that one, so the last new epoch names it, and nothing more is owed.
    const f = family([1, 1002]); expect(f.settle([1, 1002])).toBe(1); expect(f.now()).toBe(f.e(1003));
    expect(f.list().map((x) => [x.id, x.removed])).toEqual([[f.e(1), undefined], [f.e(1002), undefined], [f.e(2), undefined], [f.e(1003), [f.phone]]]);
    const steps = family([1, ...Array.from({ length: 40 }, (_, i) => (i + 1) * 1001 + 1)]); expect(steps.settle([1])).toBe(1); expect(steps.now()).toBe(steps.e(40_042));
  });

  it('there is a next number whatever a configuration lists, up to the most that one can hold', () => {
    const ladder = [1, ...Array.from({ length: 2600 }, (_, i) => (i + 1) * 1000)]; expect(JSON.stringify(listing(ladder).ledger.facts.get('f')!.content).length).toBeGreaterThan(262_144);
    expect(goes(ladder)).toEqual([id(2_600_000), id(2_600_001)]); expect(parseEpochId(next(listing(ladder)))).toMatchObject({ n: 2_600_001 });
  });

  it('nothing is written where the next epoch couldn\'t be read back', () => {
    // A configuration that names another vault is none for anybody, so an epoch added to it changes nothing.
    expect(rotationConfig(listing([1], 'e'.repeat(32)), entry, ['own'])).toBeNull();
  });

  type S = ReturnType<typeof scenario>;
  const view = (s: S, events: readonly VerifiedEvent[] = s.events): Snapshot => { const ledger = buildLedger(s.input(events)); return { ledger, model: buildModel(ledger), records: s.fx.records } as unknown as Snapshot; };
  /** Sam's vault, whose configuration lists these epochs for his own tier, and Sam's phone, removed by Mum. Those above the range name the phone, as an earlier version left them, and those in `names`. */
  function family(numbers: readonly number[], names: Record<number, true> = {}, older?: string) {
    const s = scenario(); s.standardFamily(); const sam = s.fx.vaults.sam, tier = sam.tiers.own!, fp = rootFingerprint(sam.root), phone = s.fx.devices.samPhone.pubkey, e = (n: number): string => `e${n}-${fp.slice(0, 8)}`;
    s.fact('dadPhone', 'sam', 'keepers', { type: 'vault.config', item: sam.vaultId, op: 'create', set: { vault: sam.vaultId, roots: {}, tiers: { [tier]: { name: 'own', members: [sam.owner], epochs: [...(older ? [{ id: `e1-${older.slice(0, 8)}`, root_fp: older }] : []), ...numbers.map((n) => ({ id: e(n), root_fp: fp, ...(n > TOP || names[n] ? { removed: [phone] } : {}) }))] } } } } as never);
    s.batch('dadPhone'); s.removeByDevice('mumPhone', 'samPhone', '0'); s.batch('mumPhone');
    const at = (snapshot: Snapshot): VaultEntry => snapshot.ledger.record.vaults.find((v) => v.pubkey === sam.owner)!;
    const fields = (): Record<string, unknown> => view(s).model.items.get(itemKey(sam.owner, sam.vaultId, 'vault.config'))!.result.state!.fields as Record<string, unknown>;
    return { s, tier, phone, e, fields, now: () => currentEpochOf(view(s), at(view(s)), tier), list: () => ((fields()['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>)[tier]!).epochs,
      /** What Mum's phone writes until it owes nothing, at most six. `sent`: the numbers it had sent Sam's phone the keys of. */
      settle: (sent: readonly number[]): number => {
        for (let n = 0; n < 6; n++) {
          const snapshot = view(s), step = pendingRotations(snapshot, s.fx.people.mum.pubkey, () => true, (t, epoch, device) => t === tier && device === phone && sent.some((x) => e(x) === epoch)).find((x) => x.entry.pubkey === sam.owner);
          if (!step) return n; s.fact('mumPhone', 'sam', 'keepers', rotationConfig(snapshot, step.entry, step.tierNames, step.removed)!.req.content as never);
        }
        return 6;
      },
      metadata: () => captureSourceEpochMetadata(at(view(s)), fields(), () => undefined, 'own') };
  }

  it('one configuration answers the removal, though the removed phone had the odd epoch\'s key too, and that epoch stays listed', () => {
    const f = family([1, TOP]); expect(f.settle([1, TOP])).toBe(1);
    expect(f.now()).toBe(f.e(2)); expect(f.list().map((x) => [x.id, x.removed])).toEqual([[f.e(1), undefined], [f.e(TOP), undefined], [f.e(2), [f.phone]]]);
  });

  it('a removal named only on an epoch that doesn\'t count is answered anew', () => {
    const f = family([1, TOP], { [TOP]: true }); expect(f.settle([])).toBe(1); expect(f.now()).toBe(f.e(2)); expect(f.list().at(-1)).toMatchObject({ id: f.e(2), removed: [f.phone] });
  });

  it('a removal named below a missing number is answered anew: what stands above that wasn\'t made by moving on from there', () => {
    const f = family([1, 900], { 1: true }); expect(f.settle([])).toBe(1); expect(f.now()).toBe(f.e(901));
    const honest = family([1, 2, 3], { 2: true }); expect(honest.settle([])).toBe(0);
  });

  it('a family whose configuration already has numbers past the range gets on: what those answered is answered anew, and its keys can be sent again', () => {
    const f = family([1, TOP, TOP + 1, TOP + 1, TOP + 1]); expect(() => f.metadata()).toThrow('invalid-local-state');
    // No evidence of what was sent is left here.
    expect(f.settle([])).toBe(1); expect(f.now()).toBe(f.e(2)); expect(f.list().map((x) => x.id)).toEqual([f.e(1), f.e(TOP), f.e(2)]);
    expect(f.metadata()).toMatchObject({ epochs: [f.e(1), f.e(2), f.e(TOP)], removed: [f.phone] });
  });

  it('an older root\'s epochs in the list change nothing, whatever is missing below this root\'s', () => {
    const f = family([1001], { 1001: true }, 'c'.repeat(64)); expect(f.now()).toBe(f.e(1001)); expect(f.settle([])).toBe(0);
  });

  it('one configuration answers it where each next number leads up to another, though it doubles the list', () => {
    const f = family([1, ...Array.from({ length: 590 }, (_, i) => (i + 1) * 1001 + 1)]); expect(JSON.stringify(f.fields()).length).toBeGreaterThan(60_000);
    expect(f.settle([1])).toBe(1); expect(f.now()).toBe(f.e(590 * 1001 + 2)); expect(f.list().filter((x) => x.removed).map((x) => x.id)).toEqual([f.now()]); expect(JSON.stringify(f.fields()).length).toBeLessThan(140_000);
  });

  it('one configuration answers it too where the list climbs in steps of 1,000 as far as one that can be sent goes', () => {
    const f = family([1, ...Array.from({ length: 590 }, (_, i) => (i + 1) * 1000)]), size = JSON.stringify(f.fields()).length; expect(size).toBeGreaterThan(60_000);
    expect(f.settle([1, 590_000])).toBe(1); expect(f.now()).toBe(f.e(590_001)); expect(f.metadata().epochs).toContain(f.e(590_001));
  });

  it('two phones with the facts in another order choose the same epoch and the same next one', () => {
    const f = family([1, TOP]), { s } = f, sam = s.fx.vaults.sam, seen = view(s), at = seen.ledger.record.vaults.find((v) => v.pubkey === sam.owner)!;
    // Both parents' phones answer at once, and Dad's lists one more far above.
    const answer = rotationConfig(seen, at, ['own'], [f.phone])!.req.content as unknown as { set: { tiers: Record<string, { epochs: unknown[] }> } };
    s.fact('mumPhone', 'sam', 'keepers', structuredClone(answer) as never); answer.set.tiers[f.tier]!.epochs.unshift({ id: f.e(5000), root_fp: rootFingerprint(sam.root) }); s.fact('dadPhone', 'sam', 'keepers', answer as never);
    const says = (events: readonly VerifiedEvent[]) => { const v = view(s, events); return [currentEpochOf(v, at, f.tier), rotationConfig(v, at, ['own'])!.epochs[f.tier]]; };
    expect(says(s.events)).toEqual([f.e(2), f.e(3)]); expect(says([...s.events].reverse())).toEqual([f.e(2), f.e(3)]);
    expect(says([...s.events.slice(5), ...s.events.slice(0, 5)])).toEqual([f.e(2), f.e(3)]);
  });

  it.each([['can\'t be read back', 'e'.repeat(32), true], ['is too long to save', null, false]] as const)('a tier whose next configuration %s doesn\'t hold up the others', async (_name, vault, saves) => {
    const f = family([1]), { s } = f, { mum } = s.fx.vaults, saved: string[] = [];
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: mum.vaultId, op: 'create', set: { vault: vault ?? mum.vaultId, roots: {}, tiers: {} } } as never); let now = view(s);
    const phone = { person: mum.owner, writable: true, snapshot: () => now, epochStagingGeneration: () => 0, canReadEpoch: () => true, writesUnderRoot: () => true, holdsRoot: async () => true, deliveredEpochs: async () => Object.assign(new Map(), { stagingGeneration: 0 }),
      saveMany: async ([r]: { vaultOwner: string; tierName: string; content: unknown }[]) => { if (!saves && r!.vaultOwner === mum.owner) return { ok: false, reason: 'fact-too-large', size: 1, cap: 0 }; saved.push(r!.vaultOwner); s.fact('mumPhone', r!.vaultOwner === mum.owner ? 'mum' : 'sam', r!.tierName as never, r!.content as never); now = view(s); return { ok: true }; } };
    expect(await rotateForRemovals(phone as never)).toBe(1); expect(saved).toEqual([s.fx.vaults.sam.owner]);
  });
});

describe('two guardians rotating a child\'s tier at once (04 §6, M4 task 10)', () => {
  /** Mum removes Sam's phone and Dad removes Sam's tablet profile, each having seen only their own removal when they rotated Sam's `own` tier. */
  function concurrent() {
    const s = scenario(); s.standardFamily();
    const phone = s.fx.devices.samPhone.pubkey, tablet = s.fx.devices.tabletSam.pubkey, sam = s.fx.vaults.sam;
    const view = (events: readonly VerifiedEvent[]): Snapshot => { const ledger = buildLedger(s.input(events)); return { ledger, model: buildModel(ledger), records: [] } as unknown as Snapshot; };
    const base = s.events.length;
    s.removeByDevice('mumPhone', 'samPhone', '0'); s.batch('mumPhone');
    const mumSaw = view(s.events);
    const afterMum = s.events.length;
    s.removeByDevice('dadPhone', 'tabletSam', '0'); s.batch('dadPhone');
    const dadSaw = view([...s.events.slice(0, base), ...s.events.slice(afterMum)]);
    const entry = mumSaw.ledger.record.vaults.find((v) => v.pubkey === sam.owner)!;
    const mumStep = pendingRotations(mumSaw, s.fx.people.mum.pubkey, () => true).find((step) => step.entry.pubkey === sam.owner)!;
    const dadStep = pendingRotations(dadSaw, s.fx.people.dad.pubkey, () => true).find((step) => step.entry.pubkey === sam.owner)!;
    expect(mumStep.removed).toEqual([phone]);
    expect(dadStep.removed).toEqual([tablet]);
    const mumRot = rotationConfig(mumSaw, entry, mumStep.tierNames, mumStep.removed)!, dadRot = rotationConfig(dadSaw, entry, dadStep.tierNames, dadStep.removed)!;
    return { s, sam, entry, phone, tablet, view, mumRot, dadRot };
  }

  it('both name the same next epoch, whose key both derive alike from the root: one epoch id never carries two keys from one root', () => {
    const { sam, mumRot, dadRot } = concurrent();
    const epoch = mumRot.epochs[sam.tiers.own!]!;
    expect(dadRot.epochs[sam.tiers.own!]).toBe(epoch);
    expect(epoch).toBe(`e2-${rootFingerprint(sam.root).slice(0, 8)}`);
    // The new key is derived from the root (04 §1), so either guardian's device holds the same bytes; a different key under one epoch id (another root with the
    // same first 8 hex) is refused by the receiver's existing conflict rule (`key-conflict`, device-epoch-capsule).
    // Both name the same root too, so the derivation's inputs are the same.
    const named = (rot: typeof mumRot) => ((rot.req.content as unknown as { set: { tiers: Record<string, { epochs: { id: string; root_fp: string }[] }> } }).set.tiers)[sam.tiers.own!]!.epochs.at(-1)!.root_fp;
    expect(named(mumRot)).toBe(named(dadRot));
  });

  it('whichever config version wins, every guardian notices the removal it does not answer and rotates again, naming that device', () => {
    const { s, sam, entry, phone, tablet, view, mumRot, dadRot } = concurrent();
    // Both versions reach every device; the fold keeps one `tiers` version.
    s.fact('mumPhone', 'sam', 'keepers', mumRot.req.content as never); s.batch('mumPhone');
    s.fact('dadPhone', 'sam', 'keepers', dadRot.req.content as never); s.batch('dadPhone');
    const both = view(s.events);
    const tiers = both.model.items.get(itemKey(sam.owner, sam.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>;
    const answered = tiers[sam.tiers.own!]!.epochs.flatMap((e) => e.removed ?? []);
    expect(answered.length).toBe(1);
    const loser = answered[0] === phone ? tablet : phone;
    for (const guardian of [s.fx.people.mum.pubkey, s.fx.people.dad.pubkey]) {
      const step = pendingRotations(both, guardian, () => true).find((value) => value.entry.pubkey === sam.owner)!;
      expect(step.removed).toEqual([loser]);
      const again = rotationConfig(both, entry, step.tierNames, step.removed)!;
      const fp8 = rootFingerprint(sam.root).slice(0, 8);
      expect(again.epochs[sam.tiers.own!]).toBe(`e3-${fp8}`);
      const listed = ((again.req.content as unknown as { set: { tiers: Record<string, { epochs: { id: string; removed?: string[] }[] }> } }).set.tiers)[sam.tiers.own!]!.epochs;
      expect(listed.at(-1)).toEqual({ id: `e3-${fp8}`, root_fp: rootFingerprint(sam.root), removed: [loser] });
    }
  });

  it('a guardian whose version lost, after it had delivered that epoch to a device the winning version names, rotates again naming it; the other guardian does not', () => {
    const s = scenario(); s.standardFamily();
    const phone = s.fx.devices.samPhone.pubkey, tablet = s.fx.devices.tabletSam.pubkey, sam = s.fx.vaults.sam, own = sam.tiers.own!;
    const view = (events: readonly VerifiedEvent[]): Snapshot => { const ledger = buildLedger(s.input(events)); return { ledger, model: buildModel(ledger), records: [] } as unknown as Snapshot; };
    s.removeByDevice('mumPhone', 'samPhone', '0'); s.batch('mumPhone');
    const mumSaw = view(s.events);
    // Dad has seen Mum's removal and removes the tablet too, before seeing any rotation.
    s.removeByDevice('dadPhone', 'tabletSam', '0'); s.batch('dadPhone');
    const dadSaw = view(s.events);
    const entry = mumSaw.ledger.record.vaults.find((v) => v.pubkey === sam.owner)!;
    const step = (snap: Snapshot, guardian: string, sent?: (tier: string, epoch: string, device: string) => boolean) =>
      pendingRotations(snap, guardian, () => true, sent).find((value) => value.entry.pubkey === sam.owner);
    const mumStep = step(mumSaw, s.fx.people.mum.pubkey)!, dadStep = step(dadSaw, s.fx.people.dad.pubkey)!;
    expect(mumStep.removed).toEqual([phone]);
    expect(dadStep.removed).toEqual([phone, tablet].sort());
    const mumRot = rotationConfig(mumSaw, entry, mumStep.tierNames, mumStep.removed)!, dadRot = rotationConfig(dadSaw, entry, dadStep.tierNames, dadStep.removed)!;
    const fp8 = rootFingerprint(sam.root).slice(0, 8);
    // Mum's device delivered her e2 (one key with Dad's e2: same root, epoch and tier) to the tablet before Dad's removal reached it (its staging evidence).
    const mumSent = (tier: string, epoch: string, device: string) => tier === own && epoch === `e2-${fp8}` && device === tablet;
    expect(mumSent(own, mumRot.epochs[own]!, tablet)).toBe(true);
    // Both versions reach everyone; Dad's, the later, wins the fold.
    s.fact('mumPhone', 'sam', 'keepers', mumRot.req.content as never); s.batch('mumPhone');
    s.fact('dadPhone', 'sam', 'keepers', dadRot.req.content as never); s.batch('dadPhone');
    const both = view(s.events);
    const tiers = both.model.items.get(itemKey(sam.owner, sam.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>;
    expect(tiers[own]!.epochs.at(-1)).toMatchObject({ id: `e2-${fp8}`, removed: [phone, tablet].sort() });
    // Every removal is answered, so without its own evidence no guardian owes anything for Sam's `own` tier; yet the tablet holds e2.
    expect(step(both, s.fx.people.mum.pubkey)).toBeUndefined();
    expect(step(both, s.fx.people.dad.pubkey)).toBeUndefined();
    // Mum's device, by its evidence, owes e3 naming the tablet; Dad's (which never delivered e2 to it) does not.
    const again = step(both, s.fx.people.mum.pubkey, mumSent)!;
    expect(again.removed).toEqual([tablet]);
    const listed = ((rotationConfig(both, entry, again.tierNames, again.removed)!.req.content as unknown as { set: { tiers: Record<string, { epochs: { id: string; removed?: string[] }[] }> } }).set.tiers)[own]!.epochs;
    expect(listed.at(-1)).toEqual({ id: `e3-${fp8}`, root_fp: rootFingerprint(sam.root), removed: [tablet] });
    expect(step(both, s.fx.people.dad.pubkey, () => false)).toBeUndefined();
    // Evidence of an epoch that is no longer current owes nothing (e1 went to every device before any rotation).
    expect(step(both, s.fx.people.mum.pubkey, (tier, epoch) => tier === own && epoch === `e1-${fp8}`)).toBeUndefined();
  });
});


describe('another adult\'s device removed (04 §6 "every tier", M4 task 11c)', () => {
  const laptop = newDeviceKey(insecureSeededRng('adult-rotation-mum-laptop'));
  const dadTablet = newDeviceKey(insecureSeededRng('adult-rotation-dad-tablet'));
  const view = (s: ReturnType<typeof scenario>, events: readonly VerifiedEvent[] = s.events): Snapshot => {
    const ledger = buildLedger(s.input(events)); return { ledger, model: buildModel(ledger), records: [] } as unknown as Snapshot;
  };
  /** Mum and Dad, each with a second device; Mum's phone removes her laptop at cut 0 (`batched`: the removal in effect). */
  function family(batched = true) {
    const s = scenario({ laptop: { key: laptop, owner: 'mum' }, dadTablet: { key: dadTablet, owner: 'dad' } }); s.standardFamily();
    // A person's second device is bound by their first (02 §2: the record lists the first, so neither self-binds).
    s.bindChild('mumPhone', laptop); s.batch('mumPhone'); s.bindChild('dadPhone', dadTablet); s.batch('dadPhone');
    s.removeByDevice('mumPhone', laptop, '0');
    if (batched) s.batch('mumPhone');
    return s;
  }
  const lastEpoch = (rot: NonNullable<ReturnType<typeof rotationConfig>>, tier: string) =>
    ((rot.req.content as unknown as { set: { tiers: Record<string, { epochs: { id: string; root_fp: string; removed?: string[] }[] }> } }).set.tiers)[tier]!.epochs.at(-1);

  it('Dad\'s device owes his family tier\'s next epoch naming Mum\'s removed laptop; Mum owes nothing for her own device (her re-root covers it)', () => {
    const s = family(), snap = view(s), dad = s.fx.vaults.dad, fp = rootFingerprint(dad.root);
    expect(snap.ledger.devices.get(laptop.pubkey)!.cut).not.toBeNull();
    const steps = pendingRotations(snap, s.fx.people.dad.pubkey, () => true);
    expect(steps.map((step) => [step.entry.pubkey, step.tierNames, step.removed])).toEqual([[dad.owner, ['family'], [laptop.pubkey]]]);
    const rot = rotationConfig(snap, steps[0]!.entry, steps[0]!.tierNames, steps[0]!.removed)!;
    expect(rot.req).toMatchObject({ vaultOwner: dad.owner, tierName: 'private' });
    expect(rot.epochs).toEqual({ [dad.tiers.family!]: `e2-${fp.slice(0, 8)}` });
    expect(lastEpoch(rot, dad.tiers.family!)).toEqual({ id: `e2-${fp.slice(0, 8)}`, root_fp: fp, removed: [laptop.pubkey] });
    // Mum's own device removal is her re-root's (04 §6 step 4): nothing owed on her side, and never a tier of Dad's vault or of a child's.
    expect(pendingRotations(snap, s.fx.people.mum.pubkey, () => true)).toEqual([]);
    // A device that does not hold Dad's current root owes nothing (only that vault's root holders rotate it).
    expect(pendingRotations(snap, s.fx.people.dad.pubkey, () => false)).toEqual([]);
  });

  it('once the rotation naming the laptop is accepted, nothing more is owed', () => {
    const s = family(), snap = view(s), step = pendingRotations(snap, s.fx.people.dad.pubkey, () => true)[0]!;
    s.fact('dadPhone', 'dad', 'private', rotationConfig(snap, step.entry, step.tierNames, step.removed)!.req.content as never); s.batch('dadPhone');
    expect(pendingRotations(view(s), s.fx.people.dad.pubkey, () => true)).toEqual([]);
  });

  it('a pending removal (not yet batched) and a void one (rule 5) owe nothing', () => {
    const pending = family(false);
    expect(pendingRotations(view(pending), pending.fx.people.dad.pubkey, () => true)).toEqual([]);
    // Mum's phone removing itself at cut 0 would drop the bindings it made (Sam's phone): rule 5 voids it, so the phone is never cut.
    const s = scenario(); s.standardFamily();
    s.removeByDevice('mumPhone', 'mumPhone', '0'); s.batch('mumPhone');
    const snap = view(s);
    expect(snap.ledger.devices.get(s.fx.devices.mumPhone.pubkey)!.cut).toBeNull();
    expect(pendingRotations(snap, s.fx.people.dad.pubkey, () => true)).toEqual([]);
  });

  /** Dad's two audience tiers: one whose frozen config lists Mum, and one registered before Mum was in it (Sam only). `removeSam`: Dad's phone also removed Sam's phone. */
  function audiences(removeSam = false) {
    const s = family(), dad = s.fx.vaults.dad, withMum = 'a1'.repeat(16), without = 'a2'.repeat(16), fp = rootFingerprint(dad.root);
    if (removeSam) { s.removeByDevice('dadPhone', 'samPhone', '0'); s.batch('dadPhone'); }
    const first = [{ id: `e1-${fp.slice(0, 8)}`, root_fp: fp }];
    s.fact('dadPhone', 'dad', 'private', { type: 'vault.config', item: dad.vaultId, op: 'create', set: { vault: dad.vaultId, roots: {}, tiers: {
      [withMum]: { name: `a:${withMum}`, members: [dad.owner, s.fx.people.mum.pubkey], epochs: first },
      [without]: { name: `a:${without}`, members: [dad.owner, s.fx.people.sam.pubkey], epochs: first } } } });
    s.batch('dadPhone');
    const base = view(s), record = base.ledger.record;
    const vaults = record.vaults.map((v) => v.pubkey === dad.owner ? { ...v, tiers: { ...v.tiers, [`a:${withMum}`]: withMum, [`a:${without}`]: without } } : v);
    const snap = { ...base, ledger: { ...base.ledger, record: { ...record, vaults } } } as unknown as Snapshot;
    return { s, dad, withMum, without, snap };
  }

  it('rotates every one of Dad\'s audience tiers for Mum\'s removed device, one whose config omits her too (Ruling 6: guardians from the record); never a child\'s own tier', () => {
    const { s, dad, withMum, without, snap } = audiences();
    const steps = pendingRotations(snap, s.fx.people.dad.pubkey, () => true);
    expect(steps.map((step) => [step.tierNames, step.removed])).toEqual([[['family'], [laptop.pubkey]], [[`a:${withMum}`], [laptop.pubkey]], [[`a:${without}`], [laptop.pubkey]]]);
    expect(steps.every((step) => step.entry.pubkey === dad.owner)).toBe(true);
  });

  /** `audiences()` with a free-text tier `Swimming club` in Dad's record entry; `registered`: Dad's config also holds it as that audience, with its members. */
  function freeText(registered: boolean) {
    const w = audiences(), { s, dad, snap } = w, free = 'a3'.repeat(16), fp = rootFingerprint(dad.root);
    const record = snap.ledger.record;
    const vaults = record.vaults.map((v) => v.pubkey === dad.owner ? { ...v, tiers: { ...v.tiers, 'Swimming club': free } } : v);
    let model = snap.model;
    if (registered) {
      const key = itemKey(dad.owner, dad.vaultId, 'vault.config'), item = model.items.get(key)!, state = item.result.state!;
      const tiers = { ...(state.fields['tiers'] as Record<string, unknown>), [free]: { name: 'Swimming club', members: [dad.owner, s.fx.people.mum.pubkey], epochs: [{ id: `e1-${fp.slice(0, 8)}`, root_fp: fp }] } };
      const items = new Map(model.items); items.set(key, { ...item, result: { ...item.result, state: { ...state, fields: { ...state.fields, tiers } } } });
      model = { ...model, items };
    }
    const edited = { ...snap, model, ledger: { ...snap.ledger, record: { ...record, vaults } } } as unknown as Snapshot;
    return { ...w, free, edited, entry: vaults.find((v) => v.pubkey === dad.owner)! };
  }

  it('a free-text record tier name the vault\'s own config does not hold as that audience gets no rotation, and no config entry is made for it (U10)', () => {
    const { s, withMum, without, edited, entry, free } = freeText(false);
    const steps = pendingRotations(edited, s.fx.people.dad.pubkey, () => true);
    expect(steps.map((step) => step.tierNames[0]).sort()).toEqual(['family', `a:${withMum}`, `a:${without}`].sort());
    expect(rotationConfig(edited, entry, ['Swimming club'], [laptop.pubkey])).toBeNull();
    // Rotated with the registered tiers, it is still left out of the config.
    const change = rotationConfig(edited, entry, ['family', 'Swimming club'], [laptop.pubkey])!;
    expect(Object.keys(change.epochs)).toEqual([entry.tiers['family']]);
    expect(Object.hasOwn(change.req.content.set!['tiers'] as Record<string, unknown>, free)).toBe(false);
  });

  it('an audience tier is any non-fixed record tier name, not only an `a:` one: a free-text name the config registers is rotated too (F1)', () => {
    const { s, withMum, without, edited, entry, free } = freeText(true);
    const steps = pendingRotations(edited, s.fx.people.dad.pubkey, () => true);
    expect(steps.map((step) => step.tierNames[0]).sort()).toEqual(['Swimming club', 'family', `a:${withMum}`, `a:${without}`].sort());
    expect(steps.find((step) => step.tierNames[0] === 'Swimming club')!.removed).toEqual([laptop.pubkey]);
    expect(rotationConfig(edited, entry, ['Swimming club'], [laptop.pubkey])!.epochs[free]).toMatch(/^e2-/);
  });

  it('for a child\'s removed device, rotates only the audience tiers whose config lists that child', () => {
    const { s, without, snap } = audiences(true), phone = s.fx.devices.samPhone.pubkey;
    const steps = pendingRotations(snap, s.fx.people.dad.pubkey, () => true).filter((step) => step.tierNames[0]!.startsWith('a:'));
    expect(steps.map((step) => [step.tierNames, step.removed.includes(phone)])).toEqual([[[`a:${'a1'.repeat(16)}`], false], [[`a:${without}`], true]]);
  });

  it('a child\'s removed device and another adult\'s are both named on the family tier; the child\'s own tier names only the child\'s', () => {
    const s = family();
    s.removeByDevice('dadPhone', 'samPhone', '0'); s.batch('dadPhone');
    const snap = view(s), dad = s.fx.vaults.dad, sam = s.fx.vaults.sam;
    const steps = pendingRotations(snap, s.fx.people.dad.pubkey, () => true);
    expect(steps.map((step) => [step.entry.pubkey, step.tierNames, step.removed])).toEqual([
      [dad.owner, ['family'], [laptop.pubkey, s.fx.devices.samPhone.pubkey].sort()],
      [sam.owner, ['own'], [s.fx.devices.samPhone.pubkey]],
    ]);
    // Mum owes her own family tier for Sam's phone only (her laptop is her re-root's), and Sam's own tier.
    expect(pendingRotations(snap, s.fx.people.mum.pubkey, () => true).map((step) => [step.entry.pubkey, step.removed])).toEqual([
      [s.fx.vaults.mum.owner, [s.fx.devices.samPhone.pubkey]], [sam.owner, [s.fx.devices.samPhone.pubkey]],
    ]);
  });

  it('two of Dad\'s devices rotating at once converge: one epoch id, one key; the removal the winning version does not answer is rotated again', () => {
    const s = family(false), dad = s.fx.vaults.dad, fp8 = rootFingerprint(dad.root).slice(0, 8);
    // Dad's phone sees the laptop's removal take effect, not yet Dad's own removal of Sam's phone; Dad's tablet sees Sam's phone removed, the laptop's still pending.
    const base = s.events.length;
    s.batch('mumPhone');
    const phoneSaw = view(s), afterMum = s.events.length;
    s.removeByDevice('dadPhone', 'samPhone', '0'); s.batch('dadPhone');
    const tabletSaw = view(s, [...s.events.slice(0, base), ...s.events.slice(afterMum)]);
    expect(tabletSaw.ledger.devices.get(laptop.pubkey)!.cut).toBeNull();
    const entry = phoneSaw.ledger.record.vaults.find((v) => v.pubkey === dad.owner)!;
    const phoneStep = pendingRotations(phoneSaw, s.fx.people.dad.pubkey, () => true)[0]!;
    const tabletStep = pendingRotations(tabletSaw, s.fx.people.dad.pubkey, () => true).find((step) => step.entry.pubkey === dad.owner)!;
    expect(phoneStep.removed).toEqual([laptop.pubkey]);
    expect(tabletStep.removed).toEqual([s.fx.devices.samPhone.pubkey]);
    const phoneRot = rotationConfig(phoneSaw, entry, phoneStep.tierNames, phoneStep.removed)!, tabletRot = rotationConfig(tabletSaw, entry, tabletStep.tierNames, tabletStep.removed)!;
    expect(phoneRot.epochs[dad.tiers.family!]).toBe(`e2-${fp8}`);
    expect(tabletRot.epochs[dad.tiers.family!]).toBe(`e2-${fp8}`);
    // Both versions reach every device; the fold keeps one, and the other removal is owed again, on the next epoch.
    s.fact('dadPhone', 'dad', 'private', phoneRot.req.content as never); s.batch('dadPhone');
    s.fact(dadTablet, 'dad', 'private', tabletRot.req.content as never); s.batch(dadTablet);
    const folded = view(s);
    const tiers = folded.model.items.get(itemKey(dad.owner, dad.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { epochs: { id: string; removed?: string[] }[] }>;
    const answered = tiers[dad.tiers.family!]!.epochs.flatMap((e) => e.removed ?? []);
    expect(answered).toHaveLength(1);
    const loser = answered[0] === laptop.pubkey ? s.fx.devices.samPhone.pubkey : laptop.pubkey;
    const again = pendingRotations(folded, s.fx.people.dad.pubkey, () => true).find((step) => step.entry.pubkey === dad.owner)!;
    expect(again.removed).toEqual([loser]);
    expect(lastEpoch(rotationConfig(folded, entry, again.tierNames, again.removed)!, dad.tiers.family!)).toEqual({ id: `e3-${fp8}`, root_fp: rootFingerprint(dad.root), removed: [loser] });
  });

  it('a device of Dad\'s that delivered the current epoch to Mum\'s laptop after a rotation answered it rotates again, naming it; another of his devices does not', () => {
    const s = family(), dad = s.fx.vaults.dad, fp8 = rootFingerprint(dad.root).slice(0, 8), snap0 = view(s);
    const step = pendingRotations(snap0, s.fx.people.dad.pubkey, () => true)[0]!;
    s.fact('dadPhone', 'dad', 'private', rotationConfig(snap0, step.entry, step.tierNames, step.removed)!.req.content as never); s.batch('dadPhone');
    const snap = view(s);
    expect(pendingRotations(snap, s.fx.people.dad.pubkey, () => true)).toEqual([]);
    const sent = (tier: string, epoch: string, device: string) => tier === dad.tiers.family! && epoch === `e2-${fp8}` && device === laptop.pubkey;
    expect(pendingRotations(snap, s.fx.people.dad.pubkey, () => true, sent).map((value) => [value.tierNames, value.removed])).toEqual([[['family'], [laptop.pubkey]]]);
    // Evidence of an epoch no longer current owes nothing.
    expect(pendingRotations(snap, s.fx.people.dad.pubkey, () => true, (tier, epoch) => tier === dad.tiers.family! && epoch === `e1-${fp8}`)).toEqual([]);
  });
});


describe('an answer written before what the lost phone wrote last can be counted (04 §6)', () => {
  const laptop = newDeviceKey(insecureSeededRng('late-batch dad laptop')), next = newDeviceKey(insecureSeededRng('late-batch dad new phone'));
  const NEW_ROOT = rootFingerprint('5e'.repeat(32));
  type S = ReturnType<typeof scenario>;
  const view = (s: S, events: readonly VerifiedEvent[] = s.events): Snapshot => { const ledger = buildLedger(s.input(events)); return { ledger, model: buildModel(ledger), records: s.fx.records } as unknown as Snapshot; };
  const samOf = (s: S, snap: Snapshot): VaultEntry => snap.ledger.record.vaults.find((v) => v.pubkey === s.fx.vaults.sam.owner)!;
  const owedFor = (s: S, snap: Snapshot, guardian: 'mum' | 'dad') => pendingRotations(snap, s.fx.people[guardian].pubkey, () => true).find((step) => step.entry.pubkey === s.fx.vaults.sam.owner);
  /** The guardian's phone answers what it owes for Sam's vault on what it can count, and a batch covers it. */
  const answers = (s: S, by: 'mumPhone' | 'dadPhone', snap: Snapshot): void => {
    const step = owedFor(s, snap, by === 'mumPhone' ? 'mum' : 'dad')!;
    s.fact(by, 'sam', 'keepers', rotationConfig(snap, step.entry, step.tierNames, step.removed)!.req.content as never);
  };
  /** Mum's phone made Sam's vault its configuration; Dad has a phone and a laptop, and the phone he restores on later. */
  function family() {
    const s = scenario({ laptop: { key: laptop, owner: 'dad' }, next: { key: next, owner: 'dad' } }); s.standardFamily();
    s.bindChild('dadPhone', laptop); s.bindChild('dadPhone', next); s.batch('dadPhone');
    const at = samOf(s, view(s)), guardians = [s.fx.people.mum.pubkey, s.fx.people.dad.pubkey];
    s.fact('mumPhone', 'sam', 'keepers', vaultConfigFact(at, { own: [at.pubkey, ...guardians], keepers: guardians }, at.rootFp, '2026-01-01T00:00:00.000Z').content as never); s.batch('mumPhone');
    return s;
  }
  /** Dad's phone gives Sam's vault a new root, as after his laptop is removed. */
  const newRoot = (s: S): void => { const snap = view(s); s.fact('dadPhone', 'sam', 'keepers', successorConfig(snap, samOf(s, snap), NEW_ROOT, 2, '2026-01-02T00:00:00.000Z').req.content as never); };
  /** Dad restores: his new phone signs a last batch over what the lost one left, and the removal that names it. What a phone counts that has read all of it but that batch. */
  const lostAndClosed = (s: S): Snapshot => {
    const { fact, cut } = s.closeBy(next, 'dadPhone'); s.removeByIdentity(next, 'dadPhone', 'dad', cut); s.batch(next);
    return view(s, s.events.filter((e) => e.id !== fact.id));
  };

  it('what the lost phone had answered itself: one more answer at most, and then nobody owes anything', () => {
    const s = family(), phone = s.fx.devices.samPhone.pubkey, own = s.fx.vaults.sam.tiers.own!;
    s.removeByIdentity('dadPhone', 'samPhone', 'dad', '0'); answers(s, 'dadPhone', view(s));
    const early = lostAndClosed(s);
    expect(owedFor(s, early, 'mum')?.removed).toEqual([phone]);
    answers(s, 'mumPhone', early); s.batch('mumPhone');
    const both = view(s);
    expect([owedFor(s, both, 'mum'), owedFor(s, both, 'dad')]).toEqual([undefined, undefined]);
    expect(currentEpochOf(both, samOf(s, both), own)).toBe(`e2-${s.fx.records.at(-1)!.vaults.find((v) => v.pubkey === s.fx.vaults.sam.owner)!.rootFp.slice(0, 8)}`);
  });

  it('a newer root the lost phone had named stays the current one, and Sam\'s removed phone, which had that root\'s first key, doesn\'t read on', () => {
    const s = family(), phone = s.fx.devices.samPhone.pubkey, own = s.fx.vaults.sam.tiers.own!;
    newRoot(s); // Sam's phone, still in use, gets this root's first key
    s.removeByIdentity('dadPhone', 'samPhone', 'dad', '0'); answers(s, 'dadPhone', view(s));
    expect(currentEpochOf(view(s), samOf(s, view(s)), own)).toBe(`e2-${NEW_ROOT.slice(0, 8)}`);
    const early = lostAndClosed(s);
    expect(currentRootOf(early, samOf(s, early))).not.toBe(NEW_ROOT);
    answers(s, 'mumPhone', early); s.batch('mumPhone');
    const both = view(s);
    expect(currentRootOf(both, samOf(s, both))).toBe(NEW_ROOT);
    // Her answer names the phone on the root from before, which says nothing of the keys of this one: it is owed again.
    expect(currentEpochOf(both, samOf(s, both), own)).toBe(`e1-${NEW_ROOT.slice(0, 8)}`);
    expect([owedFor(s, both, 'mum')?.removed, owedFor(s, both, 'dad')?.removed]).toEqual([[phone], [phone]]);
    answers(s, 'mumPhone', both); const after = view(s);
    expect(currentEpochOf(after, samOf(s, after), own)).toBe(`e2-${NEW_ROOT.slice(0, 8)}`);
    expect([owedFor(s, after, 'mum'), owedFor(s, after, 'dad')]).toEqual([undefined, undefined]);
  });

  it('a removal answered before the vault got its newer root is not answered again: that root\'s keys never went to the device', () => {
    const s = family(); s.removeByIdentity('dadPhone', 'samPhone', 'dad', '0'); answers(s, 'dadPhone', view(s)); newRoot(s);
    expect([owedFor(s, view(s), 'mum'), owedFor(s, view(s), 'dad')]).toEqual([undefined, undefined]);
  });
});

describe('the note of a root that a later configuration leaves out (04 §6)', () => {
  const laptop = newDeviceKey(insecureSeededRng('lost note dad laptop'));
  const [SECOND, THIRD] = [rootFingerprint('5e'.repeat(32)), rootFingerprint('6e'.repeat(32))], day = (n: number): string => `2026-01-0${n}T00:00:00.000Z`;
  type S = ReturnType<typeof scenario>;
  const view = (s: S, without: readonly string[] = []): Snapshot => { const ledger = buildLedger(s.input(s.events.filter((e) => !without.includes(e.id)))); return { ledger, model: buildModel(ledger), records: s.fx.records } as unknown as Snapshot; };
  const samOf = (s: S, snap: Snapshot): VaultEntry => snap.ledger.record.vaults.find((v) => v.pubkey === s.fx.vaults.sam.owner)!;
  const owes = (s: S, snap: Snapshot) => [rootBack(snap, samOf(s, snap)), ...(['mum', 'dad'] as const).map((g) => pendingRotations(snap, s.fx.people[g].pubkey, () => true).find((x) => x.entry.pubkey === s.fx.vaults.sam.owner))];
  const names = (s: S, by: 'mumPhone' | 'dadPhone' | typeof laptop, fp: string, n: number, snap = view(s)) => s.fact(by, 'sam', 'keepers', successorConfig(snap, samOf(s, snap), fp, n, day(n)).req.content as never);
  /** Dad's phone (or `by`) names Sam's second root. Mum's phone doesn't count that yet when it answers for Sam's removed phone, with the first configuration of its own. */
  function lost(o: { by?: 'dadPhone' | typeof laptop } = {}) {
    const s = scenario({ laptop: { key: laptop, owner: 'dad' } }); s.standardFamily(); s.bindChild('dadPhone', laptop); s.batch('dadPhone');
    const his = names(s, o.by ?? 'dadPhone', SECOND, 2), last = s.batch(o.by ?? 'dadPhone'), cut = `${o.by ? 1 : 3}:${(view(s).ledger.facts.get(last.id)!.content.set!['batch'] as { id: string }).id}`;
    s.removeByDevice('mumPhone', 'samPhone', '0'); s.batch('mumPhone');
    const early = view(s, [his.id]), step = pendingRotations(early, s.fx.people.mum.pubkey, () => true).find((x) => x.entry.pubkey === s.fx.vaults.sam.owner)!;
    s.fact('mumPhone', 'sam', 'keepers', rotationConfig(early, step.entry, step.tierNames, step.removed)!.req.content as never); s.batch('mumPhone');
    return { s, cut, own: s.fx.vaults.sam.tiers.own!, phone: s.fx.devices.samPhone.pubkey };
  }
  const written = (s: S, by: 'mumPhone' | 'dadPhone', snap: Snapshot) => s.fact(by, 'sam', 'keepers', rootBack(snap, samOf(s, snap))!.req.content as never);

  it('is written back by whoever counts both, with all that either says, and then nobody owes anything', () => {
    const { s, own, phone } = lost(), both = view(s), entry = samOf(s, both);
    expect(currentRootOf(both, entry)).toBe(entry.rootFp); // what the later one alone comes to
    expect(lostRoot(both, entry)).toEqual({ fp: SECOND, n: 2 });
    written(s, 'mumPhone', both); const after = view(s), fields = after.model.items.get(itemKey(entry.pubkey, entry.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, unknown>; tiers: Record<string, { epochs: { id: string; removed?: string[] }[] }> };
    expect(currentRootOf(after, entry)).toBe(SECOND);
    expect(fields.roots).toEqual({ [entry.rootFp]: { current: false, n: 1 }, [SECOND]: { created: day(2), current: true, n: 2, by: [s.fx.devices.dadPhone.pubkey] } });
    // Sam's removed phone was named on the first root only, and can have the second one's first key: the tier has moved on for it.
    const [a, b] = [entry.rootFp.slice(0, 8), SECOND.slice(0, 8)];
    expect(fields.tiers[own]!.epochs.map((e) => [e.id, e.removed ?? []]).sort()).toEqual([[`e1-${a}`, []], [`e1-${b}`, []], [`e2-${a}`, [phone]], [`e2-${b}`, [phone]]].sort());
    expect(currentEpochOf(after, entry, own)).toBe(`e2-${b}`);
    expect(owes(s, after)).toEqual([null, undefined, undefined]);
  });
  it('is written alike by two phones at once, and not again after that', () => {
    const { s } = lost(), both = view(s), [hers, his] = [written(s, 'mumPhone', both), written(s, 'dadPhone', both)];
    const said = (id: string) => view(s).ledger.facts.get(id)!.content.set;
    expect(said(hers.id)).toEqual(said(his.id)); expect(owes(s, view(s))).toEqual([null, undefined, undefined]);
  });
  it('isn\'t written back where the device that named it is removed: that root gives way', () => {
    const { s, cut } = lost({ by: laptop }); expect(lostRoot(view(s), samOf(s, view(s)))).toEqual({ fp: SECOND, n: 2 });
    s.removeByDevice('dadPhone', laptop, cut); s.batch('dadPhone'); expect([...view(s).ledger.facts.values()].filter((f) => f.author === laptop.pubkey && f.content.type === 'vault.config')).toHaveLength(1);
    expect([lostRoot(view(s), samOf(s, view(s))), rootBack(view(s), samOf(s, view(s)))]).toEqual([null, null]);
  });
  it('isn\'t written back over one with the same or a higher number', () => {
    for (const n of [2, 3]) { const { s } = lost(), knew = view(s); names(s, 'mumPhone', THIRD, n, knew); const after = view(s); expect(currentRootOf(after, samOf(s, after))).toBe(THIRD); expect(owes(s, after)[0]).toBeNull(); }
  });
  it('the newest is written back where two were left out', () => {
    const { s } = lost();
    const seen = view(s), mine = successorConfig(seen, samOf(s, seen), THIRD, 3, day(3)); s.fact('dadPhone', 'sam', 'keepers', mine.req.content as never);
    s.fact('mumPhone', 'sam', 'keepers', { type: 'vault.config', item: samOf(s, seen).vaultId, op: 'edit', set: { roots: {} } } as never);
    const both = view(s); expect(lostRoot(both, samOf(s, both))).toEqual({ fp: THIRD, n: 3 }); written(s, 'dadPhone', both);
    const roots = (view(s).model.items.get(itemKey(samOf(s, both).pubkey, samOf(s, both).vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean }> }).roots;
    expect(Object.entries(roots).map(([fp, r]) => [fp, r.current]).sort()).toEqual([[samOf(s, both).rootFp, false], [SECOND, false], [THIRD, true]].sort());
  });
  describe('taking that root on a phone that hasn\'t got it', () => {
    const judge = (s: S, o: { fp?: string; from?: string; binding?: string | null } = {}, snap = view(s)) => { const entry = samOf(s, snap); return judgeLostRoot({ snapshot: snap, device: s.fx.devices.mumPhone.pubkey, person: s.fx.people.mum.pubkey, sender: o.from ?? s.fx.devices.dadPhone.pubkey, recipientBinding: o.binding ?? null, vaultId: entry.vaultId, rootFp: o.fp ?? SECOND }); };
    const no = (reason: string) => ({ ok: false, reason });
    it('is allowed as an identity lock and as a delivery to this device, once the version that names it counts', () => {
      const { s } = lost(), snap = view(s), first = [...snap.ledger.facts.values()].find((f) => f.content.type === 'vault.config' && Object.hasOwn((f.content.set?.['roots'] ?? {}) as object, SECOND))!, yes = { ok: true, vaultId: samOf(s, snap).vaultId };
      expect([judge(s), judge(s, { binding: snap.ledger.devices.get(s.fx.devices.mumPhone.pubkey)!.bindingFactId })]).toEqual([yes, yes]);
      expect(judge(s, {}, view(s, [first.id]))).toEqual(no('not-current'));
    });
    it('is refused where a device removed here named it first', () => {
      const { s, cut } = lost({ by: laptop }); expect(judge(s).ok).toBe(true); s.removeByDevice('dadPhone', laptop, cut); s.batch('dadPhone'); expect(judge(s)).toEqual(no('not-current'));
    });
    it('is allowed also where another root has taken its place, since what was written under it meanwhile opens with nothing else; any that no configuration names is refused', () => {
      for (const n of [2, 3]) { const { s } = lost(), knew = view(s); names(s, 'mumPhone', THIRD, n, knew); expect([judge(s).ok, currentRootOf(view(s), samOf(s, view(s)))]).toEqual([true, THIRD]); }
      const { s } = lost(), seen = view(s); expect(judge(s, { fp: THIRD })).toEqual(no('not-current')); s.fact('dadPhone', 'sam', 'keepers', successorConfig(seen, samOf(s, seen), THIRD, 3, day(3)).req.content as never);
      s.fact('mumPhone', 'sam', 'keepers', { type: 'vault.config', item: samOf(s, seen).vaultId, op: 'edit', set: { roots: {} } } as never); expect([judge(s, { fp: THIRD }).ok, judge(s).ok]).toEqual([true, true]);
    });
    it('is refused from a device whose person holds no roots there, from a removed one, and under another binding', () => {
      const { s } = lost(); expect(judge(s, { from: s.fx.devices.samPhone.pubkey })).toEqual(no('sender-not-a-root-holder')); expect(judge(s, { binding: 'ab'.repeat(32) })).toEqual(no('not-for-this-device'));
      s.removeByDevice('dadPhone', laptop, '0'); s.batch('dadPhone'); expect(judge(s, { from: laptop.pubkey })).toEqual(no('sender-not-a-root-holder'));
    });
  });
});
