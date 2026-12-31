import { describe, expect, it, vi } from 'vitest';
import { ADA, addChild, addFinished, familyWorld, type FamilyWorld, receiveRecordHead, replaceRecordHead, SAM, startAdd, until } from '../../../test/fakes/family-world';
import { deviceItemId, HEX64, itemKey, parseWire, readFactTags, readRootsIndex, type Snapshot, verifySignedEvent } from '../core';
import { type AddChildInput, type AddChildProgress, addChildStatus, beginAddChild, cancelAddChild, childLinkStates, readAddChild, runAddChild, settleAddNote } from './family';
import { ADD_CHILD_NAME, childLocksName, childProfileKeyName, childProfileProgressName, readClientLinksKey, readSealedJson, removeChildName, writeSealedJson } from './key-names';
import { utf8 } from '../core';
import { migrateChildLocks } from './child-locks';
import { type ProfileRow, updateProfile } from './profiles';
import { beginChildProfile, refreshLocalChildAudienceKeys, runChildProfile, unlistedChildProfile } from './child-profile';
import { beginRemoveChildProfile, beginSetUpAgain, readRemoveChildProgress, runRemoveChildProfile } from './child-removal';
import { noteFlow, readFamilyMaking } from './family-making';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import { useBiometric } from '../ui/settings/applock';
import { childKeyView } from '../ui/settings/child-keys';
import { CHILD_SIGNER_PERMS } from '../platform/browser/signer';

// Spec 01 §5 (adding a child), 01 §2 (confirming in Fathom), 04 §3 (the child's vault), 02 §3 (child devices, Heartwood without the phone-served route),
// 06 §6 (vault.config), 15 §3 (a child profile on this device). M2 plan Task 9. Test PINs are 123456.

const rowOfPerson = async (w: FamilyWorld, person: string): Promise<ProfileRow> => (await w.db.profiles()).find((p) => p.person === person)!;

describe('add a child with a profile on this device (spec 01 §5, 02 §3, 15 §3)', () => {
  it('signs one link, makes the vault and one record version, saves the facts and makes the child profile', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const before = w.guardianSigner.requests.length;
    await addChild(w, s, 'sam', SAM);
    expect(w.errors).toEqual([]);

    const snap = s.snapshot() as Snapshot;
    const sam = w.persona('sam').key.pubkey;
    const rec = snap.records.at(-1)!;
    // One new record version, signed by the managing guardian: the child, its vault (own and keepers) and its device.
    expect(snap.records.map((r) => r.version)).toEqual([1, 2, 3]);
    expect(rec.children).toHaveLength(1);
    expect(rec.children[0]).toMatchObject({ pubkey: sam, name: 'Sam', birth: '2016-04', colour: 'teal' });
    const samRow = await rowOfPerson(w, sam);
    expect(rec.devices[sam]).toEqual([samRow.device]);
    const vault = rec.vaults.find((v) => v.pubkey === sam)!;
    expect(Object.keys(vault.tiers).sort()).toEqual(['keepers', 'own']);
    expect(vault.rootN).toBe(1);
    // The guardian link is the child's, names this guardian and the family, and verifies (spec 01 §3).
    expect(rec.children[0]!.links).toHaveLength(1);
    expect(rec.children[0]!.links[0]).toMatchObject({ child: sam, guardian: g.person, familyId: rec.familyId });

    // Requests: the guardian signed exactly one more record (4464); the child's persona was paired once with the child ceiling and signed exactly one 4465.
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(3);
    expect(w.guardianSigner.requests.slice(before).filter((r) => r.method !== 'connect').map((r) => r.kind)).toEqual([4464]);
    const persona = w.persona('sam');
    expect(persona.signer.pairings).toEqual([{ clientPubkey: expect.stringMatching(HEX64), perms: [...CHILD_SIGNER_PERMS] }]);
    expect(persona.signer.requests.filter((r) => r.method !== 'connect').map((r) => [r.method, r.kind])).toEqual([['sign_event', 4465]]);
    expect(persona.closed).toHaveLength(1); // the session is closed again
    // The client key is the guardian device's stable `client:links` key (spec 01 §5 step 2), made once.
    const gks = w.keyStoreFor(g.id);
    await gks.unlockGrace();
    expect(persona.signer.pairings[0]!.clientPubkey).toBe((await readClientLinksKey(gks))!.pubkey);
    // One confirmation, naming the change (spec 01 §2).
    expect(w.confirms).toEqual([{ kind: 'add-child', name: 'Sam', birth: '2016-04', colour: 'teal', guardians: ['Alex'], links: 'sign', profile: true }]);
    expect(w.childUris).toHaveLength(1);

    // The facts: the child's vault.config under keepers; the child's device fact in own; both written by the guardian's device.
    const cfg = snap.model.items.get(itemKey(sam, vault.vaultId, 'vault.config'))!;
    expect(cfg.result.state!.fields['vault']).toBe(vault.vaultId);
    const events = await w.store(g).events();
    const tierOf = (id: string) => events.find((e) => e.id === id)!.v;
    const cfgId = [...snap.ledger.facts.values()].find((f) => f.content.type === 'vault.config' && f.vaultOwner === sam)!;
    expect(cfgId.tierName).toBe('keepers');
    expect(tierOf(cfgId.id)).toBe(vault.tiers['keepers']);
    const dev = [...snap.ledger.facts.values()].find((f) => f.content.type === 'device' && f.vaultOwner === sam)!;
    expect(dev.tierName).toBe('own');
    expect(dev.author).toBe(g.device);
    expect(dev.content.item).toBe(deviceItemId(samRow.device));
    expect(snap.ledger.devices.get(samRow.device)).toMatchObject({ person: sam });

    // The vault: one root in the guardian's KeyStore, never published. The root locks are in the guardian's database (core's `storeChildRootLocks`, spec 04 §3,
    // 05 §9) so the export carries them: the guardian's own vault's lock, the guardian's own lock to the child's vault (stored before the record lists it, 01 §5 step 3) and core's locks to the guardian and to the child's identity. None is in the
    // exchange and no stopgap value is left in the KeyStore.
    expect(await readRootsIndex(gks, vault.vaultId)).toEqual([vault.rootFp]);
    expect([...w.innerOf(g.id).names].filter((n) => n.startsWith(`root:${vault.vaultId}`))).toHaveLength(1);
    expect(await gks.get(childLocksName(vault.vaultId))).toBeNull();
    expect([...w.innerOf(g.id).names].filter((n) => n.startsWith('childlocks:'))).toEqual([]);
    const locks = (await w.store(g).events()).filter((e) => e.kind === 1059);
    expect(locks).toHaveLength(4);
    const addressees = locks.map((l) => (JSON.parse(l.wire) as { tags: string[][] }).tags.find((t) => t[0] === 'p')![1]);
    expect(addressees.filter((a) => a === sam)).toHaveLength(1);
    expect(addressees.filter((a) => a === g.person)).toHaveLength(3);
    const exchangeRows = await w.db.after(0);
    expect(exchangeRows.every((r) => r.kind === 'blob' || JSON.parse(r.wire).kind === 4460)).toBe(true);
    for (const l of locks) expect(exchangeRows.some((r) => r.kind === 'event' && r.wire === l.wire)).toBe(false);

    // The child profile: a registry row anchored to the managing guardian, escrow in the guardian's KeyStore, the guardian's lock now mandatory.
    expect(samRow).toMatchObject({ role: 'child', name: 'Sam', colour: 'teal', lock: 'none', familyId: rec.familyId, anchor: g.person, setup: null });
    expect(await gks.get(childProfileKeyName(samRow.id))).not.toBeNull();
    const grow = (await w.db.profile(g.id))!;
    expect(grow).toMatchObject({ role: 'guardian', lockRequired: true });
    expect(await readAddChild(gks)).toBeNull();
    await s.close();
  });
});

describe('a same-version record that arrives while a child is being added (spec 01 §3)', () => {
  const bob = { pubkey: 'ab'.repeat(32), name: 'Bob', colour: 'green' };
  it.each(['after-persist:add-child-template', 'after-sign:add-child'])('at %s: the version is built again on the record that won, and keeps its member', async (at) => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const { profile: _unused, ...noProfile } = SAM;
    void _unused;
    const signal = new AbortController().signal;
    await s.withHost(async (h) => {
      w.control.nextPersona = 'sam';
      expect(await beginAddChild(h, w.familyPorts, noProfile)).toEqual({ ok: true });
      w.control.checkpoint = async (point) => {
        if (point !== at) return;
        w.control.checkpoint = null;
        await replaceRecordHead(w, h, (c) => ({ ...c, guardians: [...(c['guardians'] as unknown[]), bob] }));
      };
      expect(await runAddChild(h, w.familyPorts, signal)).toEqual({ status: 'waiting', cause: 'working' });
      expect(h.fathom().snapshot()!.records.map((r) => r.version)).toEqual([1, 2]);
      expect(await runAddChild(h, w.familyPorts, signal)).toEqual({ status: 'done' });
    });
    const rec = s.snapshot()!.records.at(-1)!;
    expect(rec.version).toBe(3);
    expect(rec.guardians).toContainEqual(bob);
    expect(rec.children.map((c) => c.name)).toEqual(['Sam']);
    // Spec 01 §3: one link per guardian, the one the winner added included; the person was asked again, with that guardian named.
    expect(rec.guardians.map((x) => childLinkStates(rec, x.pubkey)[0]!.linked)).toEqual([true, true]);
    expect(w.confirms.map((c) => c.kind === 'add-child' && c.guardians)).toEqual([['Alex'], ['Alex', 'Bob']]);
    expect(w.persona('sam').signer.count('sign_event', 4465)).toBe(2);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  /** An add that is run by hand, so each run's outcome is seen. */
  async function begun(asked: AddChildInput | ((w: FamilyWorld) => AddChildInput) = SAM) {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const input = typeof asked === 'function' ? asked(w) : asked;
    const s = await w.open(w.main.runtime, g);
    const run = () => s.withHost((h) => runAddChild(h, w.familyPorts, new AbortController().signal));
    const begin = () => s.withHost((h) => beginAddChild(h, w.familyPorts, input));
    const cancel = () => s.withHost((h) => cancelAddChild(h, w.familyPorts));
    const progress = () => s.withHost((h) => readAddChild(h.keyStore));
    const replace = (change: (c: Record<string, unknown>) => Record<string, unknown>) => s.withHost((h) => replaceRecordHead(w, h, change));
    const receive = (change: (c: Record<string, unknown>) => Record<string, unknown>) => s.withHost((h) => receiveRecordHead(w, h, change));
    /** Does `act` once, when a run reaches `point`. */
    const once = (point: string, act: () => unknown): void => {
      w.control.checkpoint = async (at) => {
        if (at !== point) return;
        w.control.checkpoint = null;
        await act();
      };
    };
    w.control.nextPersona = 'sam';
    expect(await begin()).toEqual({ ok: true });
    /** Nothing of the add is left: no progress, no noted flow, no child profile keys, and the guardian's lock is as it was. */
    const nothingLeft = async (versions = [1, 2], begunProfile: string | null = null) => {
      expect(await progress()).toBeNull();
      expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
      const made = [...w.innerOf(g.id).names].filter((n) => n.startsWith('childprofile:')); // every name ever written
      if (begunProfile === null) expect(made).toEqual([]);
      else expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(begunProfile)))).toBeNull();
      expect(w.childKeys.size).toBe(0);
      expect((await w.db.profile(g.id))!.lockRequired).not.toBe(true);
      expect(s.snapshot()!.records.map((r) => r.version)).toEqual(versions);
    };
    return { w, g, s, run, begin, cancel, progress, replace, receive, once, nothingLeft };
  }
  /** An add stopped with its version built, on a record another one then replaced by `change`. */
  async function replacedUnder(input: Parameters<typeof beginAddChild>[2], change: (w: FamilyWorld) => (c: Record<string, unknown>) => Record<string, unknown>) {
    const add = await begun(input);
    add.once('after-persist:add-child-template', () => add.replace(change(add.w)));
    expect(await add.run()).toEqual({ status: 'waiting', cause: 'working' });
    return add;
  }
  const crash = (): never => { throw Object.assign(new Error('the app stopped'), { name: 'AbortError' }); };
  /** The record as it would be without Sam. */
  const withoutSam = (w: FamilyWorld) => (c: Record<string, unknown>) => {
    const pubkey = w.persona('sam').key.pubkey, others = (list: unknown) => (list as { pubkey: string }[]).filter((x) => x.pubkey !== pubkey);
    const { [pubkey]: _devices, ...devices } = c['devices'] as Record<string, unknown>;
    void _devices;
    return { ...c, children: others(c['children']), vaults: others(c['vaults']), devices };
  };
  /** The record with Sam added by another device, under a vault of its own. */
  const samElsewhere = (w: FamilyWorld) => (c: Record<string, unknown>) => {
    const pubkey = w.persona('sam').key.pubkey, rest = withoutSam(w)(c);
    return { ...rest, children: [{ pubkey, name: 'Sam', colour: 'teal', birth: '2016-04', links: [] }],
      vaults: [...rest.vaults, { pubkey, vault_id: '1c'.repeat(16), root_fp: '2c'.repeat(32), root_n: 1, tiers: { own: '3c'.repeat(16), keepers: '4c'.repeat(16) } }] };
  };
  const withBob = () => (c: Record<string, unknown>) => ({ ...c, guardians: [...(c['guardians'] as unknown[]), bob] });

  it('asks about the new guardian once, however often the child\'s signer then has to be tried', async () => {
    const { w, s, run } = await replacedUnder(SAM, withBob);
    w.control.nextPersona = null; // the pairing fails
    await run();
    await run();
    expect(w.confirms).toHaveLength(2);
    w.control.nextPersona = 'sam';
    expect(await run()).toEqual({ status: 'done' });
    expect(w.confirms.filter((c) => c.kind === 'add-child')).toHaveLength(2);
    expect(childLinkStates(s.snapshot()!.records.at(-1)!, bob.pubkey)).toMatchObject([{ linked: true }]);
    await s.close();
  });

  it('a no to the new guardian gives the add up, signing nothing more', async () => {
    const { w, s, run, nothingLeft } = await replacedUnder(SAM, withBob);
    w.control.confirm = () => false;
    const asked = w.count(w.guardianSigner, 'sign_event', 4464);
    expect(await run()).toEqual({ status: 'refused', detail: 'declined' });
    expect(w.persona('sam').signer.count('sign_event', 4465)).toBe(1);
    expect(w.count(w.guardianSigner, 'sign_event', 4464)).toBe(asked);
    await nothingLeft();
    await s.close();
  });

  it('ends as added on another device when the record that won lists the child under another vault, and leaves nothing half done', async () => {
    const { w, g, s, run, nothingLeft } = await replacedUnder(SAM, samElsewhere);
    const { vaultId, rootFp } = (await s.withHost((h) => readAddChild(h.keyStore)))!;
    expect(await run()).toEqual({ status: 'refused', detail: 'added-elsewhere' });
    await nothingLeft();
    expect(s.snapshot()!.records.at(-1)!.vaults.map((v) => v.vaultId)).toContain('1c'.repeat(16));
    // The unused vault's root stays, with its lock to the guardian (beside the lock of the guardian's own vault): no record names the vault, and no fact was written under it.
    expect([...w.innerOf(g.id).names]).toContain(`root:${vaultId}:${rootFp}`);
    expect((await w.store(g).events()).filter((e) => e.kind === 1059)).toHaveLength(2);
    expect([...s.snapshot()!.ledger.facts.values()].filter((f) => f.vaultOwner !== g.person)).toEqual([]);
    expect(await run()).toEqual({ status: 'done' });
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('can be given up while no accepted record lists its vault, so an add whose missing link can\'t be signed is no dead end', async () => {
    const { w, s, run, begin, cancel, progress, nothingLeft } = await replacedUnder(SAM, withBob);
    w.control.nextPersona = null; // the child's Signet can't be reached
    await run();
    expect((await progress())!.state).toBe('vaulted');
    // Another tab writes: this one can't tell what was accepted there.
    expect(await s.withHost((h) => cancelAddChild({ keyStore: h.keyStore, profile: h.profile, fathom: () => ({ ...h.fathom(), writable: false, snapshot: () => h.fathom().snapshot() }) }, w.familyPorts))).toEqual({ ok: false, reason: 'read-only' });
    expect(await cancel()).toEqual({ ok: true });
    await nothingLeft();
    expect(await begin()).toEqual({ ok: true });
    await s.close();
  });

  it('is too late to give up when the version was accepted while the cancel stopped the run', async () => {
    const { w, s, run, cancel, progress, once } = await begun();
    let given: ReturnType<typeof cancel> | null = null;
    once('after-effect:add-child:recorded', () => { given = cancel(); });
    expect(await run()).toEqual({ status: 'waiting', cause: 'working' });
    expect(await given).toEqual({ ok: false, reason: 'too-late' });
    expect((await progress())!.state).toBe('vaulted');
    expect(await run()).toEqual({ status: 'done' });
    expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('builds its version again when the accepted one is replaced before the rest is done, one step back in a run', async () => {
    const { w, s, run, progress, replace, once } = await begun();
    once('after-persist:add-child:recorded', () => replace(withoutSam(w)));
    expect(await run()).toEqual({ status: 'waiting', cause: 'working' });
    expect(await progress()).toMatchObject({ state: 'vaulted', record: null });
    expect(s.snapshot()!.records.at(-1)!.children).toEqual([]);
    expect(await run()).toEqual({ status: 'done' });
    expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('ends as added on another device when the record that replaced its accepted version lists the child under another vault', async () => {
    const { w, s, run, begin, replace, once, progress } = await begun({ ...SAM, profile: undefined });
    once('after-persist:add-child:recorded', () => replace(samElsewhere(w)));
    expect(await run()).toEqual({ status: 'waiting', cause: 'working' });
    expect(await run()).toEqual({ status: 'refused', detail: 'added-elsewhere' });
    expect(await progress()).toBeNull();
    expect(await begin()).toEqual({ ok: true });
    await s.close();
  });

  describe.each(['after-persist:add-child:saved', 'after-effect:child-profile:deviceFact', 'after-persist:child-profile:deviceFact', 'after-persist:child-profile:rowed', 'after-effect:child-profile:replayed'])('replaced while the child\'s profile is being made (%s)', (at) => {
    it('goes back a step too, and finishes with the child listed and the profile made', async () => {
      const { w, g, s, run, receive, once, progress } = await begun();
      once(at, async () => { await receive(withoutSam(w)); crash(); });
      expect(await run()).toEqual({ status: 'waiting', cause: 'working' });
      expect(await run()).toEqual({ status: 'waiting', cause: 'working' });
      expect(await progress()).toMatchObject({ state: 'vaulted', record: null });
      expect(await run()).toEqual({ status: 'done' });
      expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
      expect((await w.db.profiles()).map((p) => p.role).sort()).toEqual(['child', 'guardian']);
      expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
      expect(w.errors).toEqual([]);
      await s.close();
    });

    it('can then be given up, with nothing left of the profile that was begun', async () => {
      const { w, s, run, cancel, begin, progress, receive, once, nothingLeft } = await begun();
      once(at, async () => { await receive(withoutSam(w)); crash(); });
      await run();
      await run();
      const { childProfileId } = (await progress())!, made = (await w.db.profile(childProfileId!))?.device;
      expect(await cancel()).toEqual({ ok: true });
      if (made !== undefined) expect(w.deletedStores).toContain(made);
      expect(w.confirms.filter((c) => c.kind === 'remove-child-profile')).toEqual([]);
      await nothingLeft([1, 2, 3], childProfileId);
      expect((await w.db.profiles()).map((p) => p.role)).toEqual(['guardian']);
      expect(await begin()).toEqual({ ok: true });
      await s.close();
    });
  });

  /** An add stopped just before its end, whose record was then replaced; the child has opened the profile meanwhile and written an entry. */
  async function writtenIn(change: (w: FamilyWorld) => (c: Record<string, unknown>) => Record<string, unknown>) {
    const add = await begun(), { w } = add;
    add.once('after-effect:child-profile:replayed', crash);
    await add.run();
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const child = await w.open(w.tab().runtime, row);
    const saved = await child.fathom().saveMany([{ vaultOwner: row.person, tierName: 'own', content: { type: 'entry', item: '5a'.repeat(16), op: 'create', set: { date: '2026-01-02', mode: 'write', text: 'I made a den' } } }]);
    expect(saved.ok).toBe(true);
    await child.settled();
    await child.close();
    await add.receive(change(w));
    const asked = () => w.confirms.filter((c) => c.kind === 'remove-child-profile');
    const written = async () => (await w.familyPorts.openStore(row.device)).events().then((all) => all.some((e) => e.authored && e.author === row.device));
    /** The add is over, and what the child wrote is where it was: the profile opens, with its key held, so the guardian's lock stays mandatory. */
    const keptWhole = async () => {
      expect(await add.progress()).toBeNull(); expect(await readFamilyMaking(w.db, add.g.id)).toEqual([]);
      expect(await written()).toBe(true); expect(w.deletedStores).toEqual([]); expect(asked()).toEqual([]);
      expect(await add.s.withHost((h) => h.keyStore.get(childProfileKeyName(row.id)))).not.toBeNull();
      expect((await w.db.profile(add.g.id))!.lockRequired).toBe(true);
      const again = await w.open(w.tab().runtime, row);
      expect([...again.snapshot()!.model.items.values()].some((x) => x.result.state?.fields['text'] === 'I made a den')).toBe(true);
      await again.close();
      expect(unlistedChildProfile(add.s.snapshot()!, (await w.db.profile(row.id))!)).toBe(true);
    };
    const remove = async () => {
      expect(await add.s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }))).toEqual({ ok: true });
      return add.s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, row.id, new AbortController().signal));
    };
    return { ...add, row, asked, written, keptWhole, remove };
  }

  it('given up after the child has written in the profile, leaves it whole; only a removal the guardian confirms deletes it', async () => {
    const { w, g, s, run, cancel, begin, asked, written, row, keptWhole, remove } = await writtenIn(withoutSam);
    await run();
    expect(await cancel()).toEqual({ ok: true });
    await keptWhole();
    w.control.confirm = () => false;
    expect(await remove()).toEqual({ status: 'refused', detail: 'declined' });
    expect(asked()).toEqual([{ kind: 'remove-child-profile', name: 'Sam', person: row.person, device: row.device, dropsUnconfirmedWork: true, unlisted: true }]);
    expect(await written()).toBe(true);
    w.control.confirm = () => true;
    expect(await remove()).toEqual({ status: 'done' });
    expect(w.deletedStores).toContain(row.device); expect(await w.db.profile(row.id)).toBeNull(); expect(w.childKeys.size).toBe(0);
    expect((await w.db.profile(g.id))!.lockRequired).not.toBe(true);
    expect(s.snapshot()!.records.map((r) => r.version)).toEqual([1, 2, 3]);
    expect(await begin()).toEqual({ ok: true }); expect(w.errors).toEqual([]);
    await s.close();
  });

  it('leaves it whole also when the record lists the child under another vault, and is over: nothing is asked again and another child can be added', async () => {
    const { s, run, begin, keptWhole, remove } = await writtenIn(samElsewhere);
    await run();
    expect(await run()).toEqual({ status: 'refused', detail: 'added-elsewhere' });
    await keptWhole();
    expect(await run()).toEqual({ status: 'done' });
    expect(await remove()).toEqual({ status: 'done' });
    expect(await begin()).toEqual({ ok: true });
    await s.close();
  });

  it('counts a draft the child has not saved as written', async () => {
    const { w, s, run, cancel, progress, receive, once } = await begun();
    once('after-effect:child-profile:replayed', crash);
    await run();
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!, store = await w.familyPorts.openStore(row.device);
    vi.spyOn(store, 'draftIds').mockResolvedValue(['6b'.repeat(16)]);
    await receive(withoutSam(w));
    await run();
    expect(await cancel()).toEqual({ ok: true });
    expect(await progress()).toBeNull(); expect(w.deletedStores).toEqual([]); expect(await w.db.profile(row.id)).not.toBeNull();
    await s.close();
  });

  it('given up, and stopped before the keys of an empty profile are gone, is only cleared by the next run', async () => {
    const { w, s, run, cancel, progress, receive, once } = await begun();
    once('after-effect:child-profile:replayed', crash);
    await run();
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    await receive(withoutSam(w));
    await run();
    const keyStoreFor = w.familyPorts.keyStoreFor;
    w.familyPorts.keyStoreFor = () => { throw new Error('the app stopped'); };
    await expect(cancel()).rejects.toThrow('the app stopped');
    expect(w.deletedStores).toEqual([row.device]); expect((await progress())!.givenUp).toBe(true);
    w.familyPorts.keyStoreFor = keyStoreFor;
    expect(await run()).toEqual({ status: 'done' });
    expect(await progress()).toBeNull(); expect(await w.db.profile(row.id)).toBeNull(); expect(w.childKeys.size).toBe(0);
    await s.close();
  });

  it('can still be removed when the guardian no longer holds its key, and is not offered to be set up again', async () => {
    const { w, s, run, cancel, row, remove } = await writtenIn(withoutSam);
    await run(); await cancel();
    await s.withHost((h) => h.keyStore.delete(childProfileKeyName(row.id)));
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: row.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: false, reason: 'not-a-child-profile' });
    expect(await remove()).toEqual({ status: 'done' });
    expect(await w.db.profile(row.id)).toBeNull(); expect(w.deletedStores).toContain(row.device);
    await s.close();
  });

  it.each(['finished', 'given up'] as const)('can be removed after a stop between the end of an add\'s progress and its noted flow (%s)', async (how) => {
    const { w, g, s, run, cancel } = how === 'finished' ? await begun() : await writtenIn(withoutSam);
    if (how === 'given up') await run();
    const put = w.db.putSetting.bind(w.db);
    let armed = true;
    w.db.putSetting = async (k, v) => { if (armed && k.startsWith('family-making') && v === null) { armed = false; throw new Error('stopped'); } return put(k, v); };
    await (how === 'finished' ? run() : cancel()).catch(() => undefined);
    w.db.putSetting = put;
    expect(armed).toBe(false); expect((await readFamilyMaking(w.db, g.id))!.map((f) => f.kind)).toEqual(['add-child']); // the note is left, with nothing behind it
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }))).toEqual({ ok: true });
    await until(async () => (await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, row.id, new AbortController().signal))).status === 'done', 'removed');
    expect(await w.db.profile(row.id)).toBeNull(); expect(w.deletedStores).toContain(row.device); expect(w.childKeys.size).toBe(0);
    await s.close();
  });

  it('a note a stop left at the end of an add keeps the child pass off the child only until the session has looked at what is under way', async () => {
    const { w, s, run } = await begun();
    const put = w.db.putSetting.bind(w.db);
    w.db.putSetting = async (k, v) => { if (k.startsWith('family-making') && v === null) throw new Error('stopped'); return put(k, v); };
    await run().catch(() => undefined);
    w.db.putSetting = put;
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const child = await w.open(w.tab().runtime, row);
    const saved = await child.fathom().save(entryOf(row.person, 1, 'I made a den'));
    if (!saved.ok) throw new Error(saved.reason);
    await child.settled(); await child.close();
    const pass = async () => { for (let i = 0; i < 3; i++) { await w.clock.advance(60_000); s.retry(); await s.settled(); } };
    await pass();
    expect(s.snapshot()!.ledger.facts.get(saved.event.id)?.batchN ?? null).toBeNull(); // nobody has confirmed what the child wrote
    await s.withHost((h) => settleAddNote(h, w.db));
    await pass();
    await until(() => s.snapshot()!.ledger.facts.get(saved.event.id)?.batchN != null, 'what the child wrote is confirmed');
    await s.close();
  });

  /** A given-up add's profile, and the version that lists the child, their vault and the device again (a third device had built on it). */
  async function leftBehind() {
    let had: Record<string, unknown> = {};
    const add = await writtenIn((w) => (c) => { had = c; return withoutSam(w)(c); }), { w, row } = add;
    await add.run(); expect(await add.cancel()).toEqual({ ok: true });
    const listedAgain = () => add.replace((c) => ({ ...c, children: had['children'], vaults: had['vaults'], devices: had['devices'] }));
    const writes = async (n: string) => {
      const child = await w.open(w.tab().runtime, row);
      expect((await child.fathom().saveMany([{ vaultOwner: row.person, tierName: 'own', content: { type: 'entry', item: n.repeat(16), op: 'create', set: { date: '2026-01-03', mode: 'write', text: 'More' } } }])).ok).toBe(true);
      await child.settled();
      return child;
    };
    const begin = () => add.s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }));
    const go = () => add.s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, row.id, new AbortController().signal));
    const removal = () => add.s.withHost((h) => readSealedJson(h.keyStore, removeChildName(row.id)));
    return { ...add, listedAgain, writes, beginRemoval: begin, go, removal };
  }

  it('a yes to removing it is asked for again once the family lists the profile, and then nothing the child wrote is dropped', async () => {
    const { w, s, row, once, asked, listedAgain, beginRemoval, go } = await leftBehind();
    expect(await beginRemoval()).toEqual({ ok: true });
    once('after-persist:remove-child:confirmed', async () => { await listedAgain(); });
    await until(async () => (await go()).status === 'done', 'removed');
    expect(asked().map((c) => c.kind === 'remove-child-profile' && [c.unlisted === true, c.dropsUnconfirmedWork])).toEqual([[true, true], [false, false]]);
    const entry = s.snapshot()!.model.items.get(itemKey(row.person, '5a'.repeat(16), 'entry'));
    expect(entry?.result.state?.fields['text']).toBe('I made a den');
    expect(await w.db.profile(row.id)).toBeNull();
    await s.close();
  });

  it('a yes to removing it does not cover what the child writes while the removal waits for them to close it', async () => {
    const { w, s, row, writes, asked, beginRemoval, go } = await leftBehind();
    expect(await beginRemoval()).toEqual({ ok: true });
    const child = await w.open(w.tab().runtime, row);
    expect(await go()).toEqual({ status: 'waiting', cause: 'child-busy' });
    await child.close();
    await (await writes('6a')).close();
    w.control.confirm = () => false;
    expect(await go()).toEqual({ status: 'refused', detail: 'declined' });
    expect(asked()).toHaveLength(2);
    expect(await w.db.profile(row.id)).not.toBeNull(); expect(w.deletedStores).toEqual([]);
    await s.close();
  });

  it.each([['confirmed', true], ['removed', true], ['confirmed', false], ['removed', false]] as const)('a removal an earlier version left at %s says nothing of what was agreed, so it is asked again (listed since: %s)', async (state, listed) => {
    const { w, s, row, asked, listedAgain, beginRemoval, go } = await leftBehind();
    expect(await beginRemoval()).toEqual({ ok: true });
    await s.withHost((h) => writeSealedJson(h.keyStore, removeChildName(row.id), { v: 1, state, profileId: row.id, child: row.person, device: row.device, name: 'Sam', dropUnconfirmed: true, cut: null, again: null }));
    if (listed) await listedAgain();
    w.control.confirm = () => false;
    expect(await go()).toEqual({ status: 'refused', detail: 'declined' });
    expect(asked()).toEqual([expect.objectContaining({ dropsUnconfirmedWork: !listed })]);
    expect(await w.db.profile(row.id)).not.toBeNull(); expect(w.deletedStores).toEqual([]);
    await s.close();
  });

  it('is removed with no network and with Signet asleep, and asks for no batch', async () => {
    const { w, s, row, beginRemoval, removal } = await leftBehind();
    await s.withHost((h) => h.fathom().saveMany([{ vaultOwner: h.profile.person, tierName: 'family', content: { type: 'entry', item: '7a'.repeat(16), op: 'create', set: { date: '2026-01-03', mode: 'write', text: 'Mine' } } }]));
    w.guardianSigner.asleep(); w.main.env.set({ online: false });
    expect(await beginRemoval()).toEqual({ ok: true });
    s.addHostPending('remove', (h, signal) => runRemoveChildProfile(h, w.familyPorts, row.id, signal), { needsSigner: () => !unlistedChildProfile(s.snapshot()!, { ...row, unlisted: true }) });
    await until(async () => (await removal()) === null, 'removed');
    await s.settled();
    expect(await w.db.profile(row.id)).toBeNull(); expect(w.deletedStores).toContain(row.device);
    expect(s.state().scheduler.waiting.filter((x) => x.what === 'remove')).toEqual([]);
    await s.close();
  });

  it('a note a stop left at the end of an add goes when the session looks at what is under way, so the child\'s profile is seen to; one of an add that is starting stays', async () => {
    const { w, g, s, run } = await begun();
    const put = w.db.putSetting.bind(w.db), settle = () => s.withHost((h) => settleAddNote(h, w.db));
    await settle();
    expect(await readFamilyMaking(w.db, g.id)).toHaveLength(1); // the add is under way
    w.db.putSetting = async (k, v) => { if (k.startsWith('family-making') && v === null) throw new Error('stopped'); return put(k, v); };
    await run().catch(() => undefined);
    w.db.putSetting = put;
    expect((await readFamilyMaking(w.db, g.id))!.map((f) => f.kind)).toEqual(['add-child']);
    await settle();
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    let other: Promise<void> | null = null;
    w.db.putSetting = async (k, v) => { await put(k, v); if (other === null) { other = settle(); await new Promise((r) => setTimeout(r, 20)); } };
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, ADA))).toEqual({ ok: true });
    await other;
    expect(await readFamilyMaking(w.db, g.id)).toHaveLength(1);
    await s.close();
  });

  it.each(['recorded', 'saved'])('can be given up at once when its accepted version was replaced, without another run first (%s)', async (state) => {
    const { w, s, run, cancel, receive, once, progress, nothingLeft } = await begun();
    once(`after-persist:add-child:${state}`, async () => { await receive(withoutSam(w)); crash(); });
    await run();
    const { childProfileId, state: at } = (await progress())!;
    expect(at).toBe(state);
    expect(await cancel()).toEqual({ ok: true });
    await nothingLeft([1, 2, 3], childProfileId);
    await s.close();
  });

  it('does not stand in for the child\'s new profile when that one is set up again', async () => {
    const { w, s, run, cancel, begin, row } = await writtenIn(withoutSam);
    await run(); await cancel(); await begin();
    expect(await run()).toEqual({ status: 'done' });
    const fresh = (await w.db.profiles()).find((p) => p.role === 'child' && p.id !== row.id)!;
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: fresh.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: true });
    await until(async () => (await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, fresh.id, new AbortController().signal))).status === 'done', 'the new profile is set up again');
    const now = (await w.db.profiles()).filter((p) => p.role === 'child');
    expect(now).toHaveLength(2); expect(now.map((p) => p.id)).toContain(row.id); expect(now.map((p) => p.id)).not.toContain(fresh.id);
    await s.close();
  });

  /** Sam in the family with no profile here, and "Add a child to this device" stopped just before its end: the profile's row is there. */
  async function makingAlone() {
    const { profile: _none, ...noProfile } = SAM;
    void _none;
    const add = await begun(noProfile), { w, s } = add;
    expect(await add.run()).toEqual({ status: 'done' });
    const child = w.persona('sam').key.pubkey, signal = new AbortController().signal;
    const begin = () => s.withHost((h) => beginChildProfile(h, w.familyPorts, { child, label: 'Tablet', platform: 'web' }));
    const r = await begin();
    if (!r.ok) throw new Error(r.reason);
    const make = (id = r.profileId) => s.withHost((h) => runChildProfile(h, w.familyPorts, id, signal));
    add.once('after-effect:child-profile:seeded', crash);
    await make();
    const row = (await w.db.profile(r.profileId))!;
    const again = () => s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: row.id, label: 'Tablet', platform: 'web' }));
    const remove = (id = row.id) => s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, id, signal));
    return { ...add, child, beginMake: begin, make, row, again, removeRow: remove };
  }

  /** Sam's finished profile, being set up again and stopped just after the old one was deleted. */
  async function deletedToBeMadeAgain() {
    const add = await begun(), { w, s } = add, signal = new AbortController().signal;
    expect(await add.run()).toEqual({ status: 'done' });
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: row.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: true });
    const again = () => s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, row.id, signal));
    add.once('after-effect:remove-child:destroyed', crash);
    await again();
    expect(await w.db.profile(row.id)).toBeNull();
    const toDevice = () => s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: row.person, label: 'Tablet', platform: 'web' }));
    const make = (id: string) => s.withHost((h) => runChildProfile(h, w.familyPorts, id, signal));
    const profiles = async () => (await w.db.profiles()).filter((p) => p.person === row.person);
    return { ...add, row, again, toDevice, make, profiles };
  }

  it('"Add a child to this device" starts no second request beside a set-up-again that has deleted the old profile, and says that one is running', async () => {
    const { w, g, s, row, again, toDevice, profiles } = await deletedToBeMadeAgain();
    const next = (await s.withHost((h) => readRemoveChildProgress(h.keyStore, row.id)))!.again!.profileId;
    expect(await toDevice()).toEqual({ ok: false, reason: 'running' });
    expect((await readFamilyMaking(w.db, g.id))!.map((f) => f.kind)).toEqual(['remove-child']);
    await until(async () => (await again()).status === 'done', 'set up again');
    expect((await profiles()).map((p) => p.id)).toEqual([next]);
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    await s.close();
  });

  it('"Add a child to this device" starts none beside an accepted add that has not made the profile yet', async () => {
    const { w, g, s, run, once, progress } = await begun();
    once('after-persist:add-child:saved', crash);
    await run();
    const child = w.persona('sam').key.pubkey, id = (await progress())!.childProfileId!;
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child, label: 'Tablet', platform: 'web' }))).toEqual({ ok: false, reason: 'running' });
    expect((await readFamilyMaking(w.db, g.id))!.map((f) => f.kind)).toEqual(['add-child']);
    expect(await run()).toEqual({ status: 'done' });
    expect((await w.db.profiles()).filter((p) => p.person === child).map((p) => p.id)).toEqual([id]);
    await s.close();
  });

  it('a no once the new profile was already made keeps that one, and says so rather than that none was made', async () => {
    const add = await deletedToBeMadeAgain(), { w, s, row, again, once, receive, profiles } = add, next = (await s.withHost((h) => readRemoveChildProgress(h.keyStore, row.id)))!.again!.profileId;
    once('after-effect:child-profile:replayed', crash);
    await again(); expect((await profiles()).map((p) => p.id)).toEqual([next]);
    // Another device's version of the record comes in, with Sam under another vault and no device: this one has to be listed anew, and that is asked.
    await receive(samElsewhere(w));
    w.control.confirm = (r) => r.kind !== 'child-device';
    expect(await again()).toEqual({ status: 'refused', detail: 'set-up-again-kept' });
    expect((await profiles()).map((p) => [p.id, p.unlisted])).toEqual([[next, true]]);
    await s.close();
  });

  it('a no to the new device ends the set-up-again: the old profile is gone, nothing of a new one is left, and the child can be added to the device again', async () => {
    const { w, g, s, row, again, toDevice, make, profiles } = await deletedToBeMadeAgain();
    w.control.confirm = (r) => r.kind !== 'child-device';
    expect(await again()).toEqual({ status: 'refused', detail: 'set-up-again-declined' });
    expect(await s.withHost((h) => readRemoveChildProgress(h.keyStore, row.id))).toBeNull();
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    expect(await profiles()).toEqual([]); expect(w.childKeys.size).toBe(0);
    expect((await w.db.profile(g.id))!.lockRequired).toBe(false);
    const asked = w.confirms.length;
    expect(await again()).toEqual({ status: 'done' });
    expect(w.confirms).toHaveLength(asked); // it is over: nobody is asked a second time
    w.control.confirm = () => true;
    const r = await toDevice();
    if (!r.ok) throw new Error(r.reason);
    expect(await make(r.profileId)).toEqual({ status: 'done' });
    expect((await profiles()).map((p) => p.id)).toEqual([r.profileId]);
    await s.close();
  });

  it.each([false, true])('a no to "Add a child to this device" leaves no keys behind and gives the guardian\'s lock back (stopped half-way: %s)', async (stopped) => {
    const { profile: _none, ...noProfile } = SAM;
    void _none;
    const { w, g, s, run } = await begun(noProfile);
    expect(await run()).toEqual({ status: 'done' });
    const r = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: w.persona('sam').key.pubkey, label: 'Tablet', platform: 'web' }));
    if (!r.ok) throw new Error(r.reason);
    const make = () => s.withHost((h) => runChildProfile(h, w.familyPorts, r.profileId, new AbortController().signal));
    w.control.confirm = () => false;
    if (stopped) {
      const keyStoreFor = w.familyPorts.keyStoreFor;
      w.familyPorts.keyStoreFor = () => { throw new Error('the app stopped'); };
      await make().catch(() => undefined);
      w.familyPorts.keyStoreFor = keyStoreFor;
      w.control.confirm = () => true; // the no was kept: what comes next only finishes the clearing
      expect(await make()).toEqual({ status: 'done' });
    } else expect(await make()).toEqual({ status: 'refused', detail: 'declined' });
    expect(w.childKeys.size).toBe(0);
    expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(r.profileId)))).toBeNull();
    expect((await w.db.profile(g.id))!.lockRequired).toBe(false);
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    expect(s.snapshot()!.records.at(-1)!.devices[w.persona('sam').key.pubkey]).toBeUndefined();
    await s.close();
  });

  it('keeps its mark for good, and beside it, for the screens that can\'t ask, whether the family has it for now', async () => {
    const { w, s, row, listedAgain, receive } = await leftBehind();
    const pass = async () => { for (let i = 0; i < 3; i++) { await w.clock.advance(60_000); s.retry(); await s.settled(); } };
    await listedAgain(); await pass();
    expect(await w.db.profile(row.id)).toMatchObject({ unlisted: true, inFamily: true });
    await receive(withoutSam(w)); await pass();
    expect(await w.db.profile(row.id)).toMatchObject({ unlisted: true, inFamily: s.snapshot()!.ledger.devices.has(row.device) });
    await s.close();
  });

  it('a noted request with nothing behind it holds nothing back: a new one is begun', async () => {
    const { w, g, s, row, beginMake } = await makingAlone();
    await s.withHost((h) => h.keyStore.delete(childProfileProgressName(row.id)));
    await w.db.removeProfile(row.id);
    expect((await readFamilyMaking(w.db, g.id))!.map((f) => f.profile)).toEqual([row.id]);
    const r = await beginMake();
    expect(r.ok && r.profileId !== row.id).toBe(true);
    await s.close();
  });

  it('a profile the family has come to list again while another is being made for the same child: both are the child\'s, and both save', async () => {
    const { w, g, s, row, listedAgain, replace } = await leftBehind();
    const child = row.person, signal = new AbortController().signal;
    // The child is in the family by another device's add: a new profile is begun beside what this one left.
    await replace(samElsewhere(w));
    const r = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child, label: 'Tablet', platform: 'web' }));
    if (!r.ok) throw new Error(r.reason);
    const make = () => s.withHost((h) => runChildProfile(h, w.familyPorts, r.profileId, signal));
    w.control.checkpoint = async (at) => { if (at === 'after-persist:child-profile:keyed') { w.control.checkpoint = null; crash(); } };
    await make();
    await listedAgain();
    expect(await make()).toEqual({ status: 'done' });
    const both = (await w.db.profiles()).filter((p) => p.person === child);
    expect(both.map((p) => p.id).sort()).toEqual([row.id, r.profileId].sort());
    for (const p of both) {
      const c = await w.open(w.tab().runtime, p);
      expect((await c.fathom().saveMany([{ vaultOwner: child, tierName: 'own', content: { type: 'entry', item: p.id, op: 'create', set: { date: '2026-01-04', mode: 'write', text: 'Here' } } }])).ok).toBe(true);
      await c.settled(); await c.close();
    }
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    await s.close();
  });

  it('is not removed while "Add a child to this device" is still making it, which then finishes', async () => {
    const { w, g, s, make, row, again } = await makingAlone();
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }))).toEqual({ ok: false, reason: 'running' });
    expect(await again()).toEqual({ ok: false, reason: 'running' });
    expect(await make()).toEqual({ status: 'done' });
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }))).toEqual({ ok: true });
    await s.close();
  });

  it('is set up again when "Add a child to this device" can\'t finish it because its key is gone, and nothing of that is left', async () => {
    const { w, g, s, child, make, row, again, removeRow } = await makingAlone();
    await w.innerOf(row.id).delete('device');
    expect(await make()).toEqual({ status: 'refused', detail: 'child-no-device-key' });
    expect(await again()).toEqual({ ok: true });
    await until(async () => (await removeRow()).status === 'done', 'set up again');
    const now = (await w.db.profiles()).filter((p) => p.person === child);
    expect(now).toHaveLength(1); expect(now[0]!.id).not.toBe(row.id);
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    expect(await make()).toEqual({ status: 'done' });
    await s.close();
  });

  it.each(['after-effect:add-child:factsSaved', 'after-effect:child-profile:replayed'])('is not over when its version is replaced as it ends, with no stop in between (%s)', async (at) => {
    const { w, s, run, receive, once, progress } = await begun();
    once(at, async () => { await receive(withoutSam(w)); });
    await run();
    expect(await progress()).not.toBeNull();
    await until(async () => (await run()).status === 'done', 'finished');
    expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    expect((await w.db.profiles()).map((p) => p.role).sort()).toEqual(['child', 'guardian']);
    await s.close();
  });

  it('an accepted add whose profile no longer opens goes over to setting the profile up again, and another child can be added', async () => {
    const { w, g, s, run, once, progress } = await begun();
    once('after-effect:child-profile:seeded', crash);
    await run();
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const again = () => s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: row.id, label: 'Tablet', platform: 'web' }));
    expect(await again()).toEqual({ ok: false, reason: 'running' }); // it opens, so the add can finish
    await w.innerOf(row.id).delete('device');
    expect(await run()).toEqual({ status: 'refused', detail: 'child-no-device-key' });
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }))).toEqual({ ok: false, reason: 'running' });
    expect(await again()).toEqual({ ok: true });
    expect(await progress()).toBeNull();
    await until(async () => (await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, row.id, new AbortController().signal))).status === 'done', 'set up again');
    const now = (await w.db.profiles()).filter((p) => p.role === 'child');
    expect(now).toHaveLength(1); expect(now[0]!.id).not.toBe(row.id);
    expect(await readFamilyMaking(w.db, g.id)).toEqual([]);
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, ADA))).toEqual({ ok: true });
    await s.close();
  });

  it('a no to setting that profile up again leaves it as it was, and "Set up again" is still offered and then works', async () => {
    const { w, s, run, once, progress } = await begun();
    once('after-effect:child-profile:seeded', crash);
    await run();
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    await w.innerOf(row.id).delete('device');
    await run();
    const again = () => s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: row.id, label: 'Tablet', platform: 'web' }));
    const go = () => s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, row.id, new AbortController().signal));
    expect(await again()).toEqual({ ok: true });
    w.control.confirm = () => false;
    expect(await go()).toEqual({ status: 'refused', detail: 'declined' });
    expect(await progress()).toBeNull(); expect(await s.withHost((h) => readRemoveChildProgress(h.keyStore, row.id))).toBeNull();
    expect((await w.db.profiles()).filter((p) => p.role === 'child').map((p) => p.id)).toEqual([row.id]);
    for (let i = 0; i < 3; i++) { await w.clock.advance(60_000); s.retry(); await s.settled(); }
    // What Settings goes by (`childKeyView`): the child pass can't open it.
    expect(childKeyView(row.id, { unkept: [], unopened: [], removing: [], waiting: s.state().scheduler.waiting })).toEqual({ status: false, options: true });
    w.control.confirm = () => true;
    expect(await again()).toEqual({ ok: true });
    await until(async () => (await go()).status === 'done', 'set up again');
    const now = (await w.db.profiles()).filter((p) => p.role === 'child');
    expect(now).toHaveLength(1); expect(now[0]!.id).not.toBe(row.id);
    await s.close();
  });

  it('is not removed while the add that made it is under way', async () => {
    const { w, s, run, once } = await begun();
    once('after-effect:child-profile:replayed', crash);
    await run();
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }))).toEqual({ ok: false, reason: 'running' });
    expect(await run()).toEqual({ status: 'done' });
    expect(await s.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: row.id }))).toEqual({ ok: true });
    await s.close();
  });

  it('gets no keys and is not opened by the pass once the child has been added again; the child\'s new profile is', async () => {
    const { w, s, run, cancel, begin, row } = await writtenIn(withoutSam);
    await run(); await cancel();
    expect(await begin()).toEqual({ ok: true });
    expect(await run()).toEqual({ status: 'done' });
    const fresh = (await w.db.profiles()).find((p) => p.role === 'child' && p.id !== row.id)!;
    const opened: string[] = [], openStore = w.familyPorts.openStore, main = w.main.ports, before = main.openStore;
    main.openStore = async (d: string) => { opened.push(d); return openStore(d); };
    for (let i = 0; i < 6; i++) { await w.clock.advance(60_000); await s.settled(); }
    expect(opened).not.toContain(row.device);
    expect(opened).toContain(fresh.device); // the pass did run
    main.openStore = before;
    // Nor is it counted with the profiles a new calendar audience is given to, or as one that could not be.
    const given = await s.withHost((h) => refreshLocalChildAudienceKeys(h, w.familyPorts, new AbortController().signal));
    expect(given.updated).toEqual([fresh.id]); expect(given.unavailable).toEqual([]); expect(given.withheld).toEqual([]);
    await s.close();
  });

  it('a profile the record has lost, but no add left, is not taken for one: its removal stays the ordinary one', async () => {
    const { w, s, run, receive } = await begun();
    expect(await run()).toEqual({ status: 'done' });
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    await receive(withoutSam(w));
    expect(unlistedChildProfile(s.snapshot()!, row)).toBe(false);
    await s.close();
  });

  it('a profile the family lists is never taken for one an add left', async () => {
    const { w, s, run } = await begun();
    expect(await run()).toEqual({ status: 'done' });
    const row = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const snap = s.snapshot()!, marked = { ...row, unlisted: true }, record = snap.records.at(-1)!;
    expect(unlistedChildProfile(snap, marked)).toBe(false);
    // Either is enough: the record, or an accepted `device` fact.
    const noFact = { devices: new Map() }, noRecord = [{ ...record, devices: {} }];
    expect(unlistedChildProfile({ records: snap.records, ledger: noFact }, marked)).toBe(false);
    expect(unlistedChildProfile({ records: noRecord, ledger: snap.ledger }, marked)).toBe(false);
    expect(unlistedChildProfile({ records: noRecord, ledger: noFact }, marked)).toBe(true);
    await s.close();
  });

  it('a guardian who came with the record that replaced it is in the child\'s tiers too, though the vault\'s settings were already saved', async () => {
    const { w, s, run, receive, once, progress } = await begun();
    once('after-effect:add-child:factsSaved', async () => { await receive((c) => withBob()(withoutSam(w)(c))); crash(); });
    await run();
    const { vaultId, own, keepers } = (await progress())!;
    await run();
    expect(await run()).toEqual({ status: 'done' });
    const snap = s.snapshot()!, tiers = snap.model.items.get(itemKey(w.persona('sam').key.pubkey, vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { members: string[] }>;
    expect(tiers[own]!.members).toContain(bob.pubkey); expect(tiers[keepers]!.members).toContain(bob.pubkey);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('is not given up from a tab that does not write, whatever its state: the tab that writes goes on with it', async () => {
    const { w, s, run, cancel, begin, progress, once } = await begun();
    const elsewhere = () => s.withHost((h) => cancelAddChild({ keyStore: h.keyStore, profile: h.profile, fathom: () => ({ ...h.fathom(), writable: false, snapshot: () => h.fathom().snapshot() }) }, w.familyPorts));
    expect(await elsewhere()).toEqual({ ok: false, reason: 'read-only' });
    once('after-effect:add-child:keyed', crash);
    await run();
    expect(await elsewhere()).toEqual({ ok: false, reason: 'read-only' });
    expect(w.childKeys.size).toBe(1); expect((await progress())!.givenUp).toBe(false);
    expect(await cancel()).toEqual({ ok: true });
    expect(await begin()).toEqual({ ok: true });
    await s.close();
  });

  it('ends as added on another device, with nothing left, when the child is listed elsewhere between the vault\'s root and the next step', async () => {
    const { w, s, run, replace, once, nothingLeft } = await begun();
    once('after-effect:add-child:vaultCreated', async () => { await replace(samElsewhere(w)); crash(); });
    expect(await run()).toEqual({ status: 'waiting', cause: 'working' });
    expect(await run()).toEqual({ status: 'refused', detail: 'added-elsewhere' });
    await nothingLeft();
    await s.close();
  });

  it.each([true, false])('ends as added on another device when that happens before the child\'s Signet is asked, which is then not asked if the child is known (known: %s)', async (known) => {
    const { w, s, run, begin, progress, replace, once, nothingLeft } = await begun(known ? (of) => ({ ...SAM, persona: of.persona('sam').key.pubkey }) : SAM);
    expect((await progress())!.child).toBe(known ? w.persona('sam').key.pubkey : null);
    once('after-persist:add-child:keyed', async () => { await replace(samElsewhere(w)); crash(); });
    await run();
    expect(await run()).toEqual({ status: 'refused', detail: 'added-elsewhere' });
    expect(w.pairings).toHaveLength(known ? 0 : 1); expect(w.persona('sam').signer.count('sign_event', 4465)).toBe(0);
    await nothingLeft();
    expect(await run()).toEqual({ status: 'done' });
    expect(await begin()).toEqual(known ? { ok: false, reason: 'already-member' } : { ok: true });
    await s.close();
  });

  it('says so also when it is stopped while it clears what it had made', async () => {
    const { w, s, run, progress, replace, once, nothingLeft } = await begun();
    once('after-effect:add-child:vaultCreated', async () => { await replace(samElsewhere(w)); crash(); });
    await run();
    const keyStoreFor = w.familyPorts.keyStoreFor;
    w.familyPorts.keyStoreFor = () => { throw new Error('the app stopped'); };
    await run().catch(() => undefined);
    w.familyPorts.keyStoreFor = keyStoreFor;
    expect((await progress())!.givenUp).toBe(true);
    expect(await run()).toEqual({ status: 'refused', detail: 'added-elsewhere' });
    await nothingLeft();
    expect(await run()).toEqual({ status: 'done' });
    await s.close();
  });

  it('an add begun by an earlier version of Fathom, which kept no list of who was in the family, still says "already in the family"', async () => {
    const { w, s, run, progress, replace, once } = await begun();
    once('after-persist:add-child:keyed', async () => { await replace(samElsewhere(w)); crash(); });
    await run();
    const { known: _known, elsewhere: _elsewhere, ...old } = (await progress())! as AddChildProgress & { known?: unknown; elsewhere?: unknown };
    void _known; void _elsewhere;
    await s.withHost((h) => writeSealedJson(h.keyStore, ADD_CHILD_NAME, old));
    expect(await run()).toEqual({ status: 'refused', detail: 'already-member' });
    expect(await progress()).not.toBeNull();
    await s.close();
  });

  it('can be given up between the vault\'s root and the next step', async () => {
    const { s, run, cancel, progress, once, nothingLeft } = await begun();
    once('after-effect:add-child:vaultCreated', crash);
    await run();
    expect(await progress()).toMatchObject({ state: 'linked', rootFp: expect.any(String) });
    expect(await cancel()).toEqual({ ok: true });
    await nothingLeft();
    await s.close();
  });

  it('finishes when the record lists its vault though its own version is no longer in the chain', async () => {
    const { w, s, run, once } = await begun();
    once('after-effect:add-child:recorded', crash);
    expect(await run()).toEqual({ status: 'waiting', cause: 'working' });
    // Another device builds version 4 on this add's version 3; then another version 3 wins.
    await s.withHost(async (h) => {
      const v3 = latestRecordEvent(h.fathom().snapshot()!)!;
      const v4 = await signRecord(h.signer, nextRecord(v3, {}), v3.created_at + 5);
      await replaceRecordHead(w, h, withoutSam(w));
      expect((await h.fathom().saveMany([familyFact(v4)])).ok).toBe(true);
    });
    expect(await run()).toEqual({ status: 'done' });
    const rec = s.snapshot()!.records.at(-1)!;
    expect([rec.version, rec.children.map((c) => c.name)]).toEqual([4, ['Sam']]);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it.each(['a no', 'a cancel'])('%s that stops half-way is finished by the next run or cancel, whatever is answered then', async (how) => {
    const { w, s, run, begin, cancel, progress, nothingLeft } = await replacedUnder(SAM, withBob);
    const ports = w.familyPorts as { db: typeof w.db }, db = ports.db;
    ports.db = new Proxy(db, { get: (t, k) => (k === 'profiles' ? async () => { throw new Error('the database is gone'); } : Reflect.get(t, k)) });
    if (how === 'a no') {
      w.control.confirm = () => false;
      expect(await run()).toEqual({ status: 'refused', detail: 'setup-problem' });
    } else await expect(cancel()).rejects.toThrow('the database is gone');
    ports.db = db;
    w.control.confirm = () => true;
    expect((await progress())!.givenUp).toBe(true);
    const asked = w.confirms.length;
    if (how === 'a no') expect(await run()).toEqual({ status: 'done' });
    else expect(await cancel()).toEqual({ ok: true });
    expect(w.confirms).toHaveLength(asked);
    await nothingLeft();
    expect(await begin()).toEqual({ ok: true });
    await s.close();
  });

  describe('a guardian who came after the question and before the first link (spec 01 §2)', () => {
    it('is named in a second question before any link is signed, and a yes is asked for once', async () => {
      const { w, s, run, progress, replace, once } = await begun();
      once('after-persist:add-child:confirmed', () => replace(withBob()));
      w.control.nextPersona = null;
      await run();
      await run();
      expect(w.confirms.map((c) => c.kind === 'add-child' && c.guardians)).toEqual([['Alex'], ['Alex', 'Bob']]);
      // Nobody was paired yet: the link times say so (a cancel then has no connection to name).
      expect((await progress())!.linkTimes).toEqual({});
      w.control.nextPersona = 'sam';
      expect(await run()).toEqual({ status: 'done' });
      expect(w.confirms.filter((c) => c.kind === 'add-child')).toHaveLength(2);
      const rec = s.snapshot()!.records.at(-1)!;
      expect(rec.guardians.map((x) => childLinkStates(rec, x.pubkey)[0]!.linked)).toEqual([true, true]);
      await s.close();
    });

    it('a no then gives the add up with nothing signed', async () => {
      const { w, s, run, replace, once, nothingLeft } = await begun();
      once('after-persist:add-child:confirmed', () => { w.control.confirm = () => false; return replace(withBob()); });
      expect(await run()).toEqual({ status: 'refused', detail: 'declined' });
      expect(w.persona('sam').signer.count('sign_event', 4465)).toBe(0);
      await nothingLeft();
      await s.close();
    });

    it('a progress kept before this was goes on: the guardians it has link times for were named', async () => {
      const { w, s, run, once } = await begun();
      once('after-sign:link', crash);
      await run();
      await s.withHost(async (h) => {
        const { named: _named, givenUp: _givenUp, ...older } = (await readSealedJson(h.keyStore, ADD_CHILD_NAME))!;
        void _named; void _givenUp;
        expect(older).toMatchObject({ state: 'keyed', linkTimes: { [h.profile.person]: expect.any(Number) } });
        await writeSealedJson(h.keyStore, ADD_CHILD_NAME, older);
      });
      expect(await run()).toEqual({ status: 'done' });
      expect(w.confirms.filter((c) => c.kind === 'add-child')).toHaveLength(1);
      await s.close();
    });
  });

  it('finishes when the accepted record carries a time that is no date', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    const { profile: _unused, ...noProfile } = SAM;
    void _unused;
    w.control.nextPersona = 'sam';
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, noProfile))).toEqual({ ok: true });
    w.control.checkpoint = async (point) => {
      if (point !== 'after-effect:add-child:recorded') return;
      w.control.checkpoint = null;
      await s.withHost((h) => replaceRecordHead(w, h, (c) => c, 1e15));
    };
    expect(await s.withHost((h) => runAddChild(h, w.familyPorts, new AbortController().signal))).toEqual({ status: 'done' });
    const snap = s.snapshot()!, vault = snap.records.at(-1)!.vaults.find((v) => v.pubkey === w.persona('sam').key.pubkey)!;
    const roots = snap.model.items.get(itemKey(vault.pubkey, vault.vaultId, 'vault.config'))!.result.state!.fields['roots'] as Record<string, { created: string }>;
    expect(roots[vault.rootFp]!.created).toBe(new Date(w.clock.nowSeconds() * 1000).toISOString());
    expect(g.person).toBe(snap.records.at(-1)!.managing);
    await s.close();
  });
});

describe('the child profile (spec 15 §3 "Keys for a child\'s profile in mode 1", 05 §4 replay)', () => {
  it('holds the epoch keys of its own tier and the guardian\'s family tier, never a root or the keepers tier, and reads what it may after the replay', async () => {
    const w = familyWorld();
    const g = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g);
    // Something in the guardian's family tier, saved before the child exists: the replay must bring it.
    const rec0 = s.snapshot()!.records.at(-1)!;
    const gVault = rec0.vaults.find((v) => v.pubkey === g.person)!;
    await s.fathom().save({ vaultOwner: g.person, tierName: 'family', content: { type: 'entry', item: '00000000000000000000000000000001', op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'for the family' } } });
    await addChild(w, s, 'sam', SAM);
    const sam = w.persona('sam').key.pubkey;
    const rec = s.snapshot()!.records.at(-1)!;
    const vault = rec.vaults.find((v) => v.pubkey === sam)!;
    const row = await rowOfPerson(w, sam);
    await s.close();

    // What the child's KeyStore ever held: its device key, the epoch keys of its own tier and the guardian's family tier. No root, no keepers key, no private key.
    const names = [...w.innerOf(row.id).names];
    expect(names.filter((n) => n.startsWith('root:') || n.startsWith('roots:'))).toEqual([]);
    expect(names.some((n) => n.includes(vault.tiers['keepers']!))).toBe(false);
    expect(names.some((n) => n.includes(gVault.tiers['private']!))).toBe(false);
    expect(names.filter((n) => n.startsWith('epoch:')).sort()).toEqual([`epoch:${vault.tiers['own']}:e1-${vault.rootFp.slice(0, 8)}`, `epoch:${gVault.tiers['family']}:e1-${gVault.rootFp.slice(0, 8)}`].sort());
    expect(names).toContain('device');

    // The child's database: it reads the guardian's family-tier facts (the record chain, the family entry, the device fact) and never the private or keepers tiers.
    const events = (await w.store(row).events()).filter((e) => e.kind === 4460);
    const tiers = new Set(events.map((e) => e.v));
    expect(tiers.has(gVault.tiers['family']!)).toBe(true);
    expect(tiers.has(vault.tiers['own']!)).toBe(true);
    expect(tiers.has(gVault.tiers['private']!)).toBe(false);
    expect(tiers.has(vault.tiers['keepers']!)).toBe(false);
    const cs = await w.open(w.tab().runtime, row);
    const csnap = cs.snapshot()!;
    expect(csnap.records.map((r) => r.version)).toEqual([1, 2, 3]);
    expect(csnap.model.items.has(itemKey(g.person, '00000000000000000000000000000001', 'entry'))).toBe(true);
    expect(csnap.ledger.devices.get(row.device)).toMatchObject({ person: sam });
    expect(w.errors).toEqual([]);
    await cs.close();
  });
});

const entryItem = (n: number): string => n.toString(16).padStart(32, '0');
const entryOf = (owner: string, n: number, text: string, tier: 'own' | 'family' | 'private' = 'own') =>
  ({ vaultOwner: owner, tierName: tier, content: { type: 'entry' as const, item: entryItem(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } } });

describe('three profiles: the guardian, Sam and Ada (spec 05 §4 exchange, 04 §1 readers)', () => {
  it('the guardian reads both children\'s entries, each child reads the guardian\'s family tier and nothing of a sibling: no keys, no ciphertext', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    // Distinct stored times, so a replay hands the older `family` facts over first (the order that would pull a directly handed record back).
    await w.clock.advance(60_000);
    await addChild(w, s, 'sam', SAM);
    await w.clock.advance(60_000);
    await addChild(w, s, 'ada', ADA);
    const samP = w.persona('sam').key.pubkey;
    const adaP = w.persona('ada').key.pubkey;
    const rec = s.snapshot()!.records.at(-1)!;
    expect(rec.children.map((c) => c.name)).toEqual(['Sam', 'Ada']);
    const vaults = { guardian: rec.vaults.find((v) => v.pubkey === g0.person)!, sam: rec.vaults.find((v) => v.pubkey === samP)!, ada: rec.vaults.find((v) => v.pubkey === adaP)! };
    const samRow = await rowOfPerson(w, samP);
    const adaRow = await rowOfPerson(w, adaP);
    // The guardian saves a family fact and a private fact (the guardian's settings are private already) after both children exist.
    expect((await s.fathom().save(entryOf(g0.person, 9, 'for the family', 'family'))).ok).toBe(true);
    await s.close();

    // Each child writes in their own profile; the exchange carries it to the guardian.
    for (const [row, who, n] of [[samRow, samP, 1], [adaRow, adaP, 2]] as const) {
      const cs = await w.open(w.tab().runtime, row);
      expect(await cs.fathom().save(entryOf(who, n, `${row.name} writes`))).toMatchObject({ ok: true });
      await cs.settled();
      await cs.close();
    }
    const g = (await w.db.profile(g0.id))!;
    s = await w.open(w.main.runtime, g);
    await s.settled();
    const gs = s.snapshot()!;
    expect(gs.model.items.has(itemKey(samP, entryItem(1), 'entry'))).toBe(true);
    expect(gs.model.items.has(itemKey(adaP, entryItem(2), 'entry'))).toBe(true);
    await s.close();

    // A sibling holds neither the sibling's keys nor its ciphertext (04 §1, 05 §4).
    const tierIds = (v: { tiers: Record<string, string> }): string[] => Object.values(v.tiers);
    for (const [row, other] of [[samRow, vaults.ada], [adaRow, vaults.sam]] as const) {
      const heldTiers = new Set((await w.store(row).events()).map((e) => e.v));
      for (const t of tierIds(other)) expect(heldTiers.has(t), `${row.name} holds ciphertext of tier ${t}`).toBe(false);
      // ...nor in `parked`, where a fact the child cannot read or place would wait (05 §4 stores).
      const parkedTiers = new Set((await w.store(row).readAll()).parked.map((r) => readFactTags(verifySignedEvent(parseWire(r.wire))!)?.tierId));
      for (const t of tierIds(other)) expect(parkedTiers.has(t), `${row.name} parks ciphertext of tier ${t}`).toBe(false);
      expect([...w.innerOf(row.id).names].some((n) => tierIds(other).some((t) => n.includes(t)))).toBe(false);
      // The child holds its own tier and the guardian's family tier, and not the guardian's private or the child's keepers.
      const mine = row === samRow ? vaults.sam : vaults.ada;
      expect(heldTiers.has(mine.tiers['own']!)).toBe(true);
      expect(heldTiers.has(vaults.guardian.tiers['family']!)).toBe(true);
      expect(heldTiers.has(vaults.guardian.tiers['private']!)).toBe(false);
      expect(heldTiers.has(mine.tiers['keepers']!)).toBe(false);
    }
    // Each child reads the guardian's family fact saved after both existed, and not the sibling's entry.
    for (const [row, otherP] of [[samRow, adaP], [adaRow, samP]] as const) {
      const cs = await w.open(w.tab().runtime, row);
      await cs.settled();
      const snap = cs.snapshot()!;
      expect(snap.records.map((r) => r.version)).toEqual([1, 2, 3, 4]); // the whole accepted chain, not pulled back to the earliest version
      expect(snap.model.items.has(itemKey(g0.person, entryItem(9), 'entry'))).toBe(true);
      expect([...snap.model.items.values()].some((it) => it.vaultOwner === otherP && it.type === 'entry')).toBe(false);
      await cs.close();
    }
    expect(w.errors).toEqual([]);
  });
});

describe("a child's work is confirmed by the guardian's batch pass and the guardian link (spec 02 §2, 03 §3, 15 §3)", () => {
  it('a child entry gets its batch from the guardian\'s signer while the child\'s profile has none', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    const samRow = await rowOfPerson(w, samP);
    await s.close();

    const cs = await w.open(w.tab().runtime, samRow);
    expect(cs.signer()).toBeNull(); // a child's profile never holds the guardian's signer connection (15 §3)
    const saved = await cs.fathom().save(entryOf(samP, 1, 'sam writes'));
    expect(saved.ok).toBe(true);
    const id = (saved as { event: { id: string } }).event.id;
    await cs.settled();
    expect(cs.snapshot()!.ledger.facts.get(id)!.batchN).toBeNull(); // "not yet confirmed"
    await cs.close();

    const before = w.count(w.guardianSigner, 'sign_event', 4461);
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!); // role guardian: the child pass runs
    await until(() => s.snapshot()!.ledger.facts.get(id)?.batchN != null, "the guardian sees Sam's entry confirmed");
    await s.settled();
    expect(w.count(w.guardianSigner, 'sign_event', 4461)).toBeGreaterThan(before);
    // The batch is the child's chain, signed by an identity allowed to act for the child: the guardian, through the 4465 link in the record (spec 02 §2).
    const snap = s.snapshot()!;
    expect(snap.ledger.chainFor(samRow.device, samP)).toHaveLength(1);
    expect(snap.records.at(-1)!.children[0]!.links.map((l) => l.guardian)).toEqual([g0.person]);
    expect(s.state().scheduler.waiting.filter((x) => x.what === 'child-batch')).toEqual([]);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('with the links skipped (a Heartwood without the phone-served route) no session is opened to the child persona, the record holds no link, and the child\'s work stays not yet confirmed', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    const samP = w.persona('sam').key.pubkey;
    await addChild(w, s, 'sam', { ...SAM, links: 'skip', persona: samP });
    expect(w.confirms).toEqual([expect.objectContaining({ kind: 'add-child', links: 'skip' })]);
    expect(w.pairings).toEqual([]);
    expect(w.persona('sam').signer.requests).toEqual([]);
    const rec = s.snapshot()!.records.at(-1)!;
    expect(rec.children[0]).toMatchObject({ pubkey: samP, links: [] });
    expect(childLinkStates(rec, g0.person)).toEqual([{ person: samP, name: 'Sam', linked: false }]);
    const samRow = await rowOfPerson(w, samP);
    await s.close();

    const cs = await w.open(w.tab().runtime, samRow);
    const saved = await cs.fathom().save(entryOf(samP, 1, 'sam writes'));
    const id = (saved as { event: { id: string } }).event.id;
    await cs.settled();
    await cs.close();
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    await s.settled();
    // Exposed, not hidden: the pass says the child is waiting for a guardian link, and the entry is saved, shown and unconfirmed.
    expect(s.state().scheduler.waiting).toContainEqual(expect.objectContaining({ what: 'child-batch', reason: 'no-guardian-link', profile: samRow.id }));
    expect(s.snapshot()!.model.items.has(itemKey(samP, entryItem(1), 'entry'))).toBe(true);
    expect(s.snapshot()!.ledger.facts.get(id)!.batchN).toBeNull();
    expect(w.errors).toEqual([]);
    await s.close();
  });
});

describe('a crash at any point resumes without a second vault, link, record version or child profile (spec 01 §4 "Resuming, in detail", 04 §3)', () => {
  const POINTS = [
    'after-persist:add-child:confirmed',
    'after-effect:add-child:keyed',
    'after-persist:add-child:keyed',
    'after-sign:link',
    'after-effect:add-child:linked',
    'after-persist:add-child:linked',
    'after-effect:add-child:vaultCreated',
    'after-effect:add-child:rootLocked',
    'after-persist:add-child:vaulted',
    'after-effect:add-child:ownLocked',
    'after-persist:add-child-template',
    'after-sign:add-child',
    'after-effect:add-child:recorded',
    'after-persist:add-child:recorded',
    'after-effect:add-child:factsSaved',
    'after-persist:add-child:saved',
    'after-effect:child-profile:deviceFact',
    'after-persist:child-profile:deviceFact',
    'after-effect:child-profile:rowed',
    'after-persist:child-profile:rowed',
    'after-effect:child-profile:seeded',
    'after-effect:child-profile:replayed',
  ];

  for (const crashAt of POINTS) {
    it(`crash at ${crashAt}, then reopen: one vault, chain v1-v3, one child profile that reads the family`, async () => {
      const w = familyWorld();
      const g0 = await w.setUpGuardian();
      let s = await w.open(w.main.runtime, g0);
      await w.clock.advance(60_000);
      await s.fathom().save(entryOf(g0.person, 9, 'for the family', 'family'));
      let fired = false;
      w.control.checkpoint = (point) => {
        if (point === crashAt && !fired) {
          fired = true;
          throw new Error(`crash at ${point}`);
        }
      };
      await startAdd(w, s, 'sam', SAM);
      await until(() => fired, 'the crash point');
      await s.settled();
      expect(w.errors).toHaveLength(1);
      w.errors.length = 0;
      // The process dies: the session closes without finishing; only the device DB, the stores and the KeyStores survive.
      await s.close();
      w.control.checkpoint = null;

      s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
      expect(await s.withHost((h) => addChildStatus(h.keyStore))).not.toBeNull();
      w.control.nextPersona = 'sam';
      s.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
      await until(() => addFinished(s), 'add a child finished');
      await s.settled();
      expect(w.errors).toEqual([]);

      const snap = s.snapshot()!;
      const samP = w.persona('sam').key.pubkey;
      expect(snap.records.map((r) => r.version)).toEqual([1, 2, 3]);
      const rec = snap.records.at(-1)!;
      expect(rec.children).toHaveLength(1);
      expect(rec.children[0]!.links).toHaveLength(1);
      const vault = rec.vaults.find((v) => v.pubkey === samP)!;
      // One vault: the record names one, the KeyStore lists one fingerprint for it and holds one root key; one set of root locks per vault.
      const gks = w.keyStoreFor(g0.id);
      await gks.unlockGrace();
      expect(await readRootsIndex(gks, vault.vaultId)).toEqual([vault.rootFp]);
      expect([...w.innerOf(g0.id).names].filter((n) => n.startsWith(`root:${vault.vaultId}`))).toHaveLength(1);
      expect((await w.store(g0).events()).filter((e) => e.kind === 1059)).toHaveLength(4); // the guardian's own vault; the child's vault: the guardian's own lock stored before the record lists the vault (spec 01 §5 step 3), then core's locks to the guardian and the child, once however the run was cut
      // One of each fact for the child; the guardian's counters are one run, in order, with no gap and no repeat.
      const own = (await w.store(g0).events()).filter((e) => e.authored && e.kind === 4460);
      const types = [...snap.ledger.facts.values()].filter((f) => f.vaultOwner === samP).map((f) => f.content.type).sort();
      expect(types).toEqual(['device', 'vault.config']);
      expect(own.filter((e) => e.v === vault.tiers['own'])).toHaveLength(1);
      expect(own.filter((e) => e.v === vault.tiers['keepers'])).toHaveLength(1);
      const cs = own.map((e) => e.c!).sort((a, b) => a - b);
      expect(cs).toEqual(cs.map((_, i) => i + 1));
      expect(snap.ledger.status.size).toBe([...snap.ledger.status.values()].filter((x) => x.kind === 'accepted').length);
      // Links and sessions: at most one repeat (a signature that never reached the record is asked for again, My Signet publishes nothing).
      expect(w.persona('sam').signer.count('sign_event', 4465)).toBeLessThanOrEqual(2);
      expect(w.pairings.length).toBeLessThanOrEqual(2);
      // One child profile, complete: the replay brought the family, and no progress is left behind.
      const rows = (await w.db.profiles()).filter((p) => p.person === samP);
      expect(rows).toHaveLength(1);
      expect(await readAddChild(gks)).toBeNull();
      expect(await gks.get(`childprofile:${rows[0]!.id}`)).toBeNull();
      expect(await w.db.profile(g0.id)).toMatchObject({ role: 'guardian', lockRequired: true });
      await s.close();
      const child = await w.open(w.tab().runtime, rows[0]!);
      await child.settled();
      expect(child.snapshot()!.records.map((r) => r.version)).toEqual([1, 2, 3]);
      expect(child.snapshot()!.model.items.has(itemKey(g0.person, entryItem(9), 'entry'))).toBe(true);
      expect(child.snapshot()!.ledger.devices.get(rows[0]!.device)).toMatchObject({ person: samP });
      expect(w.errors).toEqual([]);
      await child.close();
    });
  }
});

describe('beginning, declining, giving up (spec 01 §5, 01 §2)', () => {
  it('checks the answers and the family before anything is saved', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const samP = w.persona('sam').key.pubkey;
    const begin = (i: Partial<typeof SAM>) => s.withHost((h) => beginAddChild(h, w.familyPorts, { ...SAM, ...i }));
    expect(await begin({ name: '   ' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await begin({ name: 'x'.repeat(41) })).toEqual({ ok: false, reason: 'invalid' });
    expect(await begin({ birth: '2016-13' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await begin({ birth: '2016-4' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await begin({ colour: 'mauve' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await begin({ links: 'skip' })).toEqual({ ok: false, reason: 'invalid' }); // skipping needs the persona's key (the guardian enters the Signet ID)
    expect(await begin({ persona: 'zz' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await begin({ profile: { label: '', platform: 'web' } })).toEqual({ ok: false, reason: 'invalid' });
    // The guardian cannot be their own child.
    expect(await begin({ persona: g0.person })).toEqual({ ok: false, reason: 'already-member' });
    expect(await readAddChild(await s.withHost(async (h) => h.keyStore))).toBeNull();
    expect(await begin({ persona: samP })).toEqual({ ok: true });
    expect(await begin({ persona: samP })).toEqual({ ok: false, reason: 'running' }); // one add-a-child at a time
    await s.close();
  });

  it('a decline at the confirmation ends it: nothing is paired or signed, no vault is made, and the request is forgotten', async () => {
    const w = familyWorld({ confirm: () => false });
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const before = w.guardianSigner.requests.length;
    await startAdd(w, s, 'sam', SAM);
    await until(() => addFinished(s), 'declined');
    await s.settled();
    expect(s.state().scheduler.waiting).toContainEqual(expect.objectContaining({ what: 'add-child', reason: 'signer-refused', detail: 'declined' }));
    expect(w.confirms).toHaveLength(1);
    expect(w.pairings).toEqual([]);
    expect(w.guardianSigner.requests.length).toBe(before);
    expect(s.snapshot()!.records.map((r) => r.version)).toEqual([1, 2]);
    expect((await w.db.profiles()).map((p) => p.id)).toEqual([g0.id]);
    expect([...w.innerOf(g0.id).names].filter((n) => n.startsWith('profile:') || n.startsWith('childlocks:'))).toEqual([]);
    await s.close();
  });

  it('the session closing during the confirmation or the pairing ends the wait; a reopen carries on to the end', async () => {
    for (const hang of ['confirm', 'pair'] as const) {
      const w = familyWorld();
      const g0 = await w.setUpGuardian();
      let s = await w.open(w.main.runtime, g0);
      let dismissed = false;
      if (hang === 'confirm') {
        w.familyPorts.confirm = (req, signal) =>
          new Promise<boolean>((resolve) => {
            w.confirms.push(req);
            signal.addEventListener('abort', () => {
              dismissed = true;
              resolve(false); // a dialog dismissed by the closing session answers "no"; that must not be read as the person declining
            });
          });
      } else {
        w.control.pairHang = true;
      }
      await startAdd(w, s, 'sam', SAM);
      await until(() => (hang === 'confirm' ? w.confirms.length === 1 : w.pairings.length === 1), `${hang} is waiting`);
      await s.close();
      if (hang === 'confirm') expect(dismissed).toBe(true);
      // Nothing is lost: the request is where it was, and nothing was made.
      expect((await readAddChild(w.innerOf(g0.id) as never))?.state).toBe(hang === 'confirm' ? 'started' : 'keyed');
      s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
      w.control.pairHang = false;
      w.control.nextPersona = 'sam';
      w.familyPorts.confirm = async (req) => (w.confirms.push(req), true);
      s.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
      await until(() => addFinished(s), 'add a child finished');
      await s.settled();
      expect(s.snapshot()!.records.map((r) => r.version)).toEqual([1, 2, 3]);
      expect(w.errors).toEqual([]);
      await s.close();
    }
  });

  it('refuses a persona that is not the one asked for or is already in the family, signing nothing and making no vault', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    const samP = w.persona('sam').key.pubkey;
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    // Asked for Ada, but the guardian approved Sam's persona in My Signet.
    const adaP = w.persona('ada').key.pubkey;
    w.control.nextPersona = 'sam';
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, { ...ADA, persona: adaP, profile: undefined }))).toEqual({ ok: true });
    s.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'add-child' && x.detail === 'wrong-persona'), 'wrong persona');
    expect(w.persona('sam').signer.count('sign_event', 4465)).toBe(1); // only the first child's link
    expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.pubkey)).toEqual([samP]);
    expect(s.snapshot()!.records.map((r) => r.version)).toEqual([1, 2, 3]);
    await s.close();
  });

  it('giving up before a record lists the vault burns the child\'s KeyStore and the escrow; after that it is too late', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    let id = '';
    w.control.checkpoint = async (point) => {
      if (point !== 'after-persist:add-child:keyed') return;
      id = (await s.withHost((h) => readAddChild(h.keyStore)))!.childProfileId!;
      throw new Error('stop here');
    };
    await startAdd(w, s, 'sam', SAM);
    await until(() => id !== '', 'keyed');
    await s.settled();
    w.errors.length = 0;
    expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(id)))).not.toBeNull();
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(id)))).toBeNull();
    expect(await w.innerOf(id).get('device')).toBeNull();
    expect(await s.withHost((h) => addChildStatus(h.keyStore))).toBeNull();
    await s.close();

    // Once an accepted record lists the vault the family may have seen it: no going back.
    const w2 = familyWorld();
    const g2 = await w2.setUpGuardian();
    const s2 = await w2.open(w2.main.runtime, g2);
    w2.control.checkpoint = (point) => {
      if (point === 'after-persist:add-child:recorded') throw new Error('stop here');
    };
    await startAdd(w2, s2, 'sam', SAM);
    await until(async () => (await s2.withHost((h) => addChildStatus(h.keyStore)))?.state === 'recorded', 'recorded');
    await s2.settled();
    expect(await s2.withHost((h) => cancelAddChild(h, w2.familyPorts))).toEqual({ ok: false, reason: 'too-late' });
    await s2.close();
  });

  it('a solo adult who adds a child becomes a guardian, and a child without a profile leaves the guardian\'s lock optional', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian({ kind: 'solo', style: 'journal', name: 'Alex', colour: 'teal', deviceLabel: 'Laptop', platform: 'web' });
    expect(g0.role).toBe('adult');
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    expect(await w.db.profile(g0.id)).toMatchObject({ role: 'guardian', lockRequired: false });
    expect(s.snapshot()!.records.at(-1)!.devices[w.persona('sam').key.pubkey]).toBeUndefined();
    expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    expect((await w.db.profiles()).map((p) => p.id)).toEqual([g0.id]);
    await s.close();
  });
});

describe('the guardian\'s lock comes first (spec 15 §3 "Making a child profile")', () => {
  it('a child profile is refused until the guardian has an app lock: nothing is saved, no key made or escrowed; a child with no profile here needs none', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    const escrows = (): string[] => [...w.innerOf(g0.id).names].filter((n) => n.startsWith('profile:'));
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, SAM))).toEqual({ ok: false, reason: 'needs-guardian-lock' });
    expect(await s.withHost((h) => addChildStatus(h.keyStore))).toBeNull();
    expect(escrows()).toEqual([]);
    expect(w.childKeys.size).toBe(0);
    // A child with no profile on this device holds no child key, so it needs no lock.
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, { ...SAM, profile: undefined }))).toEqual({ ok: true });
    await s.close();

    // The UI asks for the lock (123456), then begins again.
    const w2 = familyWorld();
    const g2 = await w2.setUpGuardian(undefined, { lock: false });
    const s2 = await w2.open(w2.main.runtime, g2);
    expect(await s2.withHost((h) => beginAddChild(h, w2.familyPorts, SAM))).toMatchObject({ ok: false, reason: 'needs-guardian-lock' });
    await updateProfile(w2.db, g2.id, { lock: 'pin' });
    await addChild(w2, s2, 'sam', SAM);
    expect(await w2.db.profile(g2.id)).toMatchObject({ lock: 'pin', lockRequired: true });
    await s2.close();
  });

  it('a lock taken off between the answers and the keys stops the run before any key is made, and the lock is marked mandatory only when the keys are made', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    w.control.nextPersona = 'sam';
    expect(await s.withHost((h) => beginAddChild(h, w.familyPorts, SAM))).toEqual({ ok: true });
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: false });
    await updateProfile(w.db, g0.id, { lock: 'none' });
    s.addHostPending('add-child', (host, signal) => runAddChild(host, w.familyPorts, signal));
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'add-child' && x.detail === 'needs-guardian-lock'), 'needs the lock');
    expect([...w.innerOf(g0.id).names].filter((n) => n.startsWith('profile:'))).toEqual([]);
    expect(w.childKeys.size).toBe(0);
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: false });
    await s.close();
  });
});

describe('cancelling an add-a-child stops the running one first (M2 Task 9 review M2)', () => {
  it('a run held after it made the child\'s keys writes nothing back once cancelled: no progress, no escrow, no child KeyStore, no vault', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached = false;
    let id = '';
    w.control.checkpoint = async (point) => {
      if (point !== 'after-effect:add-child:keyed' || reached) return;
      id = (await s.withHost((h) => readAddChild(h.keyStore)))!.childProfileId!;
      reached = true;
      await gate;
    };
    await startAdd(w, s, 'sam', SAM);
    await until(() => reached, 'the keys are made');
    const cancel = s.withHost((h) => cancelAddChild(h, w.familyPorts));
    for (let i = 0; i < 50; i++) await Promise.resolve();
    release();
    expect(await cancel).toEqual({ ok: true });
    await s.settled();
    expect(w.errors).toEqual([]);
    expect(await s.withHost((h) => addChildStatus(h.keyStore))).toBeNull();
    expect(await s.withHost((h) => h.keyStore.get(childProfileKeyName(id)))).toBeNull(); // the escrow is gone and was not made again
    expect(await w.innerOf(id).get('device')).toBeNull();
    expect(w.childKeys.size).toBe(0); // the child's namespace was destroyed and nothing made it again
    expect(w.persona('sam').signer.count('sign_event', 4465)).toBe(0);
    expect(s.snapshot()!.records.map((r) => r.version)).toEqual([1, 2]);
    expect(s.snapshot()!.records.at(-1)!.children).toEqual([]);
    // The pending work, if it runs again, finds nothing to do.
    await w.clock.advance(60_000);
    await s.settled();
    expect(await s.withHost((h) => addChildStatus(h.keyStore))).toBeNull();
    await s.close();
  });
});

describe('giving up an add-a-child gives the guardian\'s lock back (spec 15 §3: mandatory only while a child profile is held on the device)', () => {
  /** Stops an add-a-child with a profile at the step that waits for the child's Signet (the keys are made, the lock is already mandatory). */
  const stopAtApprove = async (w: FamilyWorld, s: Awaited<ReturnType<FamilyWorld['open']>>, persona: string, input: typeof SAM): Promise<void> => {
    let stopped = false;
    w.control.checkpoint = (point) => {
      if (point !== 'after-persist:add-child:keyed' || stopped) return;
      stopped = true;
      throw new Error('stop here');
    };
    await startAdd(w, s, persona, input);
    await until(() => stopped, 'at the approve step');
    await s.settled();
    w.errors.length = 0;
  };
  const noBiometrics = { enableBiometric: async () => ({ ok: true as const }), disableBiometric: async () => undefined };

  it('cancelling at "Approve in the child\'s Signet": lockRequired is back to what it was, biometrics can be offered again, the person\'s own PIN stays', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: false });
    await stopAtApprove(w, s, 'sam', SAM);
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: true }); // the lock is mandatory once the child's keys are made
    expect(await useBiometric(noBiometrics, w.db, g0.id, '123456')).toEqual({ ok: false, reason: 'required' });
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(await s.withHost((h) => addChildStatus(h.keyStore))).toBeNull();
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: false });
    expect(await useBiometric(noBiometrics, w.db, g0.id, '123456')).toEqual({ ok: true });
    // The lock the person chose is untouched: only "mandatory" went.
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: false });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('after a failure (the child\'s Signet answers with a person already in the family) the cancel does the same', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined }); // Sam is in the family, with no profile here: the lock stays optional
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: false });
    await startAdd(w, s, 'sam', ADA); // Sam's persona answers for Ada's add: refused as already a member, after the keys were made
    await until(() => s.state().scheduler.waiting.some((x) => x.what === 'add-child' && x.detail === 'already-member'), 'refused as already a member');
    await s.settled();
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: true });
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: false });
    expect(await useBiometric(noBiometrics, w.db, g0.id, '123456')).toEqual({ ok: true });
    await s.close();
  });

  it('an add that completes keeps the lock mandatory, and a child profile on the device keeps it so through a later cancel', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: true });
    expect((await w.db.profiles()).filter((p) => p.role === 'child')).toHaveLength(1);
    // A second add is begun, stopped and given up: Sam's profile is still here, so the lock stays mandatory.
    await stopAtApprove(w, s, 'ada', ADA);
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: true });
    expect(await useBiometric(noBiometrics, w.db, g0.id, '123456')).toEqual({ ok: false, reason: 'required' });
    await s.close();
  });

  it('a second child whose profile is still being made keeps the lock mandatory when the first add is given up', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    await stopAtApprove(w, s, 'ada', ADA);
    expect(await w.db.profile(g0.id)).toMatchObject({ lockRequired: true });
    // Sam's profile on this device is asked for, and is not made yet.
    const samP = w.persona('sam').key.pubkey;
    expect(await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'Sam on the tablet', platform: 'web' }))).toMatchObject({ ok: true });
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: true });
    await s.close();
  });
});

describe('a mandatory mark with no child behind it clears when the profile opens (spec 15 §3)', () => {
  it('a stored guardian profile marked mandatory, with no child profile and no add pending, opens with the mark cleared and its PIN intact', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    await updateProfile(w.db, g0.id, { lockRequired: true }); // as a phone left it after a cancelled add-a-child
    const s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: false });
    expect(await useBiometric({ enableBiometric: async () => ({ ok: true as const }), disableBiometric: async () => undefined }, w.db, g0.id, '123456')).toEqual({ ok: true });
    await s.close();
  });

  it('stays marked while a child profile is on the device, or an add-a-child is pending', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    await s.close();
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    expect(await w.db.profile(g0.id)).toMatchObject({ lock: 'pin', lockRequired: true });
    await s.close();

    const w2 = familyWorld();
    const g2 = await w2.setUpGuardian();
    await updateProfile(w2.db, g2.id, { lockRequired: true });
    await noteFlow(w2.db, g2.id, { kind: 'add-child', step: 'keyed', vault: null, child: null, profile: null, device: null });
    const s2 = await w2.open(w2.main.runtime, (await w2.db.profile(g2.id))!);
    expect(await w2.db.profile(g2.id)).toMatchObject({ lock: 'pin', lockRequired: true });
    await s2.close();
  });
});

describe('child root locks moved out of the KeyStore stopgap (spec 04 §3, 05 §9)', () => {
  it('a value kept by an earlier build is stored in the database through core and deleted; a guardian only', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const sam = w.persona('sam').key.pubkey;
    const vault = s.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === sam)!;
    await s.close();
    // As an earlier build left it: the child's lock gone from the database, a value under `childlocks:` in the KeyStore.
    const store = w.store(g0);
    const tagged = (wire: string): boolean => (JSON.parse(wire) as { tags: string[][] }).tags.some((t) => t[0] === 'p' && t[1] === sam);
    const ids = (await store.events()).filter((e) => e.kind === 1059 && tagged(e.wire)).map((e) => e.id);
    expect(ids).toHaveLength(1);
    await store.commit({ events: { del: ids } });
    const gks = w.keyStoreFor(g0.id);
    await gks.unlockGrace();
    await gks.put(childLocksName(vault.vaultId), utf8('["stopgap"]'));
    gks.lock();

    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    await s.settled();
    expect((await store.events()).filter((e) => e.kind === 1059 && tagged(e.wire))).toHaveLength(1);
    expect(await s.withHost((h) => h.keyStore.get(childLocksName(vault.vaultId)))).toBeNull();
    // Again: nothing more is stored.
    expect(await s.withHost((h) => migrateChildLocks(h.fathom(), h.keyStore))).toBe(0);
    expect((await store.events()).filter((e) => e.kind === 1059)).toHaveLength(5); // the guardian's lock to the child's vault is stored again with it: a spare, harmless
    await s.close();
  });
});

describe('the child pass (spec 15 §3)', () => {
  it('starts as soon as a solo adult has added a child, not at the next open (M2 Task 9 review L4)', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian({ kind: 'solo', style: 'journal', name: 'Alex', colour: 'teal', deviceLabel: 'Laptop', platform: 'web' });
    expect(g0.role).toBe('adult');
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samP = w.persona('sam').key.pubkey;
    const samRow = await rowOfPerson(w, samP);
    // Sam writes in his own profile; the session that added him is still the one open.
    const cs = await w.open(w.tab().runtime, samRow);
    const saved = await cs.fathom().save(entryOf(samP, 1, 'sam writes'));
    if (!saved.ok) throw new Error(saved.reason);
    await cs.settled();
    await cs.close();
    s.retry();
    await s.settled();
    await until(() => s.snapshot()!.ledger.facts.get(saved.event.id)?.batchN != null, "Sam's entry is confirmed by the guardian's batch");
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('shows a child whose KeyStore is gone as waiting for the re-key instead of skipping it, and never makes the KeyStore again', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    const samRow = await rowOfPerson(w, w.persona('sam').key.pubkey);
    await s.close();
    await w.keyStoreFor(samRow.id).destroy(); // as a removal that crashed after destroying the namespace leaves it
    expect(w.childKeys.has(samRow.id)).toBe(false);
    s = await w.open(w.main.runtime, (await w.db.profile(g0.id))!);
    s.retry();
    await s.settled();
    expect(s.state().scheduler.waiting).toContainEqual(expect.objectContaining({ what: 'child-batch', reason: 'key-lost', profile: samRow.id }));
    expect(w.childKeys.has(samRow.id)).toBe(false);
    expect(await w.innerOf(samRow.id).get('device')).toBeNull();
    await s.close();
  });
});
