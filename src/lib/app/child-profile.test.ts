import { describe, expect, it, vi } from 'vitest';
import { addChild, ADA, familyWorld, type FamilyWorld, SAM, until } from '../../../test/fakes/family-world';
import { deviceItemId, inProcessLocks, itemKey, openFathom, type Snapshot } from '../core';
import { beginChildProfile, beginRemoveChildProfile, beginSetUpAgain, readRemoveChildProgress, resetChildPin, runChildProfile, runGuarded, runRemoveChildProfile, setUpAgainLoss, withChildSession } from './child-profile';
import { readFamilyMaking } from './family-making';
import { childLockSelfKey } from './device-db';
import { publishOwn } from './exchange';
import { writerLockName } from './key-names';
import { childProfileKeyName, readDeviceKey } from './key-names';
import { type ProfileRow, updateProfile } from './profiles';
import type { ProfileSession } from './runtime';

// A child's profile on this device: creating one for a child already in the family, removing one (spec 02 §4), resetting its PIN (spec 15 §3).
// M2 plan Task 9. Test PINs are 123456.

const entryItem = (n: number): string => n.toString(16).padStart(32, '0');
const entryOf = (owner: string, n: number, text: string) => ({ vaultOwner: owner, tierName: 'own' as const, content: { type: 'entry' as const, item: entryItem(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } } });
/** How many facts of the child's device the snapshot holds past its last valid batch (what an unlinked set-up-again would cut). */
const setUpAgainLossOf = (snap: Snapshot, row: ProfileRow): number => {
  const chain = snap.ledger.chainFor(row.device, row.person);
  const end = chain.at(-1)?.range[1] ?? 0;
  return [...snap.ledger.facts.values()].filter((f) => f.author === row.device && f.counter > end && f.content.type !== 'batch').length;
};
const rowOfPerson = async (w: FamilyWorld, person: string): Promise<ProfileRow> => (await w.db.profiles()).find((p) => p.person === person)!;

/** A child writes one entry in their own profile (no signer), and the profile closes. Returns the fact id. */
async function childWrites(w: FamilyWorld, row: ProfileRow, n: number): Promise<string> {
  const cs = await w.open(w.tab().runtime, row);
  const r = await cs.fathom().save(entryOf(row.person, n, `${row.name} ${n}`));
  if (!r.ok) throw new Error(`save refused: ${r.reason}`);
  await cs.settled();
  await cs.close();
  return r.event.id;
}

const removeFinished = (s: ProfileSession, id: string): Promise<boolean> => s.withHost(async (h) => (await readRemoveChildProgress(h.keyStore, id)) === null);

/** Lets a removal run to its end, asking for rounds as time passes (a round that finds the child's pass at work waits for the next). */
async function finishRemoval(w: FamilyWorld, s: ProfileSession, id: string): Promise<void> {
  for (let i = 0; i < 14 && !(await removeFinished(s, id)); i++) {
    await w.clock.advance(30_000);
    await s.settled();
  }
  await until(() => removeFinished(s, id), 'removal finished');
  await s.settled();
}

/** Begins removing a child's profile and registers the work. */
async function startRemove(w: FamilyWorld, s: ProfileSession, id: string, opts: { dropUnconfirmed?: boolean } = {}): Promise<void> {
  const r = await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: id, ...opts }));
  expect(r).toEqual({ ok: true });
  s.addHostPending(`remove-${id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, id, signal));
}

describe('a child profile for a child already in the family (spec 15 §2 "Add a child to this device", 02 §3)', () => {
  it('locks a child key store returned after cancellation without opening its data or running work', async () => {
    const w = familyWorld();
    const guardian = await w.setUpGuardian();
    const session = await w.open(w.main.runtime, guardian);
    await addChild(w, session, 'sam', SAM);
    const row = await rowOfPerson(w, w.persona('sam').key.pubkey);
    const key = await session.withHost((host) => host.keyStore.get(childProfileKeyName(row.id)));
    if (!key) throw new Error('missing escrow');
    await session.close();
    let release!: () => void; let opened!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { opened = resolve; });
    let childKs: Awaited<ReturnType<typeof w.familyPorts.openChildKeyStore>> | null = null;
    let dataOpened = false; let workRan = false;
    const ctl = new AbortController();
    const pending = withChildSession({ ...w.familyPorts,
      openChildKeyStore: async (args) => { childKs = await w.familyPorts.openChildKeyStore(args); opened(); await gate; return childKs; },
      openStore: async (device) => { dataOpened = true; return w.familyPorts.openStore(device); },
    }, row, key, null, async () => { workRan = true; }, ctl.signal);
    const result = pending.then(() => false, () => true);
    await ready;
    ctl.abort(); release();
    expect(await result).toBe(true);
    expect(dataOpened).toBe(false);
    expect(workRan).toBe(false);
    expect(childKs!.isLocked()).toBe(true);
    key.fill(0);
  });

  it('lists the device in a new record version the guardian confirms, writes the device fact and seeds the profile', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const { profile: _unused, ...noProfile } = SAM;
    void _unused;
    await addChild(w, s, 'sam', noProfile);
    const samP = w.persona('sam').key.pubkey;
    expect((await w.db.profiles()).filter((p) => p.person === samP)).toEqual([]); // no profile yet
    expect(s.snapshot()!.records.at(-1)!.devices[samP]).toBeUndefined();
    expect(await w.db.profile(g0.id)).toMatchObject({ role: 'guardian', lockRequired: false });

    const r = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'Sam on the tablet', platform: 'web' }));
    if (!r.ok) throw new Error(r.reason);
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'x', platform: 'web' }))).toMatchObject({ ok: true }); // a second request makes its own progress, not a second profile
    s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, r.profileId, signal));
    await until(async () => (await w.db.profile(r.profileId)) !== null && (await s.withHost((h) => h.keyStore.get(`childprofile:${r.profileId}`))) === null, 'child profile made');
    await s.settled();
    expect(w.errors).toEqual([]);
    const rec = s.snapshot()!.records.at(-1)!;
    const row = (await w.db.profile(r.profileId))!;
    expect(s.snapshot()!.records.map((x) => x.version)).toEqual([1, 2, 3, 4]);
    expect(rec.devices[samP]).toEqual([row.device]);
    expect(w.confirms).toContainEqual({ kind: 'child-device', name: 'Sam', person: samP });
    expect(s.snapshot()!.model.items.has(itemKey(samP, deviceItemId(row.device), 'device'))).toBe(true);
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: true });
    await s.close();
    const cs = await w.open(w.tab().runtime, row);
    expect(cs.snapshot()!.records.map((x) => x.version)).toEqual([1, 2, 3, 4]);
    expect(cs.snapshot()!.ledger.devices.get(row.device)).toMatchObject({ person: samP });
    await cs.close();
  });

  it('refuses a child who is not in the family, one who already has a profile here, and a guardian who is not the managing one', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'x', platform: 'web' }))).toEqual({ ok: false, reason: 'already-on-device' });
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: w.persona('ada').key.pubkey, label: 'x', platform: 'web' }))).toEqual({ ok: false, reason: 'not-a-child' });
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: '', platform: 'web' }))).toEqual({ ok: false, reason: 'invalid' });
    await s.close();
  });
});

describe('removing a child profile (spec 02 §4, 15 §3)', () => {
  it('asks for the closing batch first, removes the device at that batch, then destroys the profile; a fact beyond the cut is dropped on every profile that holds it', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    await addChild(w, s, 'ada', ADA);
    const samP = w.persona('sam').key.pubkey;
    const adaP = w.persona('ada').key.pubkey;
    const samRow = await rowOfPerson(w, samP);
    const adaRow = await rowOfPerson(w, adaP);
    await s.close();

    // Sam writes A; the guardian's pass batches it (batch 1); Sam writes B, unbatched.
    const a = await childWrites(w, samRow, 1);
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    await until(() => s.snapshot()!.ledger.facts.get(a)?.batchN != null, 'A is confirmed');
    await s.settled();
    const b = await childWrites(w, samRow, 2);
    await w.clock.advance(1000);
    await s.settled();
    const adaFact = await childWrites(w, adaRow, 3);
    expect(s.snapshot()!.ledger.facts.get(b)?.batchN ?? null).toBeNull();

    // At the moment the closing batch is in, a fact of Sam's device arrives that no batch covers: a later fact from the device (a tab still open elsewhere).
    let late = '';
    w.control.checkpoint = async (point) => {
      if (point !== 'after-effect:remove-child:closed') return;
      const key = (await readDeviceKey(w.innerOf(samRow.id)))!;
      const f = await openFathom({ store: w.store(samRow), keyStore: w.innerOf(samRow.id), locks: inProcessLocks(), clock: w.clock, rng: w.rng, device: key, person: samP, signer: null });
      const r = await f.save(entryOf(samP, 3, 'late'));
      if (!r.ok) throw new Error(`late save refused: ${r.reason}`);
      late = r.event.id;
      await publishOwn(w.db, samRow, f, w.store(samRow));
      await f.close();
    };
    const sam4461 = w.count(w.guardianSigner, 'sign_event', 4461);
    await startRemove(w, s, samRow.id);
    await until(() => removeFinished(s, samRow.id), 'removal finished');
    await s.settled();
    w.control.checkpoint = null;
    expect(w.errors).toEqual([]);
    expect(late).not.toBe('');

    // One confirmation, naming the change; the closing batch and the guardian's own batch covering the removal were the signer's requests.
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile')).toEqual([{ kind: 'remove-child-profile', name: 'Sam', person: samP, device: samRow.device, dropsUnconfirmedWork: false }]);
    expect(w.count(w.guardianSigner, 'sign_event', 4461)).toBe(sam4461 + 2);

    // The profile is gone: row, KeyStore, database, escrow; the exchange no longer waits for it.
    expect(await w.db.profile(samRow.id)).toBeNull();
    expect(w.deletedStores).toContain(samRow.device);
    expect(await w.innerOf(samRow.id).get('device')).toBeNull();
    expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(samRow.id)))).toBeNull();
    expect((await w.db.profiles()).map((p) => p.id).sort()).toEqual([g0.id, adaRow.id].sort());
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: true }); // another child's profile is still here: the guardian's lock stays required

    // The removal is a device removal at the child device's last batch (B's closing batch, position 2), and it takes effect once batched.
    const check = (snap: Snapshot): void => {
      const chain = snap.ledger.chainFor(samRow.device, samP);
      expect(chain).toHaveLength(2);
      expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `2:${chain[1]!.eventId}`, by: 'device' });
      expect(snap.ledger.facts.get(a)!.batchN).toBe(1);
      expect(snap.ledger.facts.get(b)!.batchN).toBe(2);
      expect(snap.ledger.facts.has(late)).toBe(false); // beyond the cut: dropped
      expect(snap.ledger.status.get(late)).toEqual({ kind: 'beyond-cut' });
      expect(snap.model.items.has(itemKey(samP, entryItem(3), 'entry'))).toBe(false);
      expect(snap.model.items.has(itemKey(samP, entryItem(1), 'entry'))).toBe(true);
      expect(snap.model.items.has(itemKey(samP, entryItem(2), 'entry'))).toBe(true);
    };
    check(s.snapshot()!);
    await s.close();
    // ...and after a reopen, rebuilt from the store: the cut is a fact, not memory.
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    check(s.snapshot()!);
    // The sibling never held Sam's ciphertext or keys, and still opens.
    const heldTiers = new Set((await w.store(adaRow).events()).map((e) => e.v));
    const samVault = s.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === samP)!;
    for (const t of Object.values(samVault.tiers)) expect(heldTiers.has(t)).toBe(false);
    expect(adaFact).not.toBe('');
    await s.close();
    const ada = await w.open(w.tab().runtime, adaRow);
    expect(ada.snapshot()!.model.items.has(itemKey(samP, entryItem(1), 'entry'))).toBe(false);
    await ada.close();
  });

  it('declined: nothing is asked of the signer, nothing is removed, and the request is forgotten', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samRow = await rowOfPerson(w, w.persona('sam').key.pubkey);
    w.control.confirm = (req) => req.kind !== 'remove-child-profile';
    const before = w.guardianSigner.requests.length;
    await startRemove(w, s, samRow.id);
    await until(() => removeFinished(s, samRow.id), 'declined');
    await s.settled();
    expect(w.guardianSigner.requests.length).toBe(before);
    expect(await w.db.profile(samRow.id)).not.toBeNull();
    expect(await w.innerOf(samRow.id).get('device')).not.toBeNull();
    expect(s.state().scheduler.waiting.some((x) => x.what.startsWith('remove-'))).toBe(true); // shown once (refused)
    await s.close();
  });

  it('a child with no guardian link cannot be given a closing batch: removing refuses (unconfirmed work) unless the guardian chooses to drop it, and then its facts are beyond the cut 0', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const samP = w.persona('sam').key.pubkey;
    await addChild(w, s, 'sam', { ...SAM, links: 'skip', persona: samP });
    const samRow = await rowOfPerson(w, samP);
    await s.close();
    const a = await childWrites(w, samRow, 1);
    const g = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    await g.settled();
    expect(g.snapshot()!.model.items.has(itemKey(samP, entryItem(1), 'entry'))).toBe(true);

    await startRemove(w, g, samRow.id);
    await until(() => g.state().scheduler.waiting.some((x) => x.what.startsWith('remove-') && x.detail === 'unconfirmed-work'), 'refused: unconfirmed work');
    expect(await w.db.profile(samRow.id)).not.toBeNull();
    expect(g.snapshot()!.model.items.has(itemKey(samP, entryItem(1), 'entry'))).toBe(true);

    // The guardian chooses to drop it (the person is asked again, naming that).
    await startRemove(w, g, samRow.id, { dropUnconfirmed: true });
    g.retry();
    await until(() => removeFinished(g, samRow.id), 'removed');
    await g.settled();
    expect(w.confirms.at(-1)).toMatchObject({ kind: 'remove-child-profile', dropsUnconfirmedWork: true });
    const snap = g.snapshot()!;
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: '0', by: 'device' });
    expect(snap.ledger.status.get(a)).toEqual({ kind: 'beyond-cut' });
    expect(snap.model.items.has(itemKey(samP, entryItem(1), 'entry'))).toBe(false);
    expect(await w.db.profile(samRow.id)).toBeNull();
    await g.close();
  });

  it('the session closing ends the wait for the signer: the profile stays, the child\'s session is closed, and a reopen carries on to the end', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samRow = await rowOfPerson(w, w.persona('sam').key.pubkey);
    await s.close();
    await childWrites(w, samRow, 1);
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    await s.settled();
    await childWrites(w, samRow, 2); // unbatched work: the closing batch is needed
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: true });
    w.guardianSigner.asleep();
    const before = w.count(w.guardianSigner, 'sign_event', 4461);
    await startRemove(w, s, samRow.id);
    await until(() => w.count(w.guardianSigner, 'sign_event', 4461) > before, 'the closing batch is asked for');
    await s.close(); // the signer never answers
    expect(await w.db.profile(samRow.id)).not.toBeNull();
    const ks = w.keyStores.filter((k) => !k.isLocked());
    expect(ks.length).toBe(0); // every KeyStore opened for the child is locked again
    w.guardianSigner.wake();
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    s.addHostPending(`remove-${samRow.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, samRow.id, signal));
    // The signer was asked for the closing batch inside the queue's 5-minute window: it is asked again only after that (03 §3 never stack).
    for (let i = 0; i < 14 && !(await removeFinished(s, samRow.id)); i++) {
      await w.clock.advance(30_000);
      await s.settled();
    }
    await until(() => removeFinished(s, samRow.id), 'removed after the reopen');
    await s.settled();
    expect(await w.db.profile(samRow.id)).toBeNull();
    // spec 15 §3: the last child profile on the device is gone, so the guardian's lock is no longer required.
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: false });
    await s.close();
  });
});

describe("resetting a child's PIN with the escrowed key (spec 15 §3, 15 §4)", () => {
  it('sets, resets and clears a lock without the old PIN; the profile key does not change; refuses a weak PIN and a wrong key', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samRow = await rowOfPerson(w, w.persona('sam').key.pubkey);
    const gks = await s.withHost(async (h) => h.keyStore);
    const ports = w.familyPorts;

    expect(await resetChildPin(ports, gks, samRow.id, { secret: '123', kind: 'pin' })).toEqual({ ok: false, reason: 'weak' });
    expect(await resetChildPin(ports, gks, samRow.id, { secret: '123456', kind: 'pin' })).toEqual({ ok: true });
    expect(await w.db.profile(samRow.id)).toMatchObject({ lock: 'pin' });
    // The child now needs the PIN to open; the guardian's escrowed key still opens it.
    const t = w.tab();
    expect((await t.runtime.openProfile((await w.db.profile(samRow.id))!)).ok).toBe(false);
    const withPin = await t.runtime.openProfile((await w.db.profile(samRow.id))!, { pin: '123456' });
    expect(withPin.ok).toBe(true);
    await t.runtime.closeProfile();
    // A forgotten PIN is reset by the guardian, not by the child.
    expect(await resetChildPin(ports, gks, samRow.id, { secret: '654321', kind: 'pin' })).toEqual({ ok: true });
    expect((await t.runtime.openProfile((await w.db.profile(samRow.id))!, { pin: '123456' })).ok).toBe(false);
    expect((await t.runtime.openProfile((await w.db.profile(samRow.id))!, { pin: '654321' })).ok).toBe(true);
    await t.runtime.closeProfile();
    expect(await resetChildPin(ports, gks, samRow.id, null)).toEqual({ ok: true });
    expect(await w.db.profile(samRow.id)).toMatchObject({ lock: 'none' });
    expect((await t.runtime.openProfile((await w.db.profile(samRow.id))!)).ok).toBe(true);
    await t.runtime.closeProfile();

    // A key that opens nothing is a wrong key; a profile that is not a child's, or has no escrow here, is refused.
    await gks.put(childProfileKeyName(samRow.id), new Uint8Array(32).fill(7));
    expect(await resetChildPin(ports, gks, samRow.id, { secret: '123456', kind: 'pin' })).toEqual({ ok: false, reason: 'wrong-key' });
    await gks.delete(childProfileKeyName(samRow.id));
    expect(await resetChildPin(ports, gks, samRow.id, null)).toEqual({ ok: false, reason: 'no-escrow' });
    expect(await resetChildPin(ports, gks, g0.id, null)).toEqual({ ok: false, reason: 'not-a-child-profile' });
    expect(await resetChildPin(ports, gks, 'ab'.repeat(16), null)).toEqual({ ok: false, reason: 'no-profile' });
    await s.close();
  });
});

describe('a crash at any point of removing a child profile resumes to one removal and no profile (spec 02 §4, 01 §4 "Resuming, in detail")', () => {
  const POINTS = [
    'after-persist:remove-child:confirmed',
    'after-effect:remove-child:closed',
    'after-persist:remove-child:closed',
    'after-effect:remove-child:removalSaved',
    'after-persist:remove-child:removed',
    'after-effect:remove-child:destroyed',
  ];
  for (const crashAt of POINTS) {
    it(`crash at ${crashAt}, then reopen: the device is removed once at the closing batch, the profile and its escrow are gone`, async () => {
      const w = familyWorld();
      const g0 = await w.setUpGuardian();
      let s = await w.open(w.main.runtime, g0);
      await addChild(w, s, 'sam', SAM);
      const samP = w.persona('sam').key.pubkey;
      const samRow = await rowOfPerson(w, samP);
      const mine = (await w.db.profile(g0.id))!;
      await s.close();
      const a = await childWrites(w, samRow, 1);
      s = await w.open(w.main.runtime, mine);
      await s.settled();
      let fired = false;
      w.control.checkpoint = (point) => {
        if (point === crashAt && !fired) {
          fired = true;
          throw new Error(`crash at ${point}`);
        }
      };
      await startRemove(w, s, samRow.id);
      await until(() => fired, 'the crash point');
      await s.settled();
      expect(w.errors).toHaveLength(1);
      w.errors.length = 0;
      await s.close();
      w.control.checkpoint = null;

      s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
      s.addHostPending(`remove-${samRow.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, samRow.id, signal));
      for (let i = 0; i < 14 && !(await removeFinished(s, samRow.id)); i++) {
        await w.clock.advance(30_000);
        await s.settled();
      }
      await until(() => removeFinished(s, samRow.id), 'removal finished');
      await s.settled();
      expect(w.errors).toEqual([]);
      expect(await w.db.profile(samRow.id)).toBeNull();
      expect(await w.innerOf(samRow.id).get('device')).toBeNull();
      expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(samRow.id)))).toBeNull();
      const snap = s.snapshot()!;
      const chain = snap.ledger.chainFor(samRow.device, samP);
      expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `${chain.length}:${chain.at(-1)!.eventId}`, by: 'device' });
      expect(snap.ledger.facts.get(a)!.batchN).not.toBeNull();
      // One removal: the guardian's own-tier facts for the child are the device fact and exactly one edit of it.
      const vault = snap.records.at(-1)!.vaults.find((v) => v.pubkey === samP)!;
      const deviceFacts = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'device' && f.vaultOwner === samP);
      expect(deviceFacts.map((f) => f.content.op).sort()).toEqual(['create', 'edit']);
      expect((await w.store(mine).events()).filter((e) => e.authored && e.v === vault.tiers['own'])).toHaveLength(2);
      await s.close();
    });
  }
});

describe('dropping unconfirmed work on purpose (spec 02 §4)', () => {
  it('a guardian who chooses to drop it asks for no closing batch: the cut is the last batch there is, and the later work is beyond it', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    const samRow = await rowOfPerson(w, samP);
    await s.close();
    const a = await childWrites(w, samRow, 1);
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    await until(() => s.snapshot()!.ledger.facts.get(a)?.batchN != null, 'A is confirmed');
    await s.settled();
    const b = await childWrites(w, samRow, 2);
    await s.settled();
    const before = w.count(w.guardianSigner, 'sign_event', 4461);
    await startRemove(w, s, samRow.id, { dropUnconfirmed: true });
    await until(() => removeFinished(s, samRow.id), 'removed');
    await s.settled();
    expect(w.count(w.guardianSigner, 'sign_event', 4461)).toBe(before + 1); // only the guardian's own batch that covers the removal
    const snap = s.snapshot()!;
    const chain = snap.ledger.chainFor(samRow.device, samP);
    expect(chain).toHaveLength(1);
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `1:${chain[0]!.eventId}`, by: 'device' });
    expect(snap.ledger.facts.has(a)).toBe(true);
    expect(snap.ledger.status.get(b)).toEqual({ kind: 'beyond-cut' });
    expect(w.confirms.at(-1)).toMatchObject({ kind: 'remove-child-profile', dropsUnconfirmedWork: true });
    await s.close();
  });
});

describe('a crash at any point of making a child profile for a child already in the family resumes to one profile (spec 02 §3, 01 §4 "Resuming, in detail")', () => {
  const POINTS = [
    'after-effect:child-profile:keyed',
    'after-persist:child-profile:keyed',
    'after-persist:child-device-template',
    'after-sign:child-device',
    'after-effect:child-profile:listed',
    'after-persist:child-profile:listed',
    'after-effect:child-profile:deviceFact',
    'after-effect:child-profile:rowed',
    'after-effect:child-profile:seeded',
  ];
  for (const crashAt of POINTS) {
    it(`crash at ${crashAt}, then reopen: chain v1-v4, the device listed once, one profile`, async () => {
      const w = familyWorld();
      const g0 = await w.setUpGuardian();
      let s = await w.open(w.main.runtime, g0);
      const { profile: _unused, ...noProfile } = SAM;
      void _unused;
      await addChild(w, s, 'sam', noProfile);
      const samP = w.persona('sam').key.pubkey;
      const r = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'Sam on the tablet', platform: 'web' }));
      if (!r.ok) throw new Error(r.reason);
      let fired = false;
      w.control.checkpoint = (point) => {
        if (point === crashAt && !fired) {
          fired = true;
          throw new Error(`crash at ${point}`);
        }
      };
      s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, r.profileId, signal));
      await until(() => fired, 'the crash point');
      await s.settled();
      expect(w.errors).toHaveLength(1);
      w.errors.length = 0;
      await s.close();
      w.control.checkpoint = null;

      s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
      s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, r.profileId, signal));
      await until(async () => (await s.withHost((h) => h.keyStore.get(`childprofile:${r.profileId}`))) === null, 'child profile made');
      await s.settled();
      expect(w.errors).toEqual([]);
      const rows = (await w.db.profiles()).filter((p) => p.person === samP);
      expect(rows.map((x) => x.id)).toEqual([r.profileId]);
      const snap = s.snapshot()!;
      expect(snap.records.map((x) => x.version)).toEqual([1, 2, 3, 4]);
      expect(snap.records.at(-1)!.devices[samP]).toEqual([rows[0]!.device]);
      expect([...snap.ledger.facts.values()].filter((f) => f.content.type === 'device' && f.vaultOwner === samP)).toHaveLength(1);
      expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: true });
      await s.close();
      const cs = await w.open(w.tab().runtime, rows[0]!);
      await cs.settled();
      expect(cs.snapshot()!.records.map((x) => x.version)).toEqual([1, 2, 3, 4]);
      expect(cs.snapshot()!.ledger.devices.get(rows[0]!.device)).toMatchObject({ person: samP });
      await cs.close();
    });
  }
});

describe('a child profile for a child already in the family needs the guardian\'s lock first (spec 15 §3 "Making a child profile")', () => {
  it('is refused with needs-guardian-lock, saving nothing and making no key, until the lock is set', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    const { profile: _unused, ...noProfile } = SAM;
    void _unused;
    await addChild(w, s, 'sam', noProfile);
    const samP = w.persona('sam').key.pubkey;
    const args = { child: samP, label: 'Sam on the tablet', platform: 'web' };
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, args))).toEqual({ ok: false, reason: 'needs-guardian-lock' });
    expect(w.childKeys.size).toBe(0);
    expect([...w.innerOf(g0.id).names].filter((n) => n.startsWith('profile:') || n.startsWith('childprofile:'))).toEqual([]);
    await updateProfile(w.db, g0.id, { lock: 'pin' }); // 123456, set by the UI
    const r = await s.withHost((h) => beginChildProfile(h, w.familyPorts, args));
    expect(r).toMatchObject({ ok: true });
    await s.close();
  });
});

describe('beginning a removal again stops the running one first (M2 Task 9 review M2)', () => {
  it('a removal held before its closing batch never writes its old choice over the new one', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samRow = await rowOfPerson(w, w.persona('sam').key.pubkey);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached = false;
    w.control.checkpoint = async (point) => {
      if (point !== 'after-persist:remove-child:confirmed' || reached) return;
      reached = true;
      await gate;
    };
    await startRemove(w, s, samRow.id);
    await until(() => reached, 'the removal is confirmed');
    expect((await s.withHost((h) => readRemoveChildProgress(h.keyStore, samRow.id)))!.state).toBe('confirmed');
    const again = s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: samRow.id, dropUnconfirmed: true }));
    for (let i = 0; i < 50; i++) await Promise.resolve();
    release();
    expect(await again).toEqual({ ok: true });
    await s.settled();
    // The old run ended without writing: the new progress stands, as begun, with the new choice.
    expect(await s.withHost((h) => readRemoveChildProgress(h.keyStore, samRow.id))).toMatchObject({ state: 'begun', dropUnconfirmed: true, cut: null });
    s.retry();
    await finishRemoval(w, s, samRow.id);
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile').at(-1)).toMatchObject({ dropsUnconfirmedWork: true });
    expect(await w.db.profile(samRow.id)).toBeNull();
    expect(w.errors).toEqual([]);
    await s.close();
  });
});

describe('removing a child profile: the closing batch, then the removal at the last batch, then the profile goes, then the guardian\'s own batch (spec 15 §3, 02 §4)', () => {
  /** Sam added, batch A confirmed, then entry B written and left unbatched; the guardian's session open. */
  async function withUnbatchedWork() {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    const samRow = await rowOfPerson(w, samP);
    await s.close();
    const a = await childWrites(w, samRow, 1);
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    await until(() => s.snapshot()!.ledger.facts.get(a)?.batchN != null, 'A is confirmed');
    await s.settled();
    const b = await childWrites(w, samRow, 2);
    await s.settled();
    return { w, g0, s, samP, samRow, a, b };
  }

  it('asks for the child\'s closing batch first, writes the removal at it, destroys the profile, and only then asks for the guardian\'s batch', async () => {
    const { w, s, samRow, samP, b } = await withUnbatchedWork();
    const before = w.count(w.guardianSigner, 'sign_event', 4461);
    const seen: [string, number, boolean][] = [];
    w.control.checkpoint = async (point) => {
      if (point.startsWith('after-effect:remove-child:')) seen.push([point.slice('after-effect:remove-child:'.length), w.count(w.guardianSigner, 'sign_event', 4461) - before, w.deletedStores.length > 0]);
    };
    await startRemove(w, s, samRow.id);
    await until(() => removeFinished(s, samRow.id), 'removed');
    await s.settled();
    expect(seen).toEqual([
      ['closed', 1, false], // the closing batch of the child's work (B) is signed first
      ['removalSaved', 1, false], // the removal is written at that batch
      ['destroyed', 1, true], // the profile is destroyed; the guardian's own batch is not yet asked for
    ]);
    expect(w.count(w.guardianSigner, 'sign_event', 4461)).toBe(before + 2); // ...and now it is
    const snap = s.snapshot()!;
    expect(snap.ledger.status.get(b)).toMatchObject({ kind: 'accepted' });
    const chain = snap.ledger.chainFor(samRow.device, samP);
    expect(chain).toHaveLength(2);
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `2:${chain[1]!.eventId}`, by: 'device' });
    await s.close();
  });

  it('a later batch of the child\'s that arrives before the removal is written moves the cut on: the work it covers is not dropped', async () => {
    const { w, s, samRow, samP, b } = await withUnbatchedWork();
    let c = '';
    let fired = false;
    w.control.checkpoint = async (point) => {
      if (point !== 'after-persist:remove-child:closed' || fired) return;
      fired = true;
      // Between the cut and the removal Sam's profile opens again and writes C, and a later batch of Sam's (the guardian's signer, as the child pass does) covers it.
      c = await childWrites(w, samRow, 3);
      await s.withHost(async (h) => {
        const key = (await h.keyStore.get(childProfileKeyName(samRow.id)))!;
        try {
          const r = await withChildSession(w.familyPorts, samRow, key, h.signer, async (cs) => {
            await cs.fathom.requestBatch();
            await publishOwn(w.db, samRow, cs.fathom, cs.store);
          });
          expect(r.ok).toBe(true);
        } finally {
          key.fill(0);
        }
      });
    };
    await startRemove(w, s, samRow.id);
    await until(() => fired, 'the cut is made');
    await finishRemoval(w, s, samRow.id);
    expect(fired).toBe(true);
    const snap = s.snapshot()!;
    const chain = snap.ledger.chainFor(samRow.device, samP);
    expect(chain.length).toBeGreaterThanOrEqual(3); // A's batch, the closing batch of B, and the later one that covers C
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `${chain.length}:${chain.at(-1)!.eventId}`, by: 'device' });
    for (const id of [b, c]) expect(snap.ledger.status.get(id), id).toMatchObject({ kind: 'accepted' });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('the child session of the closing batch ends after 15 seconds with a signer that does not answer, and when the page is hidden; its writer lock is free again', async () => {
    for (const how of ['budget', 'hidden'] as const) {
      const { w, s, samRow } = await withUnbatchedWork();
      w.guardianSigner.asleep();
      const before = w.count(w.guardianSigner, 'sign_event', 4461);
      await startRemove(w, s, samRow.id);
      await until(() => w.count(w.guardianSigner, 'sign_event', 4461) === before + 1, 'the closing batch is asked for');
      // The child's session is open while the request waits: its writer lock is held.
      const held = await w.locks.tryHold(writerLockName(samRow.device));
      expect(held, how).toBeNull();
      if (how === 'budget') await w.clock.advance(15_000);
      else w.familyEnv.set({ visible: false });
      await until(async () => {
        const free = await w.locks.tryHold(writerLockName(samRow.device));
        free?.release();
        return free !== null;
      }, `${how}: the child's session is closed`);
      // Nothing was counted against the removal: it waits, and a later round asks again with the same request.
      expect((await s.withHost((h) => readRemoveChildProgress(h.keyStore, samRow.id)))!.state).toBe('confirmed');
      w.guardianSigner.wake();
      await s.close();
    }
  });

  // Wait ruling C3 (i), C8 item 3: the row of a removal says what it waits for. The budget cut a closing batch the signer still holds: that is the signer (the lane keeps the
  // request out), as it is in the child pass. A page that was hidden before anything was asked has asked no one.
  it('the remove row says signer-asleep when the 15 s budget cut a request the signer holds, and working when the page was hidden before any request', async () => {
    const rowOf = (s: ProfileSession, id: string): string[] => s.state().scheduler.waiting.filter((x) => x.what === `remove-${id}`).map((x) => x.reason);
    {
      const { w, s, samRow } = await withUnbatchedWork();
      w.guardianSigner.asleep();
      const before = w.count(w.guardianSigner, 'sign_event', 4461);
      await startRemove(w, s, samRow.id);
      await until(() => w.count(w.guardianSigner, 'sign_event', 4461) === before + 1, 'the closing batch is asked for');
      await w.clock.advance(15_000);
      await until(async () => {
        const free = await w.locks.tryHold(writerLockName(samRow.device));
        free?.release();
        return free !== null;
      }, "the child's session is closed");
      await until(() => rowOf(s, samRow.id).length > 0, 'the row is shown waiting');
      await s.settled(); // the row says what the run ended with, so wait for the run to end (review 38 finding 2)
      expect(rowOf(s, samRow.id)).toEqual(['signer-asleep']);
      w.guardianSigner.wake();
      await s.close();
    }
    {
      const { w, s, samRow } = await withUnbatchedWork();
      w.guardianSigner.asleep();
      const before = w.count(w.guardianSigner, 'sign_event', 4461);
      w.familyEnv.set({ visible: false });
      await startRemove(w, s, samRow.id);
      await until(() => rowOf(s, samRow.id).length > 0 && !s.state().scheduler.busy, 'the row is shown waiting');
      await s.settled(); // the run has ended (review 38 finding 2)
      expect(w.count(w.guardianSigner, 'sign_event', 4461)).toBe(before);
      expect(rowOf(s, samRow.id)).toEqual(['working']);
      w.guardianSigner.wake();
      await s.close();
    }
  });

  it('a removal batch that stands aside for a device set-up (the hold, `held`) is signed and waits on nothing outside: the row says working, and ending the hold finishes the removal', async () => {
    const { w, s, samRow } = await withUnbatchedWork();
    const release = await s.holdSessionFact();
    await startRemove(w, s, samRow.id);
    await until(async () => (await w.db.profile(samRow.id)) === null, 'the profile is destroyed');
    await until(() => s.state().scheduler.waiting.some((x) => x.what === `remove-${samRow.id}`) && !s.state().scheduler.busy, 'the row is shown waiting');
    await s.settled(); // the run has ended (review 38 finding 2)
    expect(s.state().scheduler.waiting.filter((x) => x.what === `remove-${samRow.id}`).map((x) => x.reason)).toEqual(['working']);
    release();
    await finishRemoval(w, s, samRow.id);
    expect(w.errors).toEqual([]);
    await s.close();
  });
});

describe("removing a child profile removes the guardian's allowance for its own lock (spec 15 §3, 05 §4)", () => {
  it('deletes child-lock-self:<id> with the profile and leaves another child\'s allowance alone', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samRow = await rowOfPerson(w, w.persona('sam').key.pubkey);
    await w.db.putSetting(childLockSelfKey(samRow.id), '1');
    await w.db.putSetting(childLockSelfKey('someone-else'), '1');
    await startRemove(w, s, samRow.id);
    await finishRemoval(w, s, samRow.id);
    expect(await w.db.profile(samRow.id)).toBeNull();
    expect(await w.db.setting(childLockSelfKey(samRow.id))).toBeNull();
    expect(await w.db.setting(childLockSelfKey('someone-else'))).toBe('1');
    await s.close();
  });
});


describe('"Set up {name}\'s profile again" for a child profile whose key the guardian does not hold (spec 15 §3)', () => {
  it('deletes the child\'s local profile, removes its device at the last batch the guardian holds, and makes a new profile that the replay fills', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    const before = await rowOfPerson(w, samP);
    // Something Sam's profile holds that the replay must bring to the new one: a fact of the guardian's, and one of Sam's own that reached the exchange.
    await childWrites(w, before, 1);
    s.retry();
    await s.settled();
    // The guardian's key for Sam is gone (a re-key where the PIN was not known): the pass says so, and nothing can open the profile.
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(before.id)));
    s.retry();
    await s.settled();
    expect(s.state().scheduler.waiting).toContainEqual(expect.objectContaining({ what: 'child-batch', reason: 'no-escrow', profile: before.id }));
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: before.id }))).toEqual({ ok: false, reason: 'no-escrow' });

    const begun = await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: before.id, label: 'Sam on the family tablet', platform: 'web' }));
    expect(begun).toEqual({ ok: true });
    expect((await readFamilyMaking(w.db, g0.id))!.map((f) => f.kind)).toContain('remove-child');
    const again = (await s.withHost((h) => readRemoveChildProgress(h.keyStore, before.id)))!.again!;
    expect(again).toMatchObject({ label: 'Sam on the family tablet', platform: 'web' });
    s.addHostPending(`remove-${before.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, before.id, signal));
    await finishRemoval(w, s, before.id);
    expect(w.errors).toEqual([]);

    // The old profile and its device key are gone; a new profile for Sam exists, with another device, listed and bound.
    expect(await w.db.profile(before.id)).toBeNull();
    expect(w.childKeys.has(before.id)).toBe(false);
    const after = await rowOfPerson(w, samP);
    expect(after.id).toBe(again.profileId);
    expect(after.device).not.toBe(before.device);
    expect(after).toMatchObject({ role: 'child', name: 'Sam' });
    const snap = s.snapshot()!;
    expect(snap.records.at(-1)!.devices[samP]).toContain(after.device);
    // Sam is linked to this guardian: the guardian's identity closed the device at the last closing batch (spec 15 §3), so no device removal is needed.
    expect(snap.ledger.devices.get(before.device)).toMatchObject({ by: 'identity' });
    expect(snap.ledger.devices.get(after.device)).toMatchObject({ person: samP, by: null });
    // The guardian holds its key again, and nothing is left under way.
    expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(after.id)))).not.toBeNull();
    expect(await readFamilyMaking(w.db, g0.id)).toEqual([]);
    await s.close();
    // The new profile reads the family and holds what the replay brought.
    const cs = await w.open(w.tab().runtime, after);
    expect(cs.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    await cs.close();
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    s.retry();
    await s.settled();
    expect(s.state().scheduler.waiting.filter((x) => x.reason === 'no-escrow')).toEqual([]);
    await s.close();
  });

  it('with a guardian link, every child fact the guardian holds is kept: the guardian signs closing batches first, then the device is removed (spec 15 §3, 02 §2)', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    const before = await rowOfPerson(w, samP);
    // The key is gone before Sam writes (a re-key with an unknown PIN): the facts reach the exchange but nothing can batch them.
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(before.id)));
    const ids = [await childWrites(w, before, 2), await childWrites(w, before, 3)];
    s.retry();
    await s.settled();
    const held = s.snapshot()!;
    for (const id of ids) expect(held.ledger.status.get(id), 'held and accepted before').toEqual({ kind: 'accepted' });
    expect(setUpAgainLossOf(held, before)).toBeGreaterThan(0); // they are past the device's last batch
    // The first warning: nothing is lost, because the guardian holds them and signs for them.
    expect(await s.withHost((h) => setUpAgainLoss(h, w.familyPorts, before.id))).toEqual({ ok: true, lost: 0, linked: true });
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: before.id, label: 'Sam on the family tablet', platform: 'web' }))).toEqual({ ok: true });
    s.addHostPending(`remove-${before.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, before.id, signal));
    await finishRemoval(w, s, before.id);
    expect(w.errors).toEqual([]);
    // The second confirmation does not say the work is dropped.
    expect(w.confirms.find((c) => c.kind === 'remove-child-profile')).toMatchObject({ dropsUnconfirmedWork: false });
    const snap = s.snapshot()!;
    const chain = snap.ledger.chainFor(before.device, samP);
    expect(snap.ledger.devices.get(before.device)).toMatchObject({ by: 'identity', cut: `${chain.length}:${chain[chain.length - 1]!.eventId}` });
    expect(chain.at(-1)!.signer).toBe(g0.person);
    for (const id of ids) expect(snap.ledger.status.get(id), 'kept after').toEqual({ kind: 'accepted' });
    for (const n of [2, 3]) expect(snap.model.items.get(itemKey(samP, entryItem(n), 'entry'))?.result.state?.fields['text']).toBe(`Sam ${n}`);
    // The new profile holds them too.
    const after = await rowOfPerson(w, samP);
    expect(after.id).not.toBe(before.id);
    await s.close();
    const cs = await w.open(w.tab().runtime, after);
    for (const n of [2, 3]) expect(cs.snapshot()!.model.items.get(itemKey(samP, entryItem(n), 'entry'))?.result.state?.fields['text']).toBe(`Sam ${n}`);
    await cs.close();
  });

  it('without a guardian link the first warning gives the count, and only the device removal at the last batch held is possible: those facts are lost (spec 15 §3, 02 §4 rule 7)', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const samP = w.persona('sam').key.pubkey;
    await addChild(w, s, 'sam', { ...SAM, links: 'skip', persona: samP });
    const before = await rowOfPerson(w, samP);
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(before.id)));
    const ids = [await childWrites(w, before, 2), await childWrites(w, before, 3)];
    s.retry();
    await s.settled();
    expect(await s.withHost((h) => setUpAgainLoss(h, w.familyPorts, before.id))).toEqual({ ok: true, lost: 2, linked: false });
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: before.id, label: 'Sam on the family tablet', platform: 'web' }))).toEqual({ ok: true });
    s.addHostPending(`remove-${before.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, before.id, signal));
    await finishRemoval(w, s, before.id);
    expect(w.errors).toEqual([]);
    expect(w.confirms.find((c) => c.kind === 'remove-child-profile')).toMatchObject({ dropsUnconfirmedWork: true });
    const snap = s.snapshot()!;
    expect(snap.ledger.devices.get(before.device)).toMatchObject({ by: 'device' });
    for (const id of ids) expect(snap.ledger.status.get(id)).toEqual({ kind: 'beyond-cut' });
    await s.close();
  });

  it('a profile made for the child meanwhile stands: the removal ends instead of being refused for good (one profile per child)', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    const before = await rowOfPerson(w, samP);
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(before.id)));
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: before.id, label: 'Sam on the family tablet', platform: 'web' }))).toEqual({ ok: true });
    // While the removal waits, "Add a child to this device" made another profile for Sam.
    const other = await w.db.addProfile({ id: 'ee'.repeat(16), person: samP, device: 'ef'.repeat(32), role: 'child', name: 'Sam', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 2 });
    s.addHostPending(`remove-${before.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, before.id, signal));
    await finishRemoval(w, s, before.id);
    expect(w.errors).toEqual([]);
    expect(await w.db.profile(before.id)).toBeNull();
    expect((await w.db.profiles()).filter((p) => p.person === samP).map((p) => p.id)).toEqual([other.id]);
    expect(await readFamilyMaking(w.db, g0.id)).toEqual([]);
    await s.close();
  });
});

describe('a guarded flow’s ending (spec 15 §4)', () => {
  it.each(['Corrupt', 'KeyLost'])('%s is corrupt set-up, not a problem to try again and report', async (name) => {
    const onError = vi.fn(), failure = Object.assign(new Error('x'), { name });
    expect(await runGuarded(async () => { throw failure; }, { onError }, new AbortController().signal)).toEqual({ status: 'refused', detail: 'corrupt-setup' });
    expect(onError).not.toHaveBeenCalled();
  });
});
