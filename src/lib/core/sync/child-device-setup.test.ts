import { describe, expect, it, vi } from 'vitest';
import { buildSourceEpochInventory } from './epoch-fanout-inventory';

// A pass-through spy: counts which scopes' inventories the publication proof builds.
vi.mock('./epoch-fanout-inventory', async (original) => {
  const actual = await original<typeof import('./epoch-fanout-inventory')>();
  return { ...actual, buildSourceEpochInventory: vi.fn(actual.buildSourceEpochInventory) };
});
// A pass-through spy too: while `failOwnProof.on` is set, any proof whose targets include a child's `own` scope fails as a held trial.
const failOwnProof = { on: false };
vi.mock('./epoch-fanout-proof', async (original) => {
  const actual = await original<typeof import('./epoch-fanout-proof')>();
  const { EpochTrialHold } = await import('./epoch-trial');
  return { ...actual, proveEpochFanout: vi.fn((args: Parameters<typeof actual.proveEpochFanout>[0]) => {
    const all = Array.isArray(args.targets) ? args.targets : [args.targets];
    if (failOwnProof.on && all.some((targets) => targets.tierClass === 'own')) throw new EpochTrialHold('missing-proof');
    return actual.proveEpochFanout(args);
  }) };
});
import { addChild, familyWorld, listDevice, SAM } from '../../../../test/fakes/family-world';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from '../../app/records';
import type { ProfileSession } from '../../app/runtime';
import { newDeviceKey, type DeviceKey } from '../events/fact-event';
import { OpeningScope } from '../opening';
import { verifySignedEvent } from '../events/event';
import { parseWire } from '../events/wire';
import { readDeviceKey } from '../../app/key-names';
import { installChildDevice } from '../../app/child-device-setup';
import { rotationConfig } from '../../app/tier-rotation';
import type { SessionOutbox } from './outbox-session';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { itemKey } from '../model/context';
import { deviceItemId } from '../facts/fields';
import { removalNamedDevices } from '../bindings/signer-only';
import { toHex } from '../bytes';
import { rootFingerprint, tierKey } from '../keys/vault';
import { memoryStore } from '../store/memory';
import { ChildDeviceSetupError, proveChildDeviceSetup } from './child-device-setup';
import { buildDeviceSetupHello } from './device-setup-message';
import { parseChildDeviceSetupQr, parseDeviceSetupQr } from './device-setup-qr';
import { buildEpochWrap } from './epoch-wrap';
import type { SourceEpochInventory } from './epoch-fanout-inventory';

// A child's device set up by a guardian's camera (spec 01 §7, 02 §3, 06 §6; M4 task 10): the guardian's session issues the child code, judges the hello,
// writes the child's `device` fact and builds the setup data; the new device proves it before keeping anything.

const RELAYS = ['wss://relay.one.example', 'wss://relay.two.example'];

async function guardianWithChild() {
  const w = familyWorld({ outboxEndpoints: browserEndpointCodec });
  const row = await w.setUpGuardian(undefined, { lock: false });
  const s = await w.open(w.main.runtime, row);
  await addChild(w, s, 'sam', { ...SAM, profile: undefined });
  await s.withHost(async (host) => {
    const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: RELAYS, media: [] } }), w.clock.nowSeconds());
    const saved = await host.fathom().save(familyFact(record));
    if (!saved.ok) throw new Error('mode 2 refused: ' + saved.reason);
  });
  await s.settled();
  const snap = s.fathom().snapshot()!;
  return { w, s, row, child: snap.ledger.record.children[0]!.pubkey, snap };
}

const hello = (w: ReturnType<typeof familyWorld>, device: DeviceKey, recipient: string, code: string): string =>
  buildDeviceSetupHello({ device, recipient, code, rng: w.rng, clock: w.clock, scope: new OpeningScope(), check: () => {} }).wire;

async function bound(s: ProfileSession, w: ReturnType<typeof familyWorld>, child: string) {
  const f = s.fathom();
  const issued = await f.issueChildDeviceSetup({ child });
  if (!issued.ok) throw new Error('issue refused: ' + issued.reason);
  const qr = parseChildDeviceSetupQr(issued.qr), target = newDeviceKey(w.rng);
  const words = await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, target, qr.device, qr.code));
  expect(words.kind).toBe('candidate');
  const confirmed = await f.confirmChildDeviceSetup(issued.ceremony);
  if (confirmed.kind !== 'bound') throw new Error('confirm refused: ' + confirmed.reason);
  const packet = await f.childDeviceSetupPacket(issued.ceremony);
  if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
  return { issued, qr, target, confirmed, packet };
}

describe('child device set-up (M4 task 10)', () => {
  it('a guardian issues a child code, binds the hello\'s key in the child\'s vault, and the new device proves the setup data', async () => {
    const { w, s, child, snap } = await guardianWithChild();
    const { qr, target, confirmed, packet } = await bound(s, w, child);
    expect(qr.type).toBe('fathom-child-device-setup');
    expect(qr.person).toBe(child);
    expect(qr.relays).toEqual(RELAYS);
    // The adult ceremony never reads a child code.
    expect(() => parseDeviceSetupQr(JSON.stringify(qr))).toThrow();
    const binding = s.fathom().snapshot()!.ledger.devices.get(target.pubkey)!;
    expect(binding.person).toBe(child);
    expect(binding.bindingFactId).toBe(confirmed.fact);
    expect(packet.relays).toEqual(RELAYS);
    expect(packet.index.length).toBe(1);
    const scope = new OpeningScope();
    const proof = proveChildDeviceSetup({ qr, device: target, wires: packet.wires, scope });
    expect(proof.child).toBe(child);
    expect(proof.binding).toBe(confirmed.fact);
    const record = snap.ledger.record;
    const own = record.vaults.find((v) => v.pubkey === child)!.tiers['own']!, family = record.vaults.find((v) => v.pubkey !== child)!.tiers;
    // Only the child's `own` tier and the guardian's `family` tier: never `keepers`, `private` or a root.
    expect([...proof.keys.keys()].sort()).toEqual([own, family['family']!].sort());
    expect(proof.keys.get(own)!.size).toBeGreaterThan(0);
    scope.cancel();
    await s.close();
  });

  it('the new device accepts a record chain that advanced after the code was issued (pinned prefix, then signed extensions)', async () => {
    const { w, s, child } = await guardianWithChild();
    const f = s.fathom();
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr), target = newDeviceKey(w.rng);
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, target, qr.device, qr.code))).kind).toBe('candidate');
    expect((await f.confirmChildDeviceSetup(issued.ceremony)).kind).toBe('bound');
    // The record advances one version before the packet is built.
    await s.withHost(async (host) => {
      const record = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { storage: { mode: 2, relays: [...RELAYS, 'wss://relay.three.example'], media: [] } }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('advance refused: ' + saved.reason);
    });
    await s.settled();
    expect(f.snapshot()!.ledger.record.version).toBe(qr.headVersion + 1);
    const packet = await f.childDeviceSetupPacket(issued.ceremony);
    if (packet.kind !== 'packet') throw new Error('packet refused: ' + packet.reason);
    const scope = new OpeningScope();
    const proof = proveChildDeviceSetup({ qr, device: target, wires: packet.wires, scope });
    expect(proof.chain.records.at(-1)!.version).toBe(qr.headVersion + 1);
    scope.cancel();
    await s.close();
  });

  it('no setup data goes to a new device that a pending removal names (04 §6)', async () => {
    const { w, s, child } = await guardianWithChild();
    const f = s.fathom();
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr), target = newDeviceKey(w.rng);
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, target, qr.device, qr.code))).kind).toBe('candidate');
    expect((await f.confirmChildDeviceSetup(issued.ceremony)).kind).toBe('bound');
    // The guardian removes the just-bound device before the packet is (re)built; the removal is not batched yet.
    const removal = await f.save({ vaultOwner: child, tierName: 'own', content: { type: 'device', item: deviceItemId(target.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } });
    if (!removal.ok) throw new Error('removal refused: ' + removal.reason);
    expect(removalNamedDevices(f.snapshot()!.ledger).has(target.pubkey)).toBe(true);
    expect(await f.childDeviceSetupPacket(issued.ceremony)).toEqual({ kind: 'refused', reason: 'recipient-not-bound' });
    await s.close();
  });

  it('a second distinct hello for the code holds the ceremony; a hello from a known key ends it', async () => {
    const { w, s, child } = await guardianWithChild();
    const f = s.fathom();
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr);
    const first = newDeviceKey(w.rng), wire = hello(w, first, qr.device, qr.code);
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, wire)).kind).toBe('candidate');
    // The same hello again is the same candidate; a hello with another code is ignored.
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, wire)).kind).toBe('candidate');
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, newDeviceKey(w.rng), qr.device, '00'.repeat(16)))).kind).toBe('ignored');
    expect(await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, newDeviceKey(w.rng), qr.device, qr.code))).toEqual({ kind: 'held', reason: 'competing-hello' });
    expect((await f.confirmChildDeviceSetup(issued.ceremony)).kind).toBe('refused');
    // A hello from a key the family already knows (here the child's identity) ends the set-up with a plain message.
    const again = await f.issueChildDeviceSetup({ child });
    if (!again.ok) throw new Error(again.reason);
    const code = parseChildDeviceSetupQr(again.qr);
    expect(await f.acceptChildDeviceSetupHello(again.ceremony, hello(w, w.persona('sam').key, code.device, code.code))).toEqual({ kind: 'held', reason: 'known-device' });
    await s.close();
  });

  it('a hello from a key the record lists for a member, with no binding this guardian can read, is a known device, as for an adult\'s (02 §3; review R2-05)', async () => {
    const { w, s, child } = await guardianWithChild();
    const f = s.fathom();
    const listed = newDeviceKey(w.rng), later = newDeviceKey(w.rng);
    const list = async (key: DeviceKey): Promise<void> => {
      await s.withHost(async (host) => {
        const record = host.fathom().snapshot()!.ledger.record, person = record.managing;
        const signed = await signRecord(host.signer!, nextRecord(latestRecordEvent(host.fathom().snapshot()!), { devices: { ...record.devices, [person]: [...(record.devices[person] ?? []), key.pubkey] } }), w.clock.nowSeconds());
        const saved = await host.fathom().save(familyFact(signed));
        if (!saved.ok) throw new Error('record refused: ' + saved.reason);
      });
      await s.settled();
    };
    await list(listed);
    expect(f.snapshot()!.ledger.devices.has(listed.pubkey)).toBe(false);
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr);
    expect(await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, listed, qr.device, qr.code))).toEqual({ kind: 'held', reason: 'known-device' });
    // Listed after its hello showed the words: confirming refuses and writes no binding.
    const again = await f.issueChildDeviceSetup({ child });
    if (!again.ok) throw new Error(again.reason);
    const code = parseChildDeviceSetupQr(again.qr);
    expect((await f.acceptChildDeviceSetupHello(again.ceremony, hello(w, later, code.device, code.code))).kind).toBe('candidate');
    await list(later);
    expect(await f.confirmChildDeviceSetup(again.ceremony)).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    expect(f.snapshot()!.ledger.devices.has(later.pubkey)).toBe(false);
    await s.close();
  });

  it('a code is valid 10 minutes of this device\'s clock as it ran: a clock moved back ends it, not extends it (02 §3; review R2-06)', async () => {
    const { w, s, child } = await guardianWithChild();
    const f = s.fathom();
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr);
    await w.clock.advance(-3_600_000);
    expect(await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, newDeviceKey(w.rng), qr.device, qr.code))).toEqual({ kind: 'held', reason: 'expired' });
    // The same between the words and the confirmation.
    await w.clock.advance(3_600_000);
    const again = await f.issueChildDeviceSetup({ child });
    if (!again.ok) throw new Error(again.reason);
    const code = parseChildDeviceSetupQr(again.qr);
    await w.clock.advance(10_000);
    expect((await f.acceptChildDeviceSetupHello(again.ceremony, hello(w, newDeviceKey(w.rng), code.device, code.code))).kind).toBe('candidate');
    await w.clock.advance(-60_000);
    expect(await f.confirmChildDeviceSetup(again.ceremony)).toEqual({ kind: 'refused', reason: 'expired' });
    await s.close();
  });

  it('a competing hello judged while the words are being confirmed leaves no binding written', async () => {
    const { w, s, child } = await guardianWithChild();
    const f = s.fathom();
    const issued = await f.issueChildDeviceSetup({ child });
    if (!issued.ok) throw new Error(issued.reason);
    const qr = parseChildDeviceSetupQr(issued.qr), first = newDeviceKey(w.rng);
    expect((await f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, first, qr.device, qr.code))).kind).toBe('candidate');
    // The competing hello is judged first; the confirmation, started meanwhile, sees the held ceremony and writes nothing.
    const [held, confirmed] = await Promise.all([f.acceptChildDeviceSetupHello(issued.ceremony, hello(w, newDeviceKey(w.rng), qr.device, qr.code)),
      f.confirmChildDeviceSetup(issued.ceremony)]);
    expect(held).toEqual({ kind: 'held', reason: 'competing-hello' });
    expect(confirmed).toEqual({ kind: 'refused', reason: 'state-not-ready' });
    expect(f.snapshot()!.ledger.devices.has(first.pubkey)).toBe(false);
    // The other way round: a confirmation already under way binds the first key, and the later hello cannot undo it.
    const again = await f.issueChildDeviceSetup({ child });
    if (!again.ok) throw new Error(again.reason);
    const code = parseChildDeviceSetupQr(again.qr), second = newDeviceKey(w.rng);
    expect((await f.acceptChildDeviceSetupHello(again.ceremony, hello(w, second, code.device, code.code))).kind).toBe('candidate');
    const [bound, late] = await Promise.all([f.confirmChildDeviceSetup(again.ceremony), f.acceptChildDeviceSetupHello(again.ceremony, hello(w, newDeviceKey(w.rng), code.device, code.code))]);
    expect(bound.kind).toBe('bound');
    expect(late).toEqual({ kind: 'ignored' });
    expect(f.snapshot()!.ledger.devices.get(second.pubkey)?.person).toBe(child);
    await s.close();
  });

  it('refuses a child code for someone who is not a child, and a set-up in mode 1', async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian(undefined, { lock: false });
    const s = await w.open(w.main.runtime, row);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    const child = s.fathom().snapshot()!.ledger.record.children[0]!.pubkey;
    expect(await s.fathom().issueChildDeviceSetup({ child })).toEqual({ ok: false, reason: 'not-mode2' });
    await s.close();
    const m2 = await guardianWithChild();
    expect(await m2.s.fathom().issueChildDeviceSetup({ child: m2.row.person })).toEqual({ ok: false, reason: 'not-a-child' });
    await m2.s.close();
  });

  it('the new device refuses setup data with a key it may not hold, from another device, or for another binding', async () => {
    const { w, s, child, snap } = await guardianWithChild();
    const { qr, target, packet } = await bound(s, w, child);
    const record = snap.ledger.record, guardianVault = record.vaults.find((v) => v.pubkey !== child)!;
    const scope = new OpeningScope();
    const wrap = (tier: string, vault: string, sender: DeviceKey, binding: string): string => {
      const key = new Uint8Array(32).fill(7), epoch = 'e1-' + guardianVault.rootFp.slice(0, 8);
      const inventory = { plan: { vault, tier, device: sender.pubkey, proofEpoch: epoch }, keys: new Map([[epoch, key]]), chunks: [[epoch]], digest: 'ab'.repeat(32) } as unknown as SourceEpochInventory;
      return buildEpochWrap({ inventory, chunkIndex: 0, device: sender, recipient: target.pubkey, recipientBinding: binding, rng: w.rng, clock: w.clock, scope, check: () => {} }).wire;
    };
    const proofBinding = packet.wires.map((value) => verifySignedEvent(parseWire(value))!).find((event) => event.kind === 4460)!.id;
    const source = (await s.withHost((h) => readDeviceKey(h.keyStore)))!;
    const stranger = newDeviceKey(w.rng);
    const reason = (wires: readonly string[]): string => {
      try { proveChildDeviceSetup({ qr, device: target, wires, scope }); return 'accepted'; }
      catch (error) { return error instanceof ChildDeviceSetupError ? error.reason : String(error); }
    };
    // A delivery from a device other than the code's.
    expect(reason([...packet.wires, wrap(guardianVault.tiers['family']!, guardianVault.vaultId, stranger, proofBinding)])).toBe('sender-not-bound');
    // The guardian's `private` tier and the child's `keepers` tier, even from the setting-up device citing the real binding: never on a child's device.
    expect(reason([...packet.wires, wrap(guardianVault.tiers['private']!, guardianVault.vaultId, source, proofBinding)])).toBe('unsupported-scope');
    const childVault = record.vaults.find((v) => v.pubkey === child)!;
    expect(reason([...packet.wires, wrap(childVault.tiers['keepers']!, childVault.vaultId, source, proofBinding)])).toBe('unsupported-scope');
    // A delivery citing another binding.
    expect(reason([...packet.wires, wrap(guardianVault.tiers['family']!, guardianVault.vaultId, source, 'cd'.repeat(32))])).toBe('recipient-not-bound');
    // Missing the record chain.
    expect(reason(packet.wires.filter((value) => verifySignedEvent(parseWire(value))!.kind === 4460))).toBe('chain');
    // Another device's key cannot open it at all.
    expect(() => proveChildDeviceSetup({ qr, device: stranger, wires: packet.wires, scope })).toThrow();
    // An adult code is not a child code.
    expect(reason(packet.wires)).toBe('accepted');
    expect(() => proveChildDeviceSetup({ qr: { ...qr, type: 'fathom-adult-device-setup' }, device: target, wires: packet.wires, scope })).toThrow(ChildDeviceSetupError);
    scope.cancel();
    await s.close();
  });

  it('refuses another guardian\'s family tier from the setting-up device, even citing the real binding (a guardian attests only its own tier)', async () => {
    const { w, s, child } = await guardianWithChild();
    // A second guardian (no link from the child needed) with its own vault in the record.
    const other = newDeviceKey(w.rng), root = toHex(w.rng.bytes(32)), vaultId = toHex(w.rng.bytes(16));
    const tiers = { private: toHex(w.rng.bytes(16)), family: toHex(w.rng.bytes(16)) };
    await s.withHost(async (host) => {
      const latest = latestRecordEvent(host.fathom().snapshot()!), parsed = host.fathom().snapshot()!.ledger.record;
      const record = await signRecord(host.signer!, nextRecord(latest, {
        guardians: [...parsed.guardians.map((g) => ({ pubkey: g.pubkey, name: g.name, colour: g.colour })), { pubkey: other.pubkey, name: 'Dad', colour: 'green' }],
        vaults: [...parsed.vaults, { pubkey: other.pubkey, vaultId, rootFp: rootFingerprint(root), rootN: 1, tiers }] }), w.clock.nowSeconds());
      const saved = await host.fathom().save(familyFact(record));
      if (!saved.ok) throw new Error('second guardian refused: ' + saved.reason);
    });
    await s.settled();
    const { qr, target, packet } = await bound(s, w, child);
    const source = (await s.withHost((h) => readDeviceKey(h.keyStore)))!;
    const accepted = proveChildDeviceSetup({ qr, device: target, wires: packet.wires, scope: new OpeningScope() }), proofBinding = accepted.binding;
    expect(accepted.guardian).not.toBe(other.pubkey);
    const scope = new OpeningScope(), epoch = 'e1-' + rootFingerprint(root).slice(0, 8), key = tierKey(root, epoch, tiers.family);
    const inventory = { plan: { vault: vaultId, tier: tiers.family, device: source.pubkey, proofEpoch: epoch }, keys: new Map([[epoch, key]]), chunks: [[epoch]], digest: 'ab'.repeat(32) } as unknown as SourceEpochInventory;
    const wire = buildEpochWrap({ inventory, chunkIndex: 0, device: source, recipient: target.pubkey, recipientBinding: proofBinding, rng: w.rng, clock: w.clock, scope, check: () => {} }).wire;
    let reason = 'accepted';
    try { proveChildDeviceSetup({ qr, device: target, wires: [...packet.wires, wire], scope }); } catch (error) { reason = error instanceof ChildDeviceSetupError ? error.reason : String(error); }
    expect(reason).toBe('unsupported-scope');
    scope.cancel();
    await s.close();
  });

  it('the child\'s device installs a child profile that reads its own tier and the guardian\'s family tier, and nothing adult-only', async () => {
    const { w, s, row, child, snap } = await guardianWithChild();
    const { qr, target, packet } = await bound(s, w, child);
    const scope = new OpeningScope();
    const proof = proveChildDeviceSetup({ qr, device: target, wires: packet.wires, scope });
    const installed = await installChildDevice({ db: w.db, rng: w.rng, clock: w.clock, locks: w.locks, keyStoreFor: w.keyStoreFor,
      deleteStore: async () => { throw new Error('nothing is replaced here'); },
      openStore: async (device) => { if (!w.stores.has(device)) w.stores.set(device, memoryStore()); return w.stores.get(device)!; } }, { qr, device: target, proof });
    scope.cancel();
    if (!installed.ok) throw new Error(installed.reason);
    expect(installed.profile.role).toBe('child');
    expect(installed.profile.person).toBe(child);
    // Nothing goes to it before the record lists it (04 §5).
    expect(await s.fathom().ensureFamilyEpochFanout({ expectedRecord: s.fathom().snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'unchanged' });
    await listDevice(w, s, child, target.pubkey);
    const listing = s.fathom().snapshot()!.ledger.record.eventId; expect(listing).not.toBe(snap.ledger.record.eventId);
    // The guardian's ordinary fan-out now delivers its `family` tier to the child's device too (04 §5); the child's device accepts it below.
    const fanout = await s.fathom().ensureFamilyEpochFanout({ expectedRecord: s.fathom().snapshot()!.ledger.record.eventId });
    expect(fanout).toMatchObject({ kind: 'committed' });
    const toChild = (await w.store(row).events()).filter((event) => event.kind === 1059 && (JSON.parse(event.wire) as { tags: string[][] }).tags.some((tag) => tag[0] === 'p' && tag[1] === target.pubkey));
    expect(toChild.length).toBeGreaterThan(0);
    await s.close();
    await w.main.runtime.closeProfile();
    const cs = await w.open(w.tab().runtime, installed.profile);
    const f = cs.fathom(), childSnap = f.snapshot()!;
    expect(childSnap.ledger.record.eventId).toBe(listing);
    expect(childSnap.ledger.devices.get(target.pubkey)?.person).toBe(child);
    const record = childSnap.ledger.record, guardianVault = record.vaults.find((v) => v.pubkey !== child)!, childVault = record.vaults.find((v) => v.pubkey === child)!;
    const first = (fp: string) => 'e1-' + fp.slice(0, 8);
    expect(f.canReadEpoch(childVault.tiers['own']!, first(childVault.rootFp))).toBe(true);
    expect(f.canReadEpoch(guardianVault.tiers['family']!, first(guardianVault.rootFp))).toBe(true);
    expect(f.canReadEpoch(guardianVault.tiers['private']!, first(guardianVault.rootFp))).toBe(false);
    expect(f.canReadEpoch(childVault.tiers['keepers']!, first(childVault.rootFp))).toBe(false);
    for (const wrap of toChild) expect((await f.acceptDeviceEpochEnvelope(wrap.wire, { expectedRecord: childSnap.ledger.record.eventId })).kind).toBe('accepted');
    // The child's device writes in its own tier.
    const saved = await f.save({ vaultOwner: child, tierName: 'own', content: { type: 'entry', item: '1'.padStart(32, '0'), op: 'create', set: { date: '2026-10-31', mode: 'write', title: 'From the child', text: 'Hello.' } } });
    expect(saved.ok).toBe(true);
    await cs.close();
    await w.tab().runtime.closeProfile();
    // A rotation of the child's `own` tier on the guardian's device (04 §6): the guardian's ordinary child fan-out delivers the new epoch to the child's device.
    const gs = await w.open(w.main.runtime, row);
    const gsnap = gs.fathom().snapshot()!, childEntry = gsnap.ledger.record.vaults.find((v) => v.pubkey === child)!;
    const rotation = rotationConfig(gsnap, childEntry, ['own'])!;
    const state = gsnap.model.items.get(itemKey(child, childEntry.vaultId, 'vault.config'))?.result.state;
    const rotated = await gs.fathom().saveMany([rotation.req], { expectedItems: [{ vaultOwner: child, item: childEntry.vaultId, type: 'vault.config', factIds: state?.factIds ?? null }] });
    expect(rotated.ok).toBe(true);
    await gs.settled();
    const second = rotation.epochs[childEntry.tiers['own']!]!;
    expect(second).toBe('e2-' + childEntry.rootFp.slice(0, 8));
    const before = new Set((await w.store(row).events()).map((event) => event.id));
    const own = await gs.fathom().ensureChildEpochFanout({ expectedRecord: gs.fathom().snapshot()!.ledger.record.eventId });
    expect(own).toMatchObject({ kind: 'committed', created: 1 });
    const fresh = (await w.store(row).events()).filter((event) => !before.has(event.id) && event.kind === 1059);
    expect(fresh.length).toBe(1);
    expect((JSON.parse(fresh[0]!.wire) as { tags: string[][] }).tags).toEqual([['p', target.pubkey]]);
    // The publish lane's epoch proof re-proves both shapes from current state and takes each wrap's own (the `own` one and an earlier `family` one).
    const port = gs.fathom().outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id, expectedRecord = gs.fathom().snapshot()!.ledger.record.eventId;
    expect(await port.inspectEpochPublication({ expectedRecord, wrapId: fresh[0]!.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence', tierId: childEntry.tiers['own'], recipient: target.pubkey });
    expect(await port.inspectEpochPublication({ expectedRecord, wrapId: toChild[0]!.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence',
      tierId: gsnap.ledger.record.vaults.find((v) => v.pubkey === row.person)!.tiers['family'] });
    // Every plan's targets are proved, but only the named scope's inventory is built: one per inspected wrap, of that wrap's tier.
    const ownTier = childEntry.tiers['own']!, familyTier = gsnap.ledger.record.vaults.find((v) => v.pubkey === row.person)!.tiers['family']!;
    const built = (): string[] => vi.mocked(buildSourceEpochInventory).mock.calls.map(([args]) => args.plan.tier);
    vi.mocked(buildSourceEpochInventory).mockClear();
    expect(await port.inspectEpochPublication({ expectedRecord, wrapId: toChild[0]!.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence', tierId: familyTier });
    expect(built()).toEqual([familyTier]);
    vi.mocked(buildSourceEpochInventory).mockClear();
    expect(await port.inspectEpochPublication({ expectedRecord, wrapId: fresh[0]!.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence', tierId: ownTier });
    expect(built()).toEqual([ownTier]);
    // A child's scope whose targets cannot be proved holds up only its own wraps: the `family` wrap is still proved and published (each scope proved alone).
    failOwnProof.on = true;
    try {
      expect(await port.inspectEpochPublication({ expectedRecord, wrapId: toChild[0]!.id, endpoint })).toMatchObject({ kind: 'current-epoch-evidence', tierId: familyTier });
      expect(await port.inspectEpochPublication({ expectedRecord, wrapId: fresh[0]!.id, endpoint })).toEqual({ kind: 'refused', reason: 'recipient-not-ready' });
    } finally { failOwnProof.on = false; }
    // Staging again adds nothing.
    expect(await gs.fathom().ensureChildEpochFanout({ expectedRecord: gs.fathom().snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'unchanged', created: 0, existing: 1 });
    await gs.close();
    await w.main.runtime.closeProfile();
    const cs2 = await w.open(w.tab().runtime, installed.profile), f2 = cs2.fathom();
    expect(f2.canReadEpoch(childEntry.tiers['own']!, second)).toBe(false);
    expect(await f2.acceptDeviceEpochEnvelope(fresh[0]!.wire, { expectedRecord: f2.snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'accepted', added: 1 });
    expect(f2.canReadEpoch(childEntry.tiers['own']!, second)).toBe(true);
    await cs2.close();
    // A second install for the same child on this device is refused.
    expect((await installChildDevice({ db: w.db, rng: w.rng, clock: w.clock, locks: w.locks, keyStoreFor: w.keyStoreFor, openStore: async () => memoryStore(), deleteStore: async () => { throw new Error('nothing is replaced here'); } },
      { qr, device: target, proof })).ok).toBe(false);
  });
});
