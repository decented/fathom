import { describe, expect, it } from 'vitest';
import { itemKey } from '../core/model/context';
import type { VaultEntry } from '../core/family/record';
import type { Snapshot } from '../core/pipeline/rebuild';
import { pendingRotations, rotationConfig } from './tier-rotation';
import { scenario } from '../../../test/fixtures/scenario';
import { buildLedger } from '../core/model/ledger';
import { buildModel } from '../core/model/model';
import type { VerifiedEvent } from '../core/events/event';
import { rootFingerprint } from '../core/keys/vault';
import { newDeviceKey } from '../core/events/fact-event';
import { insecureSeededRng } from '../core/ports';

// A rotation moves a tier to the next epoch of the vault's CURRENT root (04 §6), chosen by the key ring's own rule (`currentRootFp`, 06 §6).

const owner = 'a'.repeat(64), vaultId = 'b'.repeat(32), own = 'c'.repeat(32), keepers = 'd'.repeat(32);
const record = '1'.repeat(64), left = '2'.repeat(64), right = '3'.repeat(64);
const entry = { pubkey: owner, vaultId, rootFp: record, rootN: 1, tiers: { own, keepers } } as unknown as VaultEntry;
function snap(roots: Record<string, unknown>): Snapshot {
  const fields = { vault: vaultId, roots, tiers: {} };
  return { model: { items: new Map([[itemKey(owner, vaultId, 'vault.config'), { result: { state: { tombstoned: false, fields, factIds: ['f'] } } }]]) } } as unknown as Snapshot;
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
