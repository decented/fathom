import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { ADA, addChild, familyWorld, type FamilyWorld, SAM, until } from '../../../test/fakes/family-world';
import { fakeSigner } from '../../../test/fake-signer';
import { markRootRead } from '../core/keys/roots-read';
import { itemKey, newDeviceKey, newId, newRoot, type SaveRequest, openRootLock, parseWire, rootFingerprint, rootKeyName, storeRoot, tierKey, toHex, verifySignedEvent, type FamilyRecord, type VerifiedEvent } from '../core';
import { openFact } from '../core/events/seal';
import { guardianJoinPlaintext, type GuardianHello } from '../core/family/guardian-join';
import { successorConfig } from './device-removal';
import type { ProfileSession } from './runtime';
import type { AddChildInput } from './family';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { ADD_GUARDIAN_FLOW, addGuardianStatus, beginAddGuardian, type GuardianOffers, judgeGuardianHello, missingChildRoots, readIssuedInvites, runAddGuardian, runListGuardianVaults } from './add-guardian';
import { rotationConfig } from './tier-rotation';
import { createWrapPublisher } from './wrap-publisher';
import { childrenOnWire, familyFact, latestRecordEvent, nextRecord, type RecordChange, signRecord } from './records';

// Adding a guardian to a family that already has children (spec 01 §6 steps 2-3, 04 §3; M4 task 11c part 3), on the managing guardian's device: the confirmation
// names every child, each child's persona signs a guardian link to the new guardian, one record version adds the guardian and the links, and the current root of
// every child's vault is locked to the new guardian's identity (and to no one else), queued for the publish lane, which retires it if the guardian leaves.

const beaKey = generateSecretKey(), bea = getPublicKey(beaKey);
const beaSigner = fakeSigner({ key: { secretKey: beaKey, pubkey: bea } });

/** A family with Sam and Ada (no profiles here) that syncs (mode 2), managed by the world's guardian. */
async function family(): Promise<{ w: FamilyWorld; s: ProfileSession }> {
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
  const g = await w.setUpGuardian();
  const s = await w.open(w.main.runtime, g);
  await addChild(w, s, 'sam', { ...SAM, profile: undefined });
  await addChild(w, s, 'ada', { ...ADA, profile: undefined });
  await s.withHost(async (host) => {
    const previous = latestRecordEvent(host.fathom().snapshot()!)!;
    const record = await signRecord(host.signer, nextRecord(previous, { storage: { mode: 2, relays: ['wss://relay.example'], media: [] } }), w.clock.nowSeconds());
    expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
  });
  return { w, s };
}

const wrapsTo = async (s: ProfileSession, who: string): Promise<VerifiedEvent[]> => (await s.withHost((host) => host.store.events()))
  .map((row) => verifySignedEvent(parseWire(row.wire))).filter((ev): ev is VerifiedEvent => ev !== null && ev.kind === 1059 && ev.tags.some((t) => t[0] === 'p' && t[1] === who));
const allWraps = async (s: ProfileSession): Promise<string[]> => (await s.withHost((host) => host.store.events())).filter((row) => row.kind === 1059).map((row) => row.id);

/** A record version signed here directly (the managing guardian), changing what `change` says of the accepted one. */
async function sign(w: FamilyWorld, s: ProfileSession, change: (current: FamilyRecord, previous: VerifiedEvent) => RecordChange): Promise<void> {
  await s.withHost(async (host) => {
    const previous = latestRecordEvent(host.fathom().snapshot()!)!, current = host.fathom().snapshot()!.records.at(-1)!;
    const record = await signRecord(host.signer, nextRecord(previous, change(current, previous)), w.clock.nowSeconds());
    expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
  });
}
/** Bea's join finishing: the version that lists her vault (01 §6 step 6). */
const listBeaVault = (w: FamilyWorld, s: ProfileSession): Promise<void> => sign(w, s, (current) => ({
  vaults: [...current.vaults, { pubkey: bea, vaultId: 'b1'.repeat(16), rootFp: 'b2'.repeat(32), rootN: 1, tiers: { private: 'b3'.repeat(16), family: 'b4'.repeat(16) } }] }));
/** A version without Bea, and without the links that name her (no flow removes a guardian yet). */
const removeBea = (w: FamilyWorld, s: ProfileSession): Promise<void> => sign(w, s, (current, previous) => ({
  guardians: current.guardians.filter((g) => g.pubkey !== bea),
  children: childrenOnWire(previous).map((c) => ({ ...c, links: c.links.filter((l) => !(l as { tags: string[][] }).tags.some((t) => t[0] === 'p' && t[1] === bea)) })) }));
/** The child vault roots (`vault:fp`) the locks to Bea still queued for the lane open to. */
async function queuedRootsToBea(s: ProfileSession): Promise<string[]> {
  const queued = new Set((await s.withHost((host) => host.store.outbox())).map((row) => row.ref));
  const opened = await Promise.all((await wrapsTo(s, bea)).filter((ev) => queued.has(ev.id)).map((wrap) => openRootLock({ wrap, signer: beaSigner })));
  return opened.map((o) => (o.ok ? `${o.vaultId}:${rootFingerprint(o.root)}` : 'not opened')).sort();
}
/** A re-root of `persona`'s vault on this device: its new root kept, and (unless `name` is false) the successor note naming it saved. Returns the new fingerprint. */
async function rerootChild(w: FamilyWorld, s: ProfileSession, persona: string, o: { name?: boolean; locks?: boolean } = {}): Promise<{ vaultId: string; fp: string }> {
  const rec = s.snapshot()!.records.at(-1)!, entry = rec.vaults.find((v) => v.pubkey === w.persona(persona).key.pubkey)!;
  const root = newRoot(w.rng), fp = rootFingerprint(root);
  await s.withHost(async (host) => {
    await storeRoot(host.keyStore, entry.vaultId, root);
    if (o.locks) expect((await host.fathom().storeRerootLocks({ vaultId: entry.vaultId, rootFp: fp, exclude: [] })).ok).toBe(true);
  });
  if (o.name !== false) await nameSuccessor(w, s, entry.vaultId, fp);
  return { vaultId: entry.vaultId, fp };
}
async function nameSuccessor(w: FamilyWorld, s: ProfileSession, vaultId: string, fp: string): Promise<void> {
  await s.withHost(async (host) => {
    const snap = host.fathom().snapshot()!, entry = snap.ledger.record.vaults.find((v) => v.vaultId === vaultId)!;
    expect((await host.fathom().save(successorConfig(snap, entry, fp, 2, new Date(w.clock.nowSeconds() * 1000).toISOString()).req)).ok).toBe(true);
  });
}
const sweep = (s: ProfileSession) => s.fathom().ensureGuardianRootLocks({ expectedRecord: s.snapshot()!.ledger.record.eventId });

async function addBea(w: FamilyWorld, s: ProfileSession): Promise<void> {
  w.control.nextPersona = 'sam';
  // The children are linked in the record's order: Sam's persona first, then Ada's.
  w.control.checkpoint = (point) => { if (point === 'after-effect:add-guardian-link') w.control.nextPersona = 'ada'; };
  expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: true });
  s.addHostPending(ADD_GUARDIAN_FLOW, (host, signal) => runAddGuardian(host, w.familyPorts, signal));
  await until(async () => (await s.withHost((host) => addGuardianStatus(host))) === null, 'adding Bea finished');
  await s.settled();
  w.control.checkpoint = null;
}

describe('adding a guardian to a family with children (spec 01 §6)', () => {
  it('confirms naming the children, signs each child\'s link to them, adds them and the links in one version, and locks every child\'s root to them only', async () => {
    const { w, s } = await family();
    const before = new Set(await allWraps(s));
    const versionBefore = s.snapshot()!.records.at(-1)!.version;
    await addBea(w, s);
    expect(w.errors).toEqual([]);
    expect(w.confirms.filter((c) => c.kind === 'add-guardian')).toEqual([{ kind: 'add-guardian', name: 'Bea', children: ['Sam', 'Ada'] }]);

    const snap = s.snapshot()!, rec = snap.records.at(-1)!;
    // One version: Bea is a guardian, and each child's links name Bea, signed by that child's persona.
    expect(rec.version).toBe(versionBefore + 1);
    expect(rec.guardians.map((g) => g.name)).toContain('Bea');
    for (const [child, persona] of [['Sam', 'sam'], ['Ada', 'ada']] as const) {
      const c = rec.children.find((x) => x.name === child)!;
      expect(c.pubkey).toBe(w.persona(persona).key.pubkey);
      expect(c.links.map((l) => l.guardian).sort()).toEqual([rec.managing, bea].sort());
      expect(c.links.find((l) => l.guardian === bea)).toMatchObject({ child: c.pubkey, familyId: rec.familyId });
    }
    // The links travel verbatim: the earlier guardian's link is the same event as before.
    expect(childrenOnWire(latestRecordEvent(snap)!).every((c) => c.links.length === 2)).toBe(true);

    // New wraps: exactly one identity root lock per child vault, to Bea, opening to that vault's current root (the record's fingerprint). Nothing to anyone else.
    const added = (await allWraps(s)).filter((id) => !before.has(id));
    const toBea = await wrapsTo(s, bea);
    expect(added.sort()).toEqual(toBea.map((ev) => ev.id).sort());
    const opened = await Promise.all(toBea.map((wrap) => openRootLock({ wrap, signer: beaSigner })));
    const childVaults = rec.vaults.filter((v) => rec.children.some((c) => c.pubkey === v.pubkey));
    expect(opened.map((o) => (o.ok ? `${o.vaultId}:${rootFingerprint(o.root)}` : 'not opened')).sort())
      .toEqual(childVaults.map((v) => `${v.vaultId}:${v.rootFp}`).sort());
    // No adult vault's root (the managing guardian's own) was locked to Bea.
    expect(opened.every((o) => o.ok && childVaults.some((v) => v.vaultId === o.vaultId))).toBe(true);
    // Each lock is queued for the publish lane.
    const queued = new Set((await s.withHost((host) => host.store.outbox())).map((row) => row.ref));
    expect(toBea.every((ev) => queued.has(ev.id))).toBe(true);
    // The publish lane holds each one while Bea is still joining (listed, no vault yet: a lock reaching her now would stand in her join's vault rule, 04 §3)...
    const port = s.fathom().wrapPublication(), endpoint = (await s.fathom().outbox().read()).configuration.relays[0]!.id;
    for (const wrap of toBea) {
      expect(await port.prepareRerootPublication({ expectedRecord: rec.eventId, wrapId: wrap.id, endpoint })).toEqual({ kind: 'refused', reason: 'recipient-not-ready' });
    }
    // ...and, once the record lists her vault, its re-root proof takes each one, on the identity connection, to Bea.
    await listBeaVault(w, s);
    for (const wrap of toBea) {
      const prepared = await port.prepareRerootPublication({ expectedRecord: s.snapshot()!.ledger.record.eventId, wrapId: wrap.id, endpoint });
      expect(prepared.kind).toBe('ready');
      if (prepared.kind === 'ready') port.releaseRerootPublication(prepared.token);
    }
    // Repair (05 §6): a relay may prune a lock it took. Its receipt keeps the ordinary round from sending it again; repair sends the same bytes.
    const head = s.snapshot()!.ledger.record.eventId, sent: { eventId: string; eventWire: string }[] = [];
    const relay = { send: () => { throw new Error('a lock to an identity never goes on the device connection'); },
      publishIdentity: (input: { eventId: string; eventWire: string }) => { sent.push({ eventId: input.eventId, eventWire: input.eventWire }); return { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }; } };
    for (const wrap of toBea) {
      const options = { expectedRecord: head, wrapId: wrap.id, endpoint };
      for (const prepare of [port.prepareRerootPublication, port.prepareRootLockRepair]) {
        const prepared = await prepare(options); expect(prepared.kind).toBe('ready'); if (prepared.kind !== 'ready') continue;
        const operation = port.beginRerootPublication(prepared.token, relay);
        expect(await operation.result).toMatchObject({ kind: 'completed', outcome: { kind: 'accepted' } }); await operation.settled;
        expect(await port.prepareRerootPublication(options)).toEqual({ kind: 'refused', reason: 'already-accepted' });
      }
    }
    expect(sent).toHaveLength(2 * toBea.length);
    for (const wrap of toBea) expect(new Set(sent.filter((value) => value.eventId === wrap.id).map((value) => value.eventWire)).size).toBe(1);
    // What repair is told to offer: the locks to guardians' identities, never one to a child's (04 §3), nor any other wrap.
    const locks = await port.identityRootLocks(), guardians = [s.profile.person, bea];
    expect(locks).toEqual(expect.arrayContaining(toBea.map((wrap) => wrap.id)));
    const addressed = (await s.withHost((host) => host.store.events())).filter((row) => locks.includes(row.id)).map((row) => (JSON.parse(row.wire) as { tags: string[][] }).tags[0]![1]!);
    expect(addressed).toHaveLength(locks.length); expect(addressed.every((who) => guardians.includes(who))).toBe(true);
    // 06 §6: Bea is in each child's `own` and `keepers` member lists now; the tiers' epochs are as they were.
    for (const v of childVaults) {
      const tiers = s.snapshot()!.model.items.get(itemKey(v.pubkey, v.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { members: string[]; epochs: unknown[] }>;
      expect(tiers[v.tiers['own']!]!.members).toContain(bea);
      expect(tiers[v.tiers['keepers']!]!.members).toContain(bea);
      expect(tiers[v.tiers['own']!]!.epochs).toHaveLength(1);
    }
    // The invite follows.
    expect((await s.withHost((host) => readIssuedInvites(host))).map((invite) => invite.guardian)).toEqual([bea]);
    // Once only: a repeat stores nothing.
    expect(await s.fathom().storeGuardianRootLocks({ expectedRecord: s.snapshot()!.ledger.record.eventId, guardian: bea })).toEqual({ ok: true, stored: 0, missing: [] });
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    await s.close();
  });

  it('never locks a child\'s root to a child, this person, or anyone the record does not list as a guardian', async () => {
    const { w, s } = await family();
    const rec = s.snapshot()!.records.at(-1)!, f = s.fathom();
    for (const guardian of [w.persona('sam').key.pubkey, rec.managing, bea, 'zz']) {
      expect(await f.storeGuardianRootLocks({ expectedRecord: rec.eventId, guardian })).toEqual({ ok: false, reason: 'not-a-guardian' });
    }
    expect(await f.storeGuardianRootLocks({ expectedRecord: 'ab'.repeat(32), guardian: bea })).toEqual({ ok: false, reason: 'stale-record' });
    expect(await wrapsTo(s, bea)).toEqual([]);
    // Not in a family that does not sync (05 §5: nothing is published in mode 1).
    await sign(w, s, (current) => ({ guardians: [...current.guardians, { pubkey: bea, name: 'Bea', colour: 'blue' }], storage: { mode: 1 } }));
    expect(await f.storeGuardianRootLocks({ expectedRecord: s.snapshot()!.ledger.record.eventId, guardian: bea })).toEqual({ ok: false, reason: 'not-mode2' });
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    expect(await wrapsTo(s, bea)).toEqual([]);
    await s.close();
  });

  it('is not started from a device that lacks a child\'s root', async () => {
    const { w, s } = await family();
    const rec = s.snapshot()!.records.at(-1)!, sam = rec.vaults.find((v) => v.pubkey === w.persona('sam').key.pubkey)!;
    await s.withHost((host) => host.keyStore.delete(rootKeyName(sam.vaultId, sam.rootFp)));
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: false, reason: 'child-root-missing' });
    expect(w.confirms.filter((c) => c.kind === 'add-guardian')).toEqual([]);
    await s.close();
  });

  it.each(['not-a-root-holder', 'not-mode2', 'no-family'] as const)('once the guardian is listed, a lock refused (%s) never stops the invite: the sweep delivers later', async (reason) => {
    const { w, s } = await family();
    w.control.nextPersona = 'sam';
    w.control.checkpoint = (point) => { if (point === 'after-effect:add-guardian-link') w.control.nextPersona = 'ada'; };
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: true });
    // This device's locks are refused (its binding contested or cut, the family no longer syncing...): the add still finishes and issues the invite.
    const outcome = await s.withHost((host) => {
      const real = host.fathom();
      const fathom = new Proxy(real, { get: (target, key) => key === 'storeGuardianRootLocks' ? async () => ({ ok: false, reason }) : ((value: unknown) => (typeof value === 'function' ? value.bind(target) : value))(Reflect.get(target, key, target)) });
      return runAddGuardian(Object.assign(Object.create(host) as typeof host, { fathom: () => fathom }), w.familyPorts, new AbortController().signal);
    });
    expect(outcome).toEqual({ status: 'done' });
    expect(s.snapshot()!.records.at(-1)!.guardians.some((g) => g.pubkey === bea)).toBe(true);
    expect((await s.withHost((host) => readIssuedInvites(host))).map((invite) => invite.guardian)).toEqual([bea]);
    expect(await wrapsTo(s, bea)).toEqual([]);
    // The sweep (the publish lane runs it after each record, config or key change) locks both children's roots to her.
    expect(await sweep(s)).toEqual({ ok: true, stored: 2, remaining: false });
    expect(await queuedRootsToBea(s)).toHaveLength(2);
    await s.close();
  });

  it('a child\'s current root missing here by the end (another device re-rooted it meanwhile) never stops the invite; the sweep locks it once this device holds it', async () => {
    const { w, s } = await family();
    const rec = s.snapshot()!.records.at(-1)!, sam = rec.vaults.find((v) => v.pubkey === w.persona('sam').key.pubkey)!;
    const ada = rec.vaults.find((v) => v.pubkey === w.persona('ada').key.pubkey)!;
    const root = newRoot(w.rng), fp = rootFingerprint(root);
    w.control.nextPersona = 'sam';
    // After the last link, before the version: Sam's vault's successor note is accepted here, naming a root another device made (this one never got it). The flow
    // runs under this host, so its key store and session are the ones to change.
    let held: Parameters<Parameters<ProfileSession['withHost']>[0]>[0] | null = null;
    w.control.checkpoint = async (point) => {
      if (point !== 'after-effect:add-guardian-link') return;
      if (w.control.nextPersona === 'ada') {
        const f = held!.fathom(), snap = f.snapshot()!, entry = snap.ledger.record.vaults.find((v) => v.vaultId === sam.vaultId)!;
        await storeRoot(held!.keyStore, sam.vaultId, root);
        expect((await f.save(successorConfig(snap, entry, fp, 2, new Date(w.clock.nowSeconds() * 1000).toISOString()).req)).ok).toBe(true);
        await held!.keyStore.delete(rootKeyName(sam.vaultId, fp));
      }
      w.control.nextPersona = 'ada';
    };
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: true });
    expect(await s.withHost((host) => { held = host; return runAddGuardian(host, w.familyPorts, new AbortController().signal); })).toEqual({ status: 'done' });
    w.control.checkpoint = null;
    // The member lists are saved under `keepers` at the current root's epoch, which this device cannot write without that root: reported, not retried (a known
    // gap: nothing reads those lists for `own`/`keepers` today, 04 §1), and the invite goes out all the same.
    expect(w.errors.map(String)).toEqual(['Error: adding a guardian: the children\'s tier member lists were not updated (no-key)']);
    expect((await s.withHost((host) => readIssuedInvites(host))).map((invite) => invite.guardian)).toEqual([bea]);
    // Only Ada's root went to Bea; Sam's current root is not held here, so nothing (and never the replaced root) went for Sam.
    expect(await queuedRootsToBea(s)).toEqual([`${ada.vaultId}:${ada.rootFp}`]);
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    // The root reaches this device: the sweep locks it, but not while it is here only to be read with.
    await s.withHost(async (host) => { await markRootRead(host.keyStore, sam.vaultId, fp, true); await storeRoot(host.keyStore, sam.vaultId, root); });
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    await s.withHost((host) => markRootRead(host.keyStore, sam.vaultId, fp, false));
    expect(await sweep(s)).toEqual({ ok: true, stored: 1, remaining: false });
    expect(await queuedRootsToBea(s)).toEqual([`${ada.vaultId}:${ada.rootFp}`, `${sam.vaultId}:${fp}`].sort());
    await s.close();
  });

  it('a re-root racing the add: its locks were made before the guardian was listed, so the sweep locks the new root to them once its successor note is accepted', async () => {
    const { w, s } = await family();
    // The re-root of Sam's vault stores its locks (to the guardians the record lists now: not Bea) before its successor note is accepted.
    const sam = await rerootChild(w, s, 'sam', { name: false, locks: true });
    await addBea(w, s);
    const rec = s.snapshot()!.records.at(-1)!, old = rec.vaults.find((v) => v.vaultId === sam.vaultId)!;
    // Bea was added while the record's root was still Sam's current one: that is the root her lock opens to.
    expect(await queuedRootsToBea(s)).toContain(`${sam.vaultId}:${old.rootFp}`);
    await nameSuccessor(w, s, sam.vaultId, sam.fp);
    // The old root's lock is superseded and retired; the sweep locks the successor to her.
    expect(await s.fathom().wrapPublication().retireSuperseded({ expectedRecord: s.snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'retired' });
    expect(await queuedRootsToBea(s)).not.toContain(`${sam.vaultId}:${old.rootFp}`);
    expect(await sweep(s)).toEqual({ ok: true, stored: 1, remaining: false });
    expect(await queuedRootsToBea(s)).toContain(`${sam.vaultId}:${sam.fp}`);
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    await s.close();
  });

  it('a re-root leaves a guardian still joining to the sweep (holding nothing back), and makes no second lock for one who has joined', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    // Bea listed, no vault yet: the re-root locks Sam's new root to the managing guardian and Sam only.
    const first = await rerootChild(w, s, 'sam', { locks: true });
    expect(await queuedRootsToBea(s)).not.toContain(`${first.vaultId}:${first.fp}`);
    expect(await sweep(s)).toEqual({ ok: true, stored: 1, remaining: false });
    expect(await queuedRootsToBea(s)).toContain(`${first.vaultId}:${first.fp}`);
    // Bea has joined: the next re-root locks to her itself, and the sweep sees its marker.
    await listBeaVault(w, s);
    const second = await rerootChild(w, s, 'sam', { locks: true });
    expect(await queuedRootsToBea(s)).toContain(`${second.vaultId}:${second.fp}`);
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    await s.close();
  });

  it('a lock retired unsent is made again: a guardian removed and then added again gets each child\'s root again', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    await removeBea(w, s);
    expect(await s.fathom().wrapPublication().retireSuperseded({ expectedRecord: s.snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'retired', count: 2 });
    expect(await queuedRootsToBea(s)).toEqual([]);
    // Nothing for someone no longer listed.
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    await sign(w, s, (current) => ({ guardians: [...current.guardians, { pubkey: bea, name: 'Bea', colour: 'blue' }] }));
    expect(await sweep(s)).toEqual({ ok: true, stored: 2, remaining: false });
    expect(await queuedRootsToBea(s)).toHaveLength(2);
    await s.close();
  });

  it.each(['after-effect:add-guardian-link', 'after-effect:guardian-root-locks', 'after-effect:guardian-tier-members'])('resumes after a stop at %s without a second confirmation, version, lock or invite', async (point) => {
    const { w, s: first } = await family();
    const row = first.profile;
    let s = first, stopped = false;
    const versionBefore = s.snapshot()!.records.at(-1)!.version;
    w.control.nextPersona = 'sam';
    w.control.checkpoint = (at) => {
      if (at === 'after-effect:add-guardian-link') w.control.nextPersona = 'ada';
      if (at === point && !stopped) { stopped = true; throw Object.assign(new Error('asleep'), { name: 'SignerUnavailable' }); }
    };
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: true });
    expect(await s.withHost((host) => runAddGuardian(host, w.familyPorts, new AbortController().signal))).toEqual({ status: 'waiting', cause: 'signer' });
    expect(stopped).toBe(true);
    await s.close();
    s = await w.open(w.main.runtime, (await w.db.profile(row.id))!);
    expect(await s.withHost((host) => runAddGuardian(host, w.familyPorts, new AbortController().signal))).toEqual({ status: 'done' });
    w.control.checkpoint = null;
    expect(w.errors).toEqual([]);
    expect(w.confirms.filter((c) => c.kind === 'add-guardian')).toHaveLength(1);
    expect(s.snapshot()!.records.at(-1)!.version).toBe(versionBefore + 1);
    expect(await wrapsTo(s, bea)).toHaveLength(2);
    expect((await s.withHost((host) => readIssuedInvites(host))).map((invite) => invite.guardian)).toEqual([bea]);
    const rec = s.snapshot()!.records.at(-1)!;
    for (const v of rec.vaults.filter((x) => rec.children.some((c) => c.pubkey === x.pubkey))) {
      const tiers = s.snapshot()!.model.items.get(itemKey(v.pubkey, v.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { members: string[] }>;
      expect(tiers[v.tiers['own']!]!.members.filter((m) => m === bea)).toHaveLength(1);
    }
    await s.close();
  });

  it('a lock to a guardian the record no longer lists is never published: the lane retires it', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    const toBea = await wrapsTo(s, bea);
    expect(toBea).toHaveLength(2);
    // A version without Bea (no flow removes a guardian yet; the record is signed here directly), and without the links that name Bea.
    await s.withHost(async (host) => {
      const previous = latestRecordEvent(host.fathom().snapshot()!)!, current = host.fathom().snapshot()!.records.at(-1)!;
      const children = childrenOnWire(previous).map((c) => ({ ...c, links: c.links.filter((l) => !(l as { tags: string[][] }).tags.some((t) => t[0] === 'p' && t[1] === bea)) }));
      const record = await signRecord(host.signer, nextRecord(previous, { guardians: current.guardians.filter((g) => g.pubkey !== bea), children }), w.clock.nowSeconds());
      expect((await host.fathom().save(familyFact(record))).ok).toBe(true);
    });
    const expectedRecord = s.snapshot()!.ledger.record.eventId;
    expect(await s.fathom().wrapPublication().retireSuperseded({ expectedRecord })).toMatchObject({ kind: 'retired', count: 2 });
    const queued = new Set((await s.withHost((host) => host.store.outbox())).map((row) => row.ref));
    expect(toBea.some((ev) => queued.has(ev.id))).toBe(false);
    await s.close();
  });

  it('a child added after the second guardian joined: the child\'s root is locked to them too and queued (01 §5 step 3 in a family that syncs)', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    const KIT: AddChildInput = { name: 'Kit', birth: '2019-02', colour: 'red', links: 'sign' };
    await addChild(w, s, 'kit', KIT);
    expect(w.errors).toEqual([]);
    const rec = s.snapshot()!.records.at(-1)!, kit = rec.vaults.find((v) => v.pubkey === w.persona('kit').key.pubkey)!;
    // Kit's link names both guardians (one per guardian, 01 §5 step 2).
    expect(rec.children.find((c) => c.name === 'Kit')!.links.map((l) => l.guardian).sort()).toEqual([rec.managing, bea].sort());
    const queued = new Set((await s.withHost((host) => host.store.outbox())).map((row) => row.ref));
    const opened = await Promise.all((await wrapsTo(s, bea)).filter((ev) => queued.has(ev.id)).map((wrap) => openRootLock({ wrap, signer: beaSigner })));
    expect(opened.filter((o) => o.ok && o.vaultId === kit.vaultId).map((o) => (o.ok ? rootFingerprint(o.root) : ''))).toEqual([kit.rootFp]);
    await s.close();
  });
  it('a sweep with nothing owed reads the markers and the queue, never the whole store', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    const store = await s.withHost(async (host) => host.store);
    const readAll = vi.spyOn(store, 'readAll'), outbox = vi.spyOn(store, 'outbox');
    expect(await sweep(s)).toEqual({ ok: true, stored: 0, remaining: false });
    expect(readAll).not.toHaveBeenCalled();
    expect(outbox).toHaveBeenCalledTimes(1);
    readAll.mockRestore(); outbox.mockRestore();
    await s.close();
  });

  it('the member edit is saved against the config it read: a rotation landing between planning and saving is kept, and the edit is planned again', async () => {
    const { w, s } = await family();
    const removed = 'ab'.repeat(32), samKey = w.persona('sam').key.pubkey;
    w.control.nextPersona = 'sam';
    w.control.checkpoint = (point) => { if (point === 'after-effect:add-guardian-link') w.control.nextPersona = 'ada'; };
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: true });
    const configSaves: { reqs: readonly SaveRequest[]; opts: unknown }[] = [];
    const outcome = await s.withHost((host) => {
      const real = host.fathom();
      const saveMany = async (reqs: readonly SaveRequest[], opts?: Parameters<typeof real.saveMany>[1]) => {
        if (reqs.some((r) => r.content.type === 'vault.config')) {
          configSaves.push({ reqs, opts });
          // The first time: a rotation of Sam's `own` tier (a new epoch naming a removed device) is saved after the edit was planned, before it is saved.
          if (configSaves.length === 1) {
            const snap = real.snapshot()!, entry = snap.ledger.record.vaults.find((v) => v.pubkey === samKey)!;
            expect((await real.save(rotationConfig(snap, entry, ['own'], [removed])!.req)).ok).toBe(true);
          }
        }
        return real.saveMany(reqs, opts);
      };
      const fathom = new Proxy(real, { get: (target, key) => key === 'saveMany' ? saveMany : ((value: unknown) => (typeof value === 'function' ? value.bind(target) : value))(Reflect.get(target, key, target)) });
      return runAddGuardian(Object.assign(Object.create(host) as typeof host, { fathom: () => fathom }), w.familyPorts, new AbortController().signal);
    });
    w.control.checkpoint = null;
    expect(outcome).toEqual({ status: 'done' });
    expect(w.errors).toEqual([]);
    // Planned twice: the first save was refused (the config it read had changed), the second planned from the rotated config.
    expect(configSaves).toHaveLength(2);
    expect(configSaves.every((c) => (c.opts as { expectedItems?: unknown[] } | undefined)?.expectedItems?.length === c.reqs.length)).toBe(true);
    const rec = s.snapshot()!.records.at(-1)!;
    for (const v of rec.vaults.filter((x) => rec.children.some((c) => c.pubkey === x.pubkey))) {
      const tiers = s.snapshot()!.model.items.get(itemKey(v.pubkey, v.vaultId, 'vault.config'))!.result.state!.fields['tiers'] as Record<string, { members: string[]; epochs: { removed?: string[] }[] }>;
      expect(tiers[v.tiers['own']!]!.members).toContain(bea);
      expect(tiers[v.tiers['keepers']!]!.members).toContain(bea);
      // The rotation's new epoch and its `removed` list survive the member edit.
      if (v.pubkey === samKey) expect(tiers[v.tiers['own']!]!.epochs.some((e) => e.removed?.includes(removed))).toBe(true);
    }
    await s.close();
  });

  it('the publish lane\'s staging run sweeps: a guardian listed with no locks gets every child\'s root from the lane', async () => {
    const { w, s } = await family();
    // Bea listed by a version signed here directly (no add flow, so no locks were made).
    await sign(w, s, (current) => ({ guardians: [...current.guardians, { pubkey: bea, name: 'Bea', colour: 'blue' }] }));
    expect(await wrapsTo(s, bea)).toEqual([]);
    const onError = vi.fn();
    const publisher = createWrapPublisher({ core: s.fathom(), live: () => true, clock: w.clock, timers: w.clock, startDelayMs: 0, onError,
      transport: { beginFactPublication: () => ({ result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }) } });
    publisher.trigger();
    await publisher.settled();
    publisher.stop();
    // (Bea, listed and joining, also gets the record's versions from the lane: only the root locks are counted here.)
    const rec = s.snapshot()!.records.at(-1)!, childVaults = rec.vaults.filter((v) => rec.children.some((c) => c.pubkey === v.pubkey));
    expect((await queuedRootsToBea(s)).filter((r) => r !== 'not opened')).toEqual(childVaults.map((v) => `${v.vaultId}:${v.rootFp}`).sort());
    await s.close();
  });

  it('the start\'s gate checks each child\'s current root: missing the successor a config names refuses, missing the replaced root does not', async () => {
    const { w, s } = await family();
    const samKey = w.persona('sam').key.pubkey, old = s.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === samKey)!;
    const sam = await rerootChild(w, s, 'sam');
    await s.withHost((host) => host.keyStore.delete(rootKeyName(old.vaultId, old.rootFp)));
    expect(await s.withHost((host) => missingChildRoots(host, host.fathom().snapshot()!))).toEqual([]);
    await s.withHost((host) => host.keyStore.delete(rootKeyName(sam.vaultId, sam.fp)));
    expect(await s.withHost((host) => missingChildRoots(host, host.fathom().snapshot()!))).toEqual([samKey]);
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: false, reason: 'child-root-missing' });
    await s.close();
  });
});

describe('inviting again a guardian who has not joined, in a family with children (spec 01 §6)', () => {
  /** The code of the one invitation this device keeps, to Bea and open. */
  async function codeOf(s: ProfileSession): Promise<string> {
    const invites = await s.withHost((host) => readIssuedInvites(host));
    expect(invites.map((invite) => [invite.guardian, invite.spent])).toEqual([[bea, false]]);
    return invites[0]!.code;
  }
  async function inviteAgain(w: FamilyWorld, s: ProfileSession): Promise<string> {
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: true });
    expect(await s.withHost((host) => runAddGuardian(host, w.familyPorts, new AbortController().signal))).toEqual({ status: 'done' });
    return codeOf(s);
  }
  /** Bea's device answers an invitation with `code` (06 §5 (b)), and the managing guardian says yes to whatever is offered: how the answer was judged, and whether her vault is listed now. */
  async function answer(w: FamilyWorld, s: ProfileSession, code: string): Promise<{ outcome: string; offered: number; listed: boolean }> {
    const rec = s.snapshot()!.records.at(-1)!, device = newDeviceKey(w.rng).pubkey, offers: GuardianOffers = new Map(), signal = new AbortController().signal;
    const vault = { vaultId: newId(w.rng), tiers: { private: newId(w.rng), family: newId(w.rng) }, rootFp: rootFingerprint(newRoot(w.rng)) };
    const hello: GuardianHello = { id: toHex(w.rng.bytes(32)), sender: device, code, vault, proof: await beaSigner.nip44.encrypt(rec.managing, guardianJoinPlaintext(rec.familyId, code, vault, device)) };
    const outcome = await s.withHost((host) => judgeGuardianHello(host, w.clock, w.clock, signal, hello, offers, () => undefined)), offered = offers.size;
    expect(await s.withHost((host) => runListGuardianVaults(host, w.familyPorts, signal, offers))).toEqual({ status: 'done' });
    return { outcome, offered, listed: s.snapshot()!.records.at(-1)!.vaults.some((v) => v.pubkey === bea && v.vaultId === vault.vaultId) };
  }
  /** Whether Bea reads what is written in a child's space now (here a to-do the managing guardian puts there), with the roots in the locks that go out to her. */
  async function reads(w: FamilyWorld, s: ProfileSession, persona: string): Promise<boolean> {
    const rec = s.snapshot()!.records.at(-1)!, child = rec.vaults.find((v) => v.pubkey === w.persona(persona).key.pubkey)!, port = s.fathom().wrapPublication();
    const endpoint = (await s.fathom().outbox().read()).configuration.relays[0]!.id, roots: string[] = [];
    for (const wrap of await wrapsTo(s, bea)) {
      const sent = await port.prepareRerootPublication({ expectedRecord: rec.eventId, wrapId: wrap.id, endpoint });
      if (sent.kind !== 'ready') continue;
      port.releaseRerootPublication(sent.token);
      const lock = await openRootLock({ wrap, signer: beaSigner });
      if (lock.ok && lock.vaultId === child.vaultId) roots.push(lock.root);
    }
    const saved = await s.fathom().save({ vaultOwner: child.pubkey, tierName: 'own', content: { type: 'todo', item: newId(w.rng), op: 'create', set: { title: 'After Bea joined', owner: child.pubkey, deadline: { kind: 'soft', date: '2027-01-01' } } } });
    if (!saved.ok) throw new Error(JSON.stringify(saved));
    return openFact(saved.event, (tier, epoch) => {
      const root = tier === child.tiers['own'] ? roots.find((r) => epoch.endsWith(rootFingerprint(r).slice(0, 8))) : undefined;
      return root === undefined ? null : tierKey(root, epoch, tier);
    }).ok;
  }

  it('once the 7 days are over: a new code, no new version, nothing asked and nothing signed; the old code opens nothing, by the new one they join and read what is written in a child\'s space', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    const old = await codeOf(s), version = s.snapshot()!.records.at(-1)!.version, locks = (await wrapsTo(s, bea)).length;
    await w.clock.advance(7 * 86_400_000 + 1_000);
    await s.settled();
    const signed = w.count(w.guardianSigner, 'sign_event'), asked = w.confirms.length, fresh = await inviteAgain(w, s);
    expect(fresh).not.toBe(old);
    expect([w.count(w.guardianSigner, 'sign_event') - signed, w.confirms.length - asked, s.snapshot()!.records.at(-1)!.version - version]).toEqual([0, 0, 0]);
    // The locks made for the first invitation still open to the current roots: no second ones.
    expect(await wrapsTo(s, bea)).toHaveLength(locks);
    expect(await answer(w, s, old)).toEqual({ outcome: 'done', offered: 0, listed: false });
    expect(await answer(w, s, fresh)).toEqual({ outcome: 'waiting', offered: 1, listed: true });
    expect(await reads(w, s, 'sam')).toBe(true);
    expect(await s.withHost((host) => beginAddGuardian(host, w.rng, { guardian: bea, name: 'Bea', colour: 'blue' }))).toEqual({ ok: false, reason: 'already-member' });
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('with a child added and another child\'s vault on a new root since: they are linked to every child, and read what is written in each space after they joined', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    await addChild(w, s, 'kit', { name: 'Kit', birth: '2019-02', colour: 'red', links: 'sign' });
    await w.clock.advance(8 * 86_400_000);
    await s.settled();
    const sam = await rerootChild(w, s, 'sam', { locks: true });
    expect(await queuedRootsToBea(s)).not.toContain(`${sam.vaultId}:${sam.fp}`);
    const fresh = await inviteAgain(w, s);
    expect(await queuedRootsToBea(s)).toContain(`${sam.vaultId}:${sam.fp}`);
    expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.links.some((l) => l.guardian === bea))).toEqual([true, true, true]);
    expect((await answer(w, s, fresh)).listed).toBe(true);
    for (const child of ['sam', 'ada', 'kit']) expect(await reads(w, s, child), child).toBe(true);
    await s.close();
  });

  it('also from a device that lacks a child\'s current root, since the family names them already: the sweep locks it to them once it is here', async () => {
    const { w, s } = await family();
    await addBea(w, s);
    await w.clock.advance(8 * 86_400_000);
    await s.settled();
    const sam = await rerootChild(w, s, 'sam', { locks: true }), name = rootKeyName(sam.vaultId, sam.fp), root = (await s.withHost((host) => host.keyStore.get(name)))!;
    await s.withHost((host) => host.keyStore.delete(name));
    await inviteAgain(w, s);
    expect(await queuedRootsToBea(s)).not.toContain(`${sam.vaultId}:${sam.fp}`);
    await s.withHost((host) => host.keyStore.put(name, root));
    expect(await sweep(s)).toMatchObject({ ok: true, stored: 1 });
    expect(await queuedRootsToBea(s)).toContain(`${sam.vaultId}:${sam.fp}`);
    await s.close();
  });
});
