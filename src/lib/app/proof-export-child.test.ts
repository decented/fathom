import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, type FamilyWorld, SAM, until } from '../../../test/fakes/family-world';
import { signDeterministic } from '../../../test/deterministic-sign';
import { fromUtf8, newDeviceKey, utf8 } from '../core';
import { insecureSeededRng } from '../core/ports';
import type { ProofFile } from '../core/proof/format';
import { verifyProof } from '../core/proof/verify';
import { beginSetUpAgain, readRemoveChildProgress, runRemoveChildProfile } from './child-profile';
import { childProfileKeyName } from './key-names';
import type { ProfileRow } from './profiles';
import { makeProof } from './proof-export';
import type { ProfileSession } from './runtime';

// spec 10 §4-5 for a child, through the real sessions of a family on one device (test/fakes/family-world): the child writes on their tablet profile; their guardian, who
// holds a guardian link (4465) from the child, signs the batches that confirm that work and removes the old tablet device (spec 02 §2, §4 rule 7). The guardian then makes
// the child's evidence file, and the verify core accepts it: guardian-signed batches, the link from the family record, the removal carried by the guardian's device with
// the guardian's identity removal. Test PINs are 123456.

const entryItem = (n: number): string => n.toString(16).padStart(32, '0');

async function childWrites(w: FamilyWorld, row: ProfileRow, n: number): Promise<void> {
  const cs = await w.open(w.tab().runtime, row);
  const r = await cs.fathom().save({ vaultOwner: row.person, tierName: 'own', content: { type: 'entry', item: entryItem(n), op: 'create', set: { date: '2026-01-01', mode: 'write', text: `${row.name} ${n}` } } });
  if (!r.ok) throw new Error(`save refused: ${r.reason}`);
  await cs.settled();
  await cs.close();
}

async function finishRemoval(w: FamilyWorld, s: ProfileSession, id: string): Promise<void> {
  const done = (): Promise<boolean> => s.withHost(async (h) => (await readRemoveChildProgress(h.keyStore, id)) === null);
  for (let i = 0; i < 14 && !(await done()); i++) {
    await w.clock.advance(30_000);
    await s.settled();
  }
  await until(done, 'removal finished');
  await s.settled();
}

/** A guardian session holding the child's two entries, confirmed by guardian-signed closing batches of the child's old device, which is then removed. */
async function childWorld() {
  const w = familyWorld();
  const g0 = await w.setUpGuardian();
  const s = await w.open(w.main.runtime, g0);
  await addChild(w, s, 'sam', SAM);
  const sam = w.persona('sam').key;
  const before = (await w.db.profiles()).find((p) => p.person === sam.pubkey)!;
  // The tablet profile's key is gone (as in a re-key with an unknown PIN), so only the guardian can confirm what Sam writes next.
  await s.withHost((h) => h.keyStore.delete(childProfileKeyName(before.id)));
  await childWrites(w, before, 2);
  await childWrites(w, before, 3);
  s.retry();
  await s.settled();
  expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: before.id, label: 'Sam on the family tablet', platform: 'web' }))).toEqual({ ok: true });
  s.addHostPending(`remove-${before.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, before.id, signal));
  await finishRemoval(w, s, before.id);
  expect(w.errors).toEqual([]);
  return { w, s, g0, sam, oldDevice: before.device };
}

const items = [entryItem(2), entryItem(3)].map((item) => ({ item, type: 'entry' as const, showText: true, includeMedia: false }));

describe('a child\'s evidence file made by their guardian (spec 10 §4-5, 03 §1)', () => {
  it('verifies with no problem: guardian-signed batches, the link from the family record, and the removal of the old device', async () => {
    const { s, g0, sam, oldDevice } = await childWorld();
    const made = await s.withHost((h) => makeProof(h.fathom(), { person: sam.pubkey, name: 'Sam', items }));
    if (!made.ok) throw new Error(made.reason);
    expect(made.summary).toMatchObject({ items: 2, disclosed: 2, unconfirmed: 0, leftOut: 0, skipped: 0, guardians: 1 });
    const file = JSON.parse(fromUtf8(made.bytes)) as ProofFile;
    expect(file.links).toHaveLength(1);

    const r = verifyProof(made.bytes);
    expect(r.problems).toEqual([]);
    expect(r.headline).toEqual({ kind: 'bitcoin', n: 0, m: 2 });
    expect(r.guardians).toEqual([g0.person]);
    const old = r.devices.find((d) => d.device === oldDevice)!;
    // The old tablet was bound by the guardian's device: that device's chain travels (with no binding of its own), so the label is confirmed.
    expect(old).toMatchObject({ attributed: true, labelConfirmed: true, label: 'Sam on the family tablet' });
    const chainOnly = file.devices.filter((d) => d.binding.length === 0);
    expect(chainOnly.length).toBeGreaterThan(0);
    for (const d of chainOnly) expect(d.batches.length).toBeGreaterThan(0);
    expect(old.cut).toBeGreaterThan(0);
    for (const [n, it] of [[2, r.items[0]!], [3, r.items[1]!]] as const) {
      expect(it.current).toMatchObject({ text: `Sam ${n}` });
      // Every version says the guardian signed the batch that confirms it.
      expect(it.versions.map((v) => [v.state, v.signer])).toEqual([['confirmed', g0.person]]);
    }
    await s.close();
  });

  it('a link not signed by the child, or naming another guardian, ties nothing to the child', async () => {
    const { s, sam } = await childWorld();
    const made = await s.withHost((h) => makeProof(h.fathom(), { person: sam.pubkey, name: 'Sam', items }));
    if (!made.ok) throw new Error(made.reason);
    const file = JSON.parse(fromUtf8(made.bytes)) as ProofFile;
    const real = file.links[0]!;
    const rng = insecureSeededRng('proof-child-links');
    const relink = (by: { secretKey: Uint8Array }, guardian: string) =>
      signDeterministic({ kind: 4465, created_at: real.created_at, tags: [['p', guardian], ...real.tags.slice(1)], content: '' }, by.secretKey);
    const kinds = (f: ProofFile) => [...new Set(verifyProof(utf8(JSON.stringify(f))).problems.map((p) => p.kind))].sort();

    // Signed by someone other than the child, naming the real guardian.
    const forged = { ...file, links: [relink(newDeviceKey(rng), real.tags[0]![1]!)] };
    // The guardian's removal of the old device is no longer by an allowed signer either: still applied, and listed.
    expect(kinds(forged)).toEqual(['batch-signer', 'link', 'no-batch', 'not-linked', 'removal']);
    // Signed by the child, naming someone else.
    const elsewhere = { ...file, links: [relink(sam, newDeviceKey(rng).pubkey)] };
    expect(kinds(elsewhere)).toEqual(['batch-signer', 'no-batch', 'not-linked', 'removal']);
    await s.close();
  });
});
