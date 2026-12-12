import { describe, expect, it } from 'vitest';
import { ADA, addChild, addFinished, familyWorld, type FamilyWorld, SAM, startAdd, until } from '../../../test/fakes/family-world';
import { deviceItemId, HEX64, itemKey, parseWire, readFactTags, readRootsIndex, type Snapshot, verifySignedEvent } from '../core';
import { addChildStatus, beginAddChild, cancelAddChild, childLinkStates, readAddChild, runAddChild } from './family';
import { childLocksName, childProfileKeyName, readClientLinksKey } from './key-names';
import { utf8 } from '../core';
import { migrateChildLocks } from './child-locks';
import { type ProfileRow, updateProfile } from './profiles';
import { beginChildProfile } from './child-profile';
import { noteFlow } from './family-making';
import { useBiometric } from '../ui/settings/applock';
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

  it('giving up before the vault exists burns the child\'s KeyStore and the escrow; after that it is too late', async () => {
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

    // Once the vault exists the family may have seen it: no going back.
    const w2 = familyWorld();
    const g2 = await w2.setUpGuardian();
    const s2 = await w2.open(w2.main.runtime, g2);
    w2.control.checkpoint = (point) => {
      if (point === 'after-persist:add-child:vaulted') throw new Error('stop here');
    };
    await startAdd(w2, s2, 'sam', SAM);
    await until(async () => (await s2.withHost((h) => addChildStatus(h.keyStore)))?.state === 'vaulted', 'vaulted');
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
