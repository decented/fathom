import { describe, expect, it, vi } from 'vitest';
import { addChild, ADA, familyWorld, type FamilyWorld, replaceRecordHead, SAM, until } from '../../../test/fakes/family-world';
import { cryptoRng, deviceItemId, inProcessLocks, itemKey, openFathom, type Snapshot } from '../core';
import type { SessionHost } from './runtime-ports';
import { beginChildProfile, resetChildPin, runChildProfile, runGuarded, signAndSaveVersion, withChildSession } from './child-profile';
import { beginRemoveChildProfile, beginSetUpAgain, readRemoveChildProgress, runRemoveChildProfile, setUpAgainLoss } from './child-removal';
import { listingContent, sealedSlot } from './list-device';
import { clearFlow, noteFlow, readFamilyMaking } from './family-making';
import { childLockSelfKey } from './device-db';
import { publishOwn } from './exchange';
import { writerLockName } from './key-names';
import { childProfileKeyName, readDeviceKey, removeChildName } from './key-names';
import { lockChangeName, type ProfileRow, updateProfile } from './profiles';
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

/** A managing guardian whose record lists this many devices for a child, and parts that nothing may be asked of. */
function fullList() {
  const hex = (n: number): string => n.toString(16).padStart(64, '0'), device = (i: number): string => hex(100 + i), child = hex(5), manager = hex(2), touched: string[] = [], nothing = new Proxy({}, { get: (_t, name) => { touched.push(String(name)); throw new Error('touched'); } });
  const host = (devices: number) => ({ profile: { id: 'p', person: manager }, keyStore: nothing, fathom: () => ({ writable: true, snapshot: () => ({ ledger: { devices: new Map() }, records: [{ managing: manager, handoverTo: null, guardians: [{ pubkey: manager }],
    children: [{ pubkey: child, name: 'Sam' }], vaults: [{ pubkey: child, vaultId: 'ab'.repeat(16), tiers: { own: 'fa'.repeat(16) } }], devices: { [child]: Array.from({ length: devices }, (_, i) => device(i)) } }] }) }) }) as unknown as SessionHost;
  return { child, host, nothing, touched, device };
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
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'x', platform: 'web' }))).toEqual({ ok: false, reason: 'running' }); // no second request beside the first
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

  it('isn\'t begun when the child\'s list of devices in the record has no room left: nothing is made, nothing is saved', async () => {
    const { child, host, nothing, touched } = fullList();
    const begin = (devices: number) => beginChildProfile(host(devices), { db: nothing, rng: nothing } as never, { child, label: 'Sam on the tablet', platform: 'web' });
    expect(await begin(64)).toEqual({ ok: false, reason: 'too-many-devices' });
    expect(touched).toEqual([]);
    await expect(begin(63), 'with room for one more it goes on').rejects.toThrow('touched');
  });

  it('nor is a set-up-again: its new device needs a place there too, and once the old profile is gone it would be too late to say so', async () => {
    const { child, host, touched, device } = fullList();
    const old = { id: 'old', role: 'child', person: child, device: device(0) }, other = { ...old, id: 'other', device: device(1) };
    const again = (devices: number, ...rows: { id: string }[]) => beginSetUpAgain(host(devices), { db: { profile: () => Promise.resolve(old), profiles: () => Promise.resolve(rows) }, rng: cryptoRng } as never, { profileId: 'old', label: 'Sam on the tablet', platform: 'web' });
    expect(await again(64, old)).toEqual({ ok: false, reason: 'too-many-devices' });
    expect(touched).toEqual([]);
    await expect(again(63, old), 'with room for one more it goes on').rejects.toThrow('touched');
    await expect(again(64, old, other), 'where another profile of the child\'s stays no new one is made, so it needs no room').rejects.toThrow('touched');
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
      if (point !== 'after-effect:remove-child:removalSaved') return;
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
      expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `2:${chain[1]!.eventId}`, by: 'identity' });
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

describe("a child's lock taken off half-way never leaves a row the right PIN cannot answer (spec 15 §4)", () => {
  async function locked() {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const sam = await rowOfPerson(w, w.persona('sam').key.pubkey);
    const gks = await s.withHost(async (h) => h.keyStore);
    expect(await resetChildPin(w.familyPorts, gks, sam.id, { secret: '123456', kind: 'pin' })).toEqual({ ok: true });
    return { w, s, sam, gks };
  }

  it('a row that cannot be written: the PIN stays and still opens the profile', async () => {
    const { w, s, sam, gks } = await locked();
    const db = new Proxy(w.db, { get: (t, name, r) => (name === 'updateProfile' ? async () => { throw new Error('no write'); } : Reflect.get(t, name, r)) });
    await expect(resetChildPin({ ...w.familyPorts, db }, gks, sam.id, null)).rejects.toThrow('no write');
    const t = w.tab();
    expect((await t.runtime.openProfile((await w.db.profile(sam.id))!, { pin: '123456' })).ok).toBe(true);
    await t.runtime.closeProfile();
    await s.close();
  });

  it.each([
    ['a stop before the PIN goes: the open asks for the PIN and puts the row right', false],
    ['a PIN that went before the store threw: the profile opens without one', true],
  ] as const)('%s', async (_name, lands) => {
    const { w, s, sam, gks } = await locked();
    let row = '';
    const openChildKeyStore: typeof w.familyPorts.openChildKeyStore = async (args) => {
      const cks = await w.familyPorts.openChildKeyStore(args), clear = cks.clearPin!.bind(cks);
      cks.clearPin = async () => { row = (await w.db.profile(sam.id))!.lock; if (lands) await clear(); throw new Error('stopped'); };
      cks.keyState = async () => { if (!lands) throw new Error('stopped'); return 'grace'; };
      return cks;
    };
    await expect(resetChildPin({ ...w.familyPorts, openChildKeyStore }, gks, sam.id, null)).rejects.toThrow('stopped');
    expect(row).toBe('none');
    const t = w.tab(), now = (await w.db.profile(sam.id))!;
    expect(now.lock).toBe('none');
    expect((await t.runtime.openProfile(now, lands ? {} : { pin: '123456' })).ok).toBe(true);
    expect((await w.db.profile(sam.id))!.lock).toBe(lands ? 'none' : 'pin');
    await t.runtime.closeProfile();
    await s.close();
  });

  it('a PIN reset to a passphrase: the row says passphrase first, and goes back when the store refuses', async () => {
    const { w, s, sam, gks } = await locked();
    const seen: string[] = [];
    const openChildKeyStore: typeof w.familyPorts.openChildKeyStore = async (args) => {
      const cks = await w.familyPorts.openChildKeyStore(args), set = cks.setPin!.bind(cks);
      cks.setPin = async (...a) => { seen.push((await w.db.profile(sam.id))!.lock); await set(...a); };
      return cks;
    };
    const ports = { ...w.familyPorts, openChildKeyStore };
    expect(await resetChildPin(ports, gks, sam.id, { secret: 'short', kind: 'passphrase' })).toEqual({ ok: false, reason: 'weak' });
    expect((await w.db.profile(sam.id))!.lock).toBe('pin');
    expect(await resetChildPin(ports, gks, sam.id, { secret: 'a long enough phrase', kind: 'passphrase' })).toEqual({ ok: true });
    expect((await w.db.profile(sam.id))!.lock).toBe('passphrase');
    // Taken off and set again: with no secret in the store yet, a row that asked for one first could never be answered after a stop.
    expect(await resetChildPin(ports, gks, sam.id, null)).toEqual({ ok: true });
    expect(await resetChildPin(ports, gks, sam.id, { secret: 'a long enough phrase', kind: 'passphrase' })).toEqual({ ok: true });
    expect(seen).toEqual(['passphrase', 'passphrase', 'none']);
    await s.close();
  });

  it('a PIN typed while the guardian takes the lock off in another tab opens the profile, and does not write a row that asks for it', async () => {
    const { w, s, sam, gks } = await locked();
    await updateProfile(w.db, sam.id, { lock: 'none' }); // taking it off stopped before the PIN went
    const t = w.tab(), keys = t.ports.keyStoreFor;
    let off = false;
    t.ports.keyStoreFor = (id) => {
      const ks = keys(id), unlock = ks.unlockPin.bind(ks);
      if (id === sam.id) ks.unlockPin = async (pin) => {
        if (off || !(await unlock(pin))) return false;
        off = true;
        expect(await resetChildPin(w.familyPorts, gks, sam.id, null)).toEqual({ ok: true });
        return true;
      };
      return ks;
    };
    expect((await t.runtime.openProfile((await w.db.profile(sam.id))!, { pin: '123456' })).ok).toBe(true);
    expect(off).toBe(true);
    expect((await w.db.profile(sam.id))!.lock).toBe('none');
    await t.runtime.closeProfile();
    await s.close();
  });

  it('an open that cannot have its turn to put the row right goes on, and says the profile is locked by a secret its row does not name', async () => {
    const { w, s, sam } = await locked();
    await updateProfile(w.db, sam.id, { lock: 'none' });
    const now = (await w.db.profile(sam.id))!, t = w.tab();
    const held = await w.locks.tryHold(lockChangeName(sam.id)); // a frozen tab
    let r: Awaited<ReturnType<typeof t.runtime.openProfile>> | null = null;
    void t.runtime.openProfile(now, { pin: '123456' }).then((x) => (r = x));
    await until(async () => { await w.clock.advance(2_000); return r !== null; }, 'the open went on');
    expect(r).toMatchObject({ ok: true, unnamedLock: true });
    expect((await w.db.profile(sam.id))!.lock).toBe('none');
    void held!.release();
    // The next open puts it right.
    const again = await t.runtime.openProfile(now, { pin: '123456' });
    expect(again.ok && again.unnamedLock).toBeFalsy();
    expect((await w.db.profile(sam.id))!.lock).toBe('pin');
    await t.runtime.closeProfile();
    await s.close();
  });

  it('a PIN that would not go puts the old lock back', async () => {
    const { w, s, sam, gks } = await locked();
    const openChildKeyStore: typeof w.familyPorts.openChildKeyStore = async (args) => Object.assign(await w.familyPorts.openChildKeyStore(args), { clearPin: async () => { throw new Error('no'); }, keyState: async () => 'protected' as const });
    await expect(resetChildPin({ ...w.familyPorts, openChildKeyStore }, gks, sam.id, null)).rejects.toThrow('no');
    expect((await w.db.profile(sam.id))!.lock).toBe('pin');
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
      expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `${chain.length}:${chain.at(-1)!.eventId}`, by: 'identity' });
      expect(snap.ledger.facts.get(a)!.batchN).not.toBeNull();
      // One removal: the guardian's own-tier facts for the child are the device fact, one removal by the device and one by the guardian (02 §4).
      const vault = snap.records.at(-1)!.vaults.find((v) => v.pubkey === samP)!;
      const deviceFacts = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'device' && f.vaultOwner === samP);
      expect(deviceFacts.map((f) => f.content.op).sort()).toEqual(['create', 'edit', 'edit']);
      expect((await w.store(mine).events()).filter((e) => e.authored && e.v === vault.tiers['own'])).toHaveLength(3);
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
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `1:${chain[0]!.eventId}`, by: 'identity' });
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
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `2:${chain[1]!.eventId}`, by: 'identity' });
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
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ cut: `${chain.length}:${chain.at(-1)!.eventId}`, by: 'identity' });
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

  it.each(['budget', 'hidden'] as const)('a child session of the removal that runs over while it is being opened opens nothing more (%s)', async (how) => {
    const { w, s, samRow } = await withUnbatchedWork();
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: samRow.id }))).toEqual({ ok: true });
    const opened: string[] = [];
    const ports = { ...w.familyPorts,
      openChildKeyStore: async (a: Parameters<typeof w.familyPorts.openChildKeyStore>[0]) => {
        const ks = await w.familyPorts.openChildKeyStore(a);
        opened.length = 0;
        if (how === 'budget') await w.clock.advance(15_000); else w.familyEnv.set({ visible: false });
        return ks;
      },
      openStore: async (d: string) => { opened.push(d); return w.familyPorts.openStore(d); } };
    expect(await s.withHost((h) => runRemoveChildProfile(h, ports, samRow.id, new AbortController().signal))).toEqual({ status: 'waiting', cause: 'working' });
    expect(opened).toEqual([]);
    expect((await s.withHost((h) => readRemoveChildProgress(h.keyStore, samRow.id)))!.state).toBe('confirmed');
    await s.close();
  });

  it('a page hidden while the child\'s work is being sent ends the removal\'s session: no cut is taken from it', async () => {
    const { w, s, samRow } = await withUnbatchedWork();
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: samRow.id }))).toEqual({ ok: true });
    const append = w.db.append.bind(w.db);
    w.db.append = async (...a: Parameters<typeof append>) => { if (a[1]?.profile === samRow.id) w.familyEnv.set({ visible: false }); return append(...a); };
    expect(await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, samRow.id, new AbortController().signal))).toEqual({ status: 'waiting', cause: 'working' });
    expect(await s.withHost((h) => readRemoveChildProgress(h.keyStore, samRow.id))).toMatchObject({ state: 'confirmed', cut: null });
    w.familyEnv.set({ visible: true }); w.db.append = append;
    await until(async () => (await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, samRow.id, new AbortController().signal))).status === 'done', 'removed');
    await s.close();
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
    expect(await s.withHost((h) => setUpAgainLoss(h, w.familyPorts, before.id))).toEqual({ ok: true, lost: 0, linked: true, removed: false, drafts: 0 });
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
    expect(await s.withHost((h) => setUpAgainLoss(h, w.familyPorts, before.id))).toEqual({ ok: true, lost: 2, linked: false, removed: false, drafts: 0 });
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

describe('what a child writes while their profile is being removed (spec 15 §3, 02 §2)', () => {
  /** Sam's profile, whose key the guardian does not hold; "Set up again" is confirmed and the signer does not answer. The guardian then closes Fathom. */
  async function stopped() {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const sam = await rowOfPerson(w, w.persona('sam').key.pubkey);
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(sam.id)));
    const early = await childWrites(w, sam, 2);
    s.retry();
    await s.settled();
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: sam.id, label: 'Sam on the family tablet', platform: 'web' }))).toEqual({ ok: true });
    w.guardianSigner.asleep();
    const before = w.count(w.guardianSigner, 'sign_event', 4461);
    s.addHostPending(`remove-${sam.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, sam.id, signal));
    await until(() => w.count(w.guardianSigner, 'sign_event', 4461) > before, 'the closing batch is asked for');
    await s.close();
    return { w, g0, sam, early };
  }
  /** The guardian opens Fathom again, and the removal goes on. */
  async function resume(w: FamilyWorld, g0: ProfileRow, id: string): Promise<ProfileSession> {
    const s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    s.addHostPending(`remove-${id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, id, signal));
    return s;
  }

  it('after the person was told nothing is dropped, what the child writes while the signer is asleep is kept', async () => {
    const { w, g0, sam, early } = await stopped();
    expect(w.confirms.find((c) => c.kind === 'remove-child-profile')).toMatchObject({ dropsUnconfirmedWork: false });
    const late = await childWrites(w, sam, 3);
    w.guardianSigner.wake();
    const s = await resume(w, g0, sam.id);
    await finishRemoval(w, s, sam.id);
    expect(w.errors).toEqual([]);
    expect(await w.db.profile(sam.id)).toBeNull();
    for (const id of [early, late]) expect(s.snapshot()!.ledger.status.get(id)).toEqual({ kind: 'accepted' });
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile')).toHaveLength(1);
    await s.close();
  });

  it('so is what the child writes in another tab while the signer is being asked', async () => {
    const { w, g0, sam, early } = await stopped();
    const s = await resume(w, g0, sam.id);
    // Past the window in which the signer is not asked again (03 §3).
    await until(async () => { await w.clock.advance(30_000); return w.count(w.guardianSigner, 'sign_event', 4469) > 1; }, 'asked again');
    const late = await childWrites(w, sam, 3);
    w.guardianSigner.wake();
    await finishRemoval(w, s, sam.id);
    expect(w.errors).toEqual([]);
    expect(await w.db.profile(sam.id)).toBeNull();
    for (const id of [early, late]) expect(s.snapshot()!.ledger.status.get(id)).toEqual({ kind: 'accepted' });
    await s.close();
  });

  it('after the person agreed that work is dropped, a link that comes later keeps what the child goes on writing too', async () => {
    const { w, g0, sam, early } = await stopped();
    let s = await w.open(w.tab().runtime, (await w.db.profile(g0.id))!);
    // The yes was given with no link in the record.
    await s.withHost(async (h) => {
      const name = removeChildName(sam.id);
      const p = JSON.parse(new TextDecoder().decode((await h.keyStore.get(name))!)) as Record<string, unknown>;
      await h.keyStore.put(name, new TextEncoder().encode(JSON.stringify({ ...p, dropUnconfirmed: true })));
    });
    await s.close();
    const late = await childWrites(w, sam, 3);
    w.guardianSigner.wake();
    s = await resume(w, g0, sam.id);
    await finishRemoval(w, s, sam.id);
    expect(w.errors).toEqual([]);
    expect(await w.db.profile(sam.id)).toBeNull();
    expect(s.snapshot()!.ledger.status.get(early)).toEqual({ kind: 'accepted' });
    expect(s.snapshot()!.ledger.status.get(late)).toEqual({ kind: 'accepted' });
    await s.close();
  });

  it.each([false, true])('between the cut and the removal: kept after a plain yes, dropped after a yes to dropping (%s)', async (dropUnconfirmed) => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const sam = await rowOfPerson(w, w.persona('sam').key.pubkey);
    let fired = false;
    w.control.checkpoint = (point) => { if (point === 'after-persist:remove-child:closed' && !fired) { fired = true; throw new Error('stopped'); } };
    await startRemove(w, s, sam.id, { dropUnconfirmed });
    await until(() => fired, 'the cut is made');
    await s.settled();
    await s.close();
    w.control.checkpoint = null;
    w.errors.length = 0;
    const late = await childWrites(w, sam, 3);
    s = await resume(w, g0, sam.id);
    await finishRemoval(w, s, sam.id);
    expect(w.errors).toEqual([]);
    expect(await w.db.profile(sam.id)).toBeNull();
    expect(s.snapshot()!.ledger.status.get(late)).toEqual({ kind: dropUnconfirmed ? 'beyond-cut' : 'accepted' });
    await s.close();
  });
});

describe('what the removal deletes is only what the guardian agreed to (spec 15 §3)', () => {
  /** A removal of Sam's profile that stopped at `point`. */
  async function stoppedAt(point: string, input: Parameters<typeof addChild>[3] = SAM) {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', input.links === 'skip' ? { ...input, persona: w.persona('sam').key.pubkey } : input);
    const sam = await rowOfPerson(w, w.persona('sam').key.pubkey);
    let fired = point.endsWith(':begun'); // begun, and not run yet
    w.control.checkpoint = (at) => { if (at === point && !fired) { fired = true; throw new Error('stopped'); } };
    if (fired) expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: sam.id }))).toEqual({ ok: true });
    else await startRemove(w, s, sam.id);
    await until(() => fired, point);
    await s.settled();
    await s.close();
    w.control.checkpoint = null;
    w.errors.length = 0;
    const resume = async (): Promise<ProfileSession> => {
      const again = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
      again.addHostPending(`remove-${sam.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, sam.id, signal));
      return again;
    };
    return { w, g0, sam, resume, asked: () => w.confirms.filter((c) => c.kind === 'remove-child-profile') };
  }
  /** Sam saves an entry and the app stops before it reaches the exchange. */
  async function writesUnsent(w: FamilyWorld, sam: ProfileRow, n: number): Promise<string> {
    const append = w.db.append.bind(w.db);
    w.db.append = async () => { throw new Error('the app stopped'); };
    try { return await childWrites(w, sam, n); } finally { w.db.append = append; w.errors.length = 0; }
  }

  it('an entry the child saved that never reached the exchange is sent and confirmed before the profile goes', async () => {
    const { w, sam, resume, asked } = await stoppedAt('after-persist:remove-child:closed');
    const late = await writesUnsent(w, sam, 3);
    const s = await resume();
    expect(s.snapshot()!.ledger.facts.has(late)).toBe(false);
    await finishRemoval(w, s, sam.id);
    expect(await w.db.profile(sam.id)).toBeNull();
    expect(s.snapshot()!.ledger.status.get(late)).toEqual({ kind: 'accepted' });
    expect(asked()).toHaveLength(1);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it.each([true, false])('once the family has the removal, what the child wrote since is named in a new question (yes: %s)', async (yes) => {
    const { w, sam, resume, asked } = await stoppedAt('after-persist:remove-child:removed');
    await childWrites(w, sam, 3);
    w.control.confirm = () => yes;
    const s = await resume();
    await finishRemoval(w, s, sam.id);
    expect(asked()).toHaveLength(2);
    expect(asked().at(-1)).toMatchObject({ lost: 1 });
    if (yes) expect(await w.db.profile(sam.id)).toBeNull();
    else { expect(await w.db.profile(sam.id)).not.toBeNull(); expect(w.deletedStores).toEqual([]); }
    await s.close();
  });

  it.each(['after a no', 'with the removal still under way'] as const)('work batched after the cut of a saved removal is named as lost, though a batch covers it (%s)', async (how) => {
    const { w, g0, sam, resume, asked } = await stoppedAt('after-persist:remove-child:removed');
    const late = await childWrites(w, sam, 3);
    w.control.confirm = () => false;
    let s: ProfileSession;
    if (how === 'after a no') {
      s = await resume();
      await finishRemoval(w, s, sam.id);
    } else {
      // Another guardian's profile on the device has no note of this removal, so its pass sees to the child: here, this one's pass with the note put away.
      const note = (await readFamilyMaking(w.db, g0.id))![0]!;
      await clearFlow(w.db, g0.id, note);
      s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
      await until(async () => { s.retry(); await s.settled(); return s.snapshot()!.ledger.facts.get(late)?.batchN != null; }, 'the later entry is batched');
      await noteFlow(w.db, g0.id, note);
    }
    await until(async () => { s.retry(); await s.settled(); return s.snapshot()!.ledger.facts.get(late)?.batchN != null; }, 'the later entry is batched');
    const before = asked().length;
    if (how === 'after a no') expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: sam.id }))).toEqual({ ok: true });
    const out = await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, new AbortController().signal));
    expect(out).toEqual({ status: 'refused', detail: 'declined' });
    expect(asked().slice(before)).toEqual([expect.objectContaining({ lost: 1 })]);
    expect(await w.db.profile(sam.id)).not.toBeNull(); expect(w.deletedStores).toEqual([]);
    await s.close();
  });

  /** Sam's profile with no key the guardian holds, about to be set up again. */
  async function unopenable(input: Parameters<typeof addChild>[3] = SAM) {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', input);
    const sam = await rowOfPerson(w, w.persona('sam').key.pubkey);
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(sam.id)));
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: sam.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: true });
    const go = () => s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, new AbortController().signal));
    const removal = () => s.snapshot()!.ledger.devices.get(sam.device)?.by ?? null;
    return { w, g0, s, sam, go, removal, asked: () => w.confirms.filter((c) => c.kind === 'remove-child-profile') };
  }

  it('with no key that opens it, nothing of the removal is saved while the child has the profile open, and they go on saving', async () => {
    const { w, s, sam, go, removal } = await unopenable();
    const child = await w.open(w.tab().runtime, sam);
    expect(await go()).toEqual({ status: 'waiting', cause: 'child-busy' });
    expect(removal()).toBeNull();
    const kept = await child.fathom().save(entryOf(sam.person, 4, 'still writing'));
    if (!kept.ok) throw new Error(kept.reason);
    await child.settled(); await child.close();
    await until(async () => (await go()).status === 'done', 'set up again');
    expect(s.snapshot()!.ledger.status.get(kept.event.id)).toEqual({ kind: 'accepted' });
    await s.close();
  });

  it('with no key that opens it, what the child saved just before the removal is stored, and nobody has, is asked about first: after a no the family has no removal', async () => {
    const { w, s, sam, go, removal, asked } = await unopenable();
    await childWrites(w, sam, 3);
    let late: string | null = null, looks = 0;
    // The child saves one more entry, and closes the profile again, when the removal has had its last look before it asks for the closing batches.
    const openStore = w.familyPorts.openStore;
    w.familyPorts.openStore = async (d) => {
      const store = await openStore(d);
      if (d === sam.device && ++looks === 3) {
        const close = store.close.bind(store);
        store.close = async () => { store.close = close; await close(); late = await writesUnsent(w, sam, 5); };
      }
      return store;
    };
    w.control.confirm = () => asked().length < 2;
    await until(async () => (await go()).status === 'refused', 'asked again and declined');
    expect(late).not.toBeNull();
    expect(asked().at(-1)).toMatchObject({ lost: 1 });
    expect(removal()).toBeNull();
    expect(await w.db.profile(sam.id)).not.toBeNull();
    await s.close();
  });

  const draft = (id: string) => ({ id, iv: Uint8Array.of(1), data: Uint8Array.of(2), updatedAt: 1 });

  it('a draft the child has not finished is named in the question, and one begun after it in a new question', async () => {
    const w = familyWorld();
    let s = await w.open(w.main.runtime, await w.setUpGuardian());
    await addChild(w, s, 'sam', SAM);
    const sam = await rowOfPerson(w, w.persona('sam').key.pubkey);
    for (const id of ['5b', '5b.photo', '6b']) await w.store(sam).putDraft(draft(id));
    await startRemove(w, s, sam.id);
    await finishRemoval(w, s, sam.id);
    const asked = w.confirms.filter((c) => c.kind === 'remove-child-profile');
    expect(asked).toEqual([{ kind: 'remove-child-profile', name: 'Sam', person: sam.person, device: sam.device, dropsUnconfirmedWork: false, drafts: 2, keepDrafts: true }]);
    expect(await w.db.profile(sam.id)).toBeNull();
    await s.close();

    const late = await stoppedAt('after-persist:remove-child:closed');
    await late.w.store(late.sam).putDraft(draft('7b'));
    late.w.control.confirm = () => false;
    s = await late.resume();
    await finishRemoval(late.w, s, late.sam.id);
    expect(late.asked().map((c) => c.kind === 'remove-child-profile' && c.drafts)).toEqual([undefined, 1]);
    expect(late.asked().at(-1)).toMatchObject({ keepDrafts: true });
    expect(await late.w.db.profile(late.sam.id)).not.toBeNull(); expect(late.w.deletedStores).toEqual([]);
    await s.close();
  });

  it.each(['removed', 'unlinked'] as const)('says nothing of keeping a draft by saving it where that does not keep it (%s)', async (how) => {
    const { w, sam, resume, asked } = await stoppedAt(`after-persist:remove-child:${how === 'removed' ? 'removed' : 'begun'}`, how === 'removed' ? SAM : { ...SAM, links: 'skip' });
    await w.store(sam).putDraft(draft('7b'));
    w.control.confirm = () => false;
    const s = await resume();
    await finishRemoval(w, s, sam.id);
    const last = asked().at(-1)!;
    expect(last).toMatchObject({ drafts: 1 }); expect(last).not.toHaveProperty('keepDrafts');
    expect('removed' in last).toBe(how === 'removed');
    await s.close();
  });

  it('"Set up again" counts drafts as lost, and says that what is in them can\'t be known', async () => {
    const w = familyWorld();
    const s = await w.open(w.main.runtime, await w.setUpGuardian());
    await addChild(w, s, 'sam', SAM);
    const sam = await rowOfPerson(w, w.persona('sam').key.pubkey);
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(sam.id)));
    await w.store(sam).putDraft(draft('5b'));
    expect(await s.withHost((h) => setUpAgainLoss(h, w.familyPorts, sam.id))).toEqual({ ok: true, lost: 0, linked: true, removed: false, drafts: 1 });
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: sam.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: true });
    w.control.confirm = () => false;
    expect(await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, new AbortController().signal))).toEqual({ status: 'refused', detail: 'declined' });
    expect(w.confirms.at(-1)).toMatchObject({ drafts: 1, draftsSealed: true });
    await s.close();
  });

  it.each([true, false])('"Set up again" names what is lost as it is when it asks, and asks again before the device is removed when there is more (linked: %s)', async (linked) => {
    const w = familyWorld();
    const s = await w.open(w.main.runtime, await w.setUpGuardian());
    const samP = w.persona('sam').key.pubkey;
    await addChild(w, s, 'sam', linked ? SAM : { ...SAM, links: 'skip', persona: samP });
    const sam = await rowOfPerson(w, samP);
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(sam.id)));
    await writesUnsent(w, sam, 1);
    expect(await s.withHost((h) => setUpAgainLoss(h, w.familyPorts, sam.id))).toMatchObject({ lost: 1, linked });
    // Between the first warning and the question, and between the yes and the removal.
    const unsent = (n: number) => writesUnsent(w, sam, n);
    await unsent(2);
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: sam.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: true });
    w.control.checkpoint = async (at) => { if (at !== 'after-persist:remove-child:confirmed') return; w.control.checkpoint = null; await unsent(3); };
    const answers = [true, false];
    w.control.confirm = () => answers.shift()!;
    expect(await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, new AbortController().signal))).toEqual({ status: 'refused', detail: 'declined' });
    expect(w.confirms.flatMap((c) => (c.kind === 'remove-child-profile' ? [c.lost] : []))).toEqual([2, 3]);
    expect(s.snapshot()!.ledger.devices.get(sam.device)).toMatchObject({ by: null });
    expect(await w.db.profile(sam.id)).not.toBeNull(); expect(w.deletedStores).toEqual([]);
    await s.close();
  });

  it.each(['confirmed', 'closed', 'removed'])('a removal an earlier version left at %s goes on without a question when nothing more is lost', async (state) => {
    const { w, g0, sam, resume, asked } = await stoppedAt(`after-persist:remove-child:${state}`);
    const s0 = await w.open(w.tab().runtime, (await w.db.profile(g0.id))!);
    await s0.withHost(async (h) => {
      const name = removeChildName(sam.id), p = JSON.parse(new TextDecoder().decode((await h.keyStore.get(name))!)) as Record<string, unknown>;
      delete p['told'];
      await h.keyStore.put(name, new TextEncoder().encode(JSON.stringify(p)));
    });
    await s0.close();
    const s = await resume();
    await finishRemoval(w, s, sam.id);
    expect(await w.db.profile(sam.id)).toBeNull();
    expect(asked()).toHaveLength(1); expect(w.errors).toEqual([]);
    await s.close();
  });
});

describe('a child profile that will not open with the key the guardian holds (spec 15 §3)', () => {
  type Broken = 'KeyLost' | 'WrongKey' | 'no-device-key' | 'damaged-device-key' | 'unopened-device-key' | 'meta-seal';
  /** A family with Sam, whose profile no longer opens in the way named; Ada's still does. */
  async function broken(how: Broken | 'KeychainUnavailable' | 'Busy' | 'none') {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    await s.settled();
    await s.close();
    const samP = w.persona('sam').key.pubkey, sam = await rowOfPerson(w, samP);
    if (how === 'no-device-key') await w.innerOf(sam.id).delete('device');
    if (how === 'damaged-device-key') await w.innerOf(sam.id).put('device', new Uint8Array([1, 2, 3]));
    if (how === 'unopened-device-key') {
      const inner = w.innerOf(sam.id), get = inner.get.bind(inner);
      inner.get = async (name) => { if (name === 'device') throw Object.assign(new Error('does not open'), { name: 'Corrupt' }); return get(name); };
    }
    if (how === 'meta-seal') await w.innerOf(sam.id).delete('meta');
    const thrown = how === 'KeyLost' || how === 'WrongKey' || how === 'KeychainUnavailable' || how === 'Busy' ? how : null;
    const openChildKeyStore: typeof w.familyPorts.openChildKeyStore = async (args) => {
      if (thrown !== null && args.child.id === sam.id) throw Object.assign(new Error('no'), { name: thrown });
      return w.familyPorts.openChildKeyStore(args);
    };
    const ports = { ...w.familyPorts, openChildKeyStore };
    const t = w.tab();
    t.ports.openChildKeyStore = openChildKeyStore;
    s = await w.open(t.runtime, (await w.db.profile(g0.id))!);
    await s.settled();
    return { w, s, sam, samP, ports };
  }
  const setUpAgain = (s: ProfileSession, ports: FamilyWorld['familyPorts'], id: string) => s.withHost((h) => beginSetUpAgain(h, ports, { profileId: id, label: 'Sam on the family tablet', platform: 'web' }));

  it.each(['KeyLost', 'WrongKey', 'no-device-key', 'damaged-device-key', 'unopened-device-key', 'meta-seal'] as const)('set up again works as for a key the guardian does not hold, with the same confirmation: %s', async (how) => {
    const { w, s, sam, samP, ports } = await broken(how);
    // The child pass says so, which is what Settings lists the child by.
    expect(s.state().scheduler.waiting).toContainEqual(expect.objectContaining({ what: 'child-batch', reason: 'key-lost', profile: sam.id }));
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    s.addHostPending(`remove-${sam.id}`, (host, signal) => runRemoveChildProfile(host, ports, sam.id, signal));
    await finishRemoval(w, s, sam.id);
    expect(w.errors).toEqual([]);
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile')).toEqual([{ kind: 'remove-child-profile', name: 'Sam', person: samP, device: sam.device, dropsUnconfirmedWork: false }]);
    expect(await w.db.profile(sam.id)).toBeNull();
    const after = await rowOfPerson(w, samP);
    expect(after.device).not.toBe(sam.device);
    expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(sam.id)))).toBeNull();
    expect(s.snapshot()!.ledger.devices.get(sam.device)).toMatchObject({ by: 'identity' });
    await s.close();
    const cs = await w.open(w.tab().runtime, after);
    await cs.close();
  });

  it('nothing is removed when the person declines', async () => {
    const { w, s, sam, ports } = await broken('KeyLost');
    w.control.confirm = () => false;
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    expect(await s.withHost((h) => runRemoveChildProfile(h, ports, sam.id, new AbortController().signal))).toEqual({ status: 'refused', detail: 'declined' });
    expect(await w.db.profile(sam.id)).not.toBeNull();
    await s.close();
  });

  it.each(['KeychainUnavailable', 'Busy'] as const)('%s is not a lost key: the child is not listed and nothing is removed', async (how) => {
    const { w, s, sam, ports } = await broken(how);
    expect(s.state().scheduler.waiting.filter((x) => x.reason === 'key-lost')).toEqual([]);
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    expect((await s.withHost((h) => runRemoveChildProfile(h, ports, sam.id, new AbortController().signal))).status).not.toBe('done');
    expect((await s.withHost((h) => readRemoveChildProgress(h.keyStore, sam.id)))!.state).toBe('confirmed');
    expect(await w.db.profile(sam.id)).not.toBeNull();
    expect(w.childKeys.has(sam.id)).toBe(true);
    await s.close();
  });

  it.each([['KeyLost', 'child-key-lost'], ['WrongKey', 'child-key-lost'], ['no-device-key', 'child-no-device-key'], ['damaged-device-key', 'child-no-device-key']] as const)('a plain removal says the profile will not open (%s), and it can then be set up again', async (how, detail) => {
    const { w, s, sam, ports } = await broken(how);
    const run = () => s.withHost((h) => runRemoveChildProfile(h, ports, sam.id, new AbortController().signal));
    expect(await s.withHost((h) => beginRemoveChildProfile(h, ports, { profileId: sam.id }))).toEqual({ ok: true });
    expect(await run()).toEqual({ status: 'refused', detail });
    expect(await w.db.profile(sam.id)).not.toBeNull();
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    s.addHostPending(`remove-${sam.id}`, (host, signal) => runRemoveChildProfile(host, ports, sam.id, signal));
    await finishRemoval(w, s, sam.id);
    expect(await w.db.profile(sam.id)).toBeNull();
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('a profile that opens after all still asks for its closing batch: the person was told nothing held is dropped', async () => {
    const { w, s, sam, ports } = await broken('none');
    const id = await childWrites(w, sam, 7);
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    s.addHostPending(`remove-${sam.id}`, (host, signal) => runRemoveChildProfile(host, ports, sam.id, signal));
    await finishRemoval(w, s, sam.id);
    expect(w.confirms.find((c) => c.kind === 'remove-child-profile')).toMatchObject({ dropsUnconfirmedWork: false });
    expect(s.snapshot()!.ledger.status.get(id)).toEqual({ kind: 'accepted' });
    await s.close();
  });

  it('a profile that opens after all, without an item the family holds past its last batch: the second question names it, and there is no third', async () => {
    const { w, s, sam, ports } = await broken('none');
    const id = await childWrites(w, sam, 7);
    await w.store(sam).commit({ events: { del: [id] } }); // its database was put back from a copy, say
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    let asked = 0;
    w.control.confirm = (r) => r.kind !== 'remove-child-profile' || ++asked < 5;
    await until(async () => { const out = await s.withHost((h) => runRemoveChildProfile(h, ports, sam.id, new AbortController().signal)); return out.status !== 'waiting'; }, 'over');
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile').map((c) => c.kind === 'remove-child-profile' && c.lost)).toEqual([undefined, 1]);
    expect(await w.db.profile(sam.id)).toBeNull();
    await s.close();
  });

  it('a profile that opens after all but is behind on the record loses nothing the person was told is kept', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey, sam = await rowOfPerson(w, samP);
    const childrenNow = (c: Record<string, unknown>) => c['children'] as Record<string, unknown>[];
    // The record the child's profile last took has no link to this guardian, so what Sam writes then has no batch.
    let links: unknown;
    await s.withHost((h) => replaceRecordHead(w, h, (c) => { links = childrenNow(c).find((x) => x['pubkey'] === samP)!['links']; return { ...c, children: childrenNow(c).map((x) => (x['pubkey'] === samP ? { ...x, links: [] } : x)) }; }));
    await s.settled();
    const id = await childWrites(w, sam, 7);
    await s.settled();
    await s.close();
    // The key then opened nothing for a while, so the record with the link never reached that profile.
    const t = w.tab();
    t.ports.openChildKeyStore = async () => { throw Object.assign(new Error('no'), { name: 'KeyLost' }); };
    s = await w.open(t.runtime, (await w.db.profile(g0.id))!);
    await s.withHost((h) => replaceRecordHead(w, h, (c) => ({ ...c, children: childrenNow(c).map((x) => (x['pubkey'] === samP ? { ...x, links } : x)) })));
    await s.settled();
    expect(s.snapshot()!.ledger.status.get(id), 'held before').toEqual({ kind: 'accepted' });

    expect(await setUpAgain(s, w.familyPorts, sam.id)).toEqual({ ok: true });
    s.addHostPending(`remove-${sam.id}`, (host, signal) => runRemoveChildProfile(host, w.familyPorts, sam.id, signal));
    await finishRemoval(w, s, sam.id);
    expect(w.errors).toEqual([]);
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile')).toEqual([expect.objectContaining({ dropsUnconfirmedWork: false })]);
    expect(s.snapshot()!.ledger.status.get(id)).toEqual({ kind: 'accepted' });
    await s.close();
  });

  it('a guardian link that goes after the person was told nothing is dropped stops the removal instead of dropping it', async () => {
    const { w, s, sam, samP, ports } = await broken('KeyLost');
    await childWrites(w, sam, 7);
    s.retry();
    await s.settled();
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    const run = () => s.withHost(async (h) => {
      w.control.checkpoint = async (point) => {
        if (point !== 'after-persist:remove-child:confirmed') return;
        w.control.checkpoint = null;
        await replaceRecordHead(w, h, (c) => ({ ...c, children: (c['children'] as Record<string, unknown>[]).map((x) => (x['pubkey'] === samP ? { ...x, links: [] } : x)) }));
      };
      return runRemoveChildProfile(h, ports, sam.id, new AbortController().signal);
    });
    expect(await run()).toEqual({ status: 'refused', detail: 'child-link-gone' });
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile')).toEqual([expect.objectContaining({ dropsUnconfirmedWork: false })]);
    expect(await w.db.profile(sam.id)).not.toBeNull();
    // Asked again, the person is told, and can choose to.
    expect(await setUpAgain(s, ports, sam.id)).toEqual({ ok: true });
    s.addHostPending(`remove-${sam.id}`, (host, signal) => runRemoveChildProfile(host, ports, sam.id, signal));
    await finishRemoval(w, s, sam.id);
    expect(w.confirms.filter((c) => c.kind === 'remove-child-profile').at(-1)).toMatchObject({ dropsUnconfirmedWork: true });
    expect(await w.db.profile(sam.id)).toBeNull();
    await s.close();
  });

  it("resetting its lock says the key is gone, and changes no row", async () => {
    const { w, s, sam, ports } = await broken('KeyLost');
    const gks = await s.withHost(async (h) => h.keyStore);
    await updateProfile(w.db, sam.id, { lock: 'pin' });
    expect(await resetChildPin(ports, gks, sam.id, null)).toEqual({ ok: false, reason: 'key-lost' });
    expect(await resetChildPin(ports, gks, sam.id, { secret: '123456', kind: 'pin' })).toEqual({ ok: false, reason: 'key-lost' });
    expect((await w.db.profile(sam.id))!.lock).toBe('pin');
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

describe('the next record version every flow signs (`signAndSaveVersion`, spec 01 §3)', () => {
  const bob = { pubkey: 'ab'.repeat(32), name: 'Bob', colour: 'green' };
  const withBob = (c: Record<string, unknown>) => ({ ...c, guardians: [...(c['guardians'] as unknown[]), bob] });
  const DEVICE = 'cd'.repeat(32);
  /** Lists `DEVICE` for the guardian with a slot sealed in the KeyStore, read again for each run as after a restart (as the listing flows and the re-key do). */
  async function world() {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const slot = () => s.withHost((h) => sealedSlot(h.keyStore, 'test-slot'));
    const run = () => s.withHost(async (h) => signAndSaveVersion(h, w.familyPorts, new AbortController().signal, await sealedSlot(h.keyStore, 'test-slot'), (prev, rec) => listingContent(prev, rec, g.person, DEVICE), 'test'));
    /** Stops the run at `point`, as a crash or a lock would. */
    const stopAt = (point: string) => { w.control.checkpoint = (p) => { if (p === point) { w.control.checkpoint = null; throw new Error('stopped'); } }; };
    const asked = () => w.count(w.guardianSigner, 'sign_event', 4464);
    return { w, g, s, slot, run, stopAt, asked, head: () => s.snapshot()!.records.at(-1)! };
  }

  it.each(['after-persist:test-template', 'after-sign:test'])('a run stopped at %s builds again when another record of the same version was accepted meanwhile', async (point) => {
    const { w, g, s, run, stopAt, head } = await world();
    stopAt(point);
    await expect(run()).rejects.toThrow('stopped');
    await s.withHost((h) => replaceRecordHead(w, h, withBob));
    const ev = await run();
    expect(head()).toMatchObject({ version: 3, eventId: ev.id });
    expect(head().guardians).toContainEqual(bob);
    expect(head().devices[g.person]).toContain(DEVICE);
    await s.close();
  });

  it('a signed version kept over a record that lost is not saved: the next run builds and signs on the winner', async () => {
    const { w, s, slot, run, head } = await world();
    w.control.checkpoint = async (p) => {
      if (p !== 'after-sign:test') return;
      w.control.checkpoint = null;
      await s.withHost((h) => replaceRecordHead(w, h, withBob));
    };
    await expect(run()).rejects.toMatchObject({ outcome: { status: 'waiting', cause: 'working' } });
    expect(head().version).toBe(2);
    expect((await slot()).get()!.wire).not.toBeNull();
    await run();
    expect(head().version).toBe(3);
    expect(head().guardians).toContainEqual(bob);
    await s.close();
  });

  it('keeps the template while the accepted record is the one it was built on: the same event is asked for', async () => {
    const { w, s, slot, run, stopAt, head } = await world();
    stopAt('after-persist:test-template');
    await expect(run()).rejects.toThrow('stopped');
    const kept = (await slot()).get()!;
    expect(kept.base).toBe(head().eventId);
    await w.clock.advance(60_000);
    expect((await run()).created_at).toBe(kept.createdAt);
    await s.close();
  });

  it('a caller that confirmed against another record is stopped before anything is kept or signed; one whose version is already accepted is not', async () => {
    const { w, g, s, slot, run, asked, head } = await world();
    const on = (expected: string) => s.withHost(async (h) => signAndSaveVersion(h, w.familyPorts, new AbortController().signal, await sealedSlot(h.keyStore, 'test-slot'), (prev, rec) => listingContent(prev, rec, g.person, DEVICE), 'test', expected));
    const before = asked(), old = s.snapshot()!.records[0]!.eventId;
    await expect(on(old)).rejects.toMatchObject({ outcome: { status: 'waiting', cause: 'working' } });
    expect(asked()).toBe(before);
    expect((await slot()).get()).toBeNull();
    expect(head().version).toBe(2);
    const done = await run();
    expect((await on(old)).id).toBe(done.id);
    expect(asked()).toBe(before + 1);
    await s.close();
  });

  it('builds a template again when it was kept before its base was', async () => {
    const { w, s, slot, run, stopAt, asked, head } = await world();
    stopAt('after-persist:test-template');
    await expect(run()).rejects.toThrow('stopped');
    const { base: _base, ...old } = (await slot()).get()!;
    void _base;
    await (await slot()).put(old);
    expect((await slot()).get()).toEqual(old);
    await w.clock.advance(60_000);
    const before = asked();
    expect((await run()).created_at).toBe(old.createdAt + 60);
    expect(asked()).toBe(before + 1);
    expect(head().version).toBe(3);
    await s.close();
  });
});
