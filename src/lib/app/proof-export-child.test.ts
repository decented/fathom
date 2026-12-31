import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { addChild, familyWorld, type FamilyWorld, SAM, until } from '../../../test/fakes/family-world';
import { signDeterministic } from '../../../test/deterministic-sign';
import { fromUtf8, newDeviceKey, utf8 } from '../core';
import { insecureSeededRng } from '../core/ports';
import type { ProofFile } from '../core/proof/format';
import { verifyProof } from '../core/proof/verify';
import { proofEarlier } from '../core/proof/versions';
import { beginSetUpAgain, readRemoveChildProgress, runRemoveChildProfile } from './child-removal';
import { childProfileKeyName } from './key-names';
import type { ProfileRow } from './profiles';
import { exportProof, makeProof } from './proof-export';
import type { ProfileSession } from './runtime';
import { portfolioProofSelection } from '../views/portfolio';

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

describe("a child's evidence file made in the child's own profile (spec 10 §4, 15 §3)", () => {
  it('is made without a signer, checks out, and the session still refuses family operations', async () => {
    const w = familyWorld();
    const s = await w.open(w.main.runtime, await w.setUpGuardian());
    await addChild(w, s, 'sam', SAM);
    const sam = w.persona('sam').key;
    const row = (await w.db.profiles()).find((p) => p.person === sam.pubkey)!;
    await childWrites(w, row, 2);
    // The guardian's profile confirms what the child wrote, then the device is handed over.
    await w.clock.advance(25 * 3_600_000);
    s.retry();
    await s.settled();
    await s.close();

    const cs = await w.open(w.tab().runtime, row);
    const r = await cs.fathom().save({ vaultOwner: row.person, tierName: 'own', content: { type: 'entry', item: entryItem(3), op: 'create', set: { date: '2026-01-02', mode: 'write', text: 'Sam 3' } } });
    expect(r.ok).toBe(true);
    expect(cs.signer()).toBeNull();
    const made = await exportProof(cs, { person: sam.pubkey, name: 'Sam', items });
    if (!made.ok) throw new Error(made.reason);
    expect(made.summary).toMatchObject({ items: 2, disclosed: 2, unconfirmed: 1, leftOut: 0, skipped: 0 });
    const report = verifyProof(made.bytes);
    expect(report.items.map((i) => i.current?.text)).toEqual(['Sam 2', 'Sam 3']);
    expect(report.items[0]!.versions.map((v) => v.state)).toEqual(['confirmed']);
    expect(report.problems).toEqual([]);
    // The same from a portfolio the child made: the selection it hands over, in its order (10 §3).
    const saved = await cs.fathom().save({ vaultOwner: row.person, tierName: 'own', content: { type: 'portfolio', item: entryItem(9), op: 'create', set: { title: 'Winter', date_from: '2026-01-01', date_to: '2026-01-31', items: [entryItem(3), entryItem(2)] } } });
    expect(saved.ok).toBe(true);
    const selection = portfolioProofSelection(cs.snapshot()!, sam.pubkey, entryItem(9), sam.pubkey, 'UTC')!;
    const fromPortfolio = await exportProof(cs, { person: sam.pubkey, name: 'Sam', items: selection.items });
    if (!fromPortfolio.ok) throw new Error(fromPortfolio.reason);
    expect(verifyProof(fromPortfolio.bytes).items.map((i) => i.current?.text)).toEqual(['Sam 2', 'Sam 3']);
    // What the child took out of one is in the file, and the screen says it at that item alone.
    const edited = await cs.fathom().save({ vaultOwner: row.person, tierName: 'own', content: { type: 'entry', item: entryItem(3), op: 'edit', set: { text: 'Sam' } } });
    expect(edited.ok).toBe(true);
    const again = await exportProof(cs, { person: sam.pubkey, name: 'Sam', items });
    if (!again.ok) throw new Error(again.reason);
    expect(verifyProof(again.bytes).items.map((i) => i.versions.map((v) => v.shown?.text))).toEqual([['Sam 2'], ['Sam 3', 'Sam']]);
    expect(items.map((i) => proofEarlier(cs.snapshot()!, sam.pubkey, i.item, i.type).versions)).toEqual([false, true]);
    // Only the reading is open to a child: what needs the family's keys is refused as before.
    await expect(cs.withHost(async () => 'reached')).rejects.toThrow('a child profile has no family operations');
    await cs.close();
  });

  it('is what the evidence screen does, from the timeline and from a portfolio', () => {
    const screen = readFileSync(new URL('../ui/proof/ProofExport.svelte', import.meta.url), 'utf8');
    expect(screen).toContain('proof.exportProof(session, { person, name, items })');
    expect(screen).not.toContain('withHost');
    expect(screen).toContain('proofEarlier(live.value, person, r.item, r.type)');
  });
});
