import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner } from '../../../test/fake-signer';
import { scenario } from '../../../test/fixtures/scenario';
import { sealedMeta } from '../../../test/sealed-meta';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import {
  deviceItemId,
  epochId,
  epochIndexName,
  epochKeyName,
  fromHex,
  itemKey,
  newDeviceKey,
  openRootHello,
  openRootLock,
  parseWire,
  readRootsIndex,
  rootFingerprint,
  rootKeyName,
  rootsIndexName,
  storeRoot,
  tierKey,
  utf8,
  verifySignedEvent,
  wireJson,
  type DeviceKey,
  type Fathom,
  type VerifiedEvent,
} from '../core';
import { toHex } from '../core/bytes';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { OpeningScope } from '../core/opening';
import { buildDeviceSetupRoot, openDeviceSetupMessage } from '../core/sync/device-setup-message';
import { readFactTags } from '../core/events/fact-event';
import { inProcessLocks, insecureSeededRng, memoryKeyStore } from '../core/ports';
import { openFathom } from '../core/session';
import { memoryStore } from '../core/store/memory';
import { META, outboxKeyOf, type Store } from '../core/store/store';
import { rerootNamingKey, rerootProofName } from '../core/sync/reroot-publication-evidence';
import { decodeRerootLocksMarker, rerootLocksMarkerName } from '../core/sync/reroot-locks-marker';
import { planOutbox } from '../core/sync/outbox';
import type { SessionOutbox } from '../core/sync/outbox-session';
import { localQueueView } from '../views';
import type { Confirmation } from './confirm';
import { beginRemoveDevice, currentCut, readDeviceRemoval, removableDevices, runRemoveDevice } from './device-removal';
import { routeDeviceWrap, routeIdentityWrap } from './wrap-router';
import { rotateForRemovals } from './tier-rotation';
import { listHelloRoot } from './root-hello';
import { DEVICE_REMOVAL_NAME, writeSealedJson } from './key-names';
import type { ProfileRow } from './profiles';
import type { SessionHost } from './runtime-ports';

// Removing one of this person's own devices (spec 02 §4, 04 §6; M4 plan Task 9), over real core sessions: Mum's phone removes Mum's laptop while Mum's tablet
// remains. Test PINs are 123456 (none is needed here: the profiles are not locked).

const sessions: Fathom[] = [];
afterEach(async () => {
  for (const f of sessions.splice(0)) await f.close();
});
const signal = () => new AbortController().signal;
const ENTRY = (n: number) => ({ type: 'entry' as const, item: n.toString(16).padStart(32, '0'), op: 'create' as const, set: { date: '2026-10-30', mode: 'write', text: `entry ${n}` } });

/** U10: Dad's `private` tier id moved to a fresh id, and his old `private` id relabelled `Swimming club` (an audience name), by a record version Mum signs. */
const RELABELLED = 'c5'.repeat(16);

async function world(o: { who?: 'mum' | 'dad'; relabel?: boolean } = {}) {
  const who = o.who ?? 'mum';
  const phoneName = who === 'mum' ? 'mumPhone' : 'dadPhone';
  const rng = insecureSeededRng('device-removal');
  const laptop = newDeviceKey(rng), tablet = newDeviceKey(rng);
  const s = scenario({ mumLaptop: { key: laptop, owner: who }, mumTablet: { key: tablet, owner: who } });
  s.standardFamily();
  // The phone binds the laptop and the tablet (02 §2: another of that adult's bound devices); the person's identity batches the phone's facts.
  s.bindChild(phoneName, laptop);
  s.bindChild(phoneName, tablet);
  s.batch(phoneName);
  // The laptop and the tablet each wrote something before the removal, batched by the person.
  const laptopOld = s.fact(laptop, who, 'private', ENTRY(1));
  s.batch(laptop);
  s.fact(tablet, who, 'private', ENTRY(2));
  s.batch(tablet);
  const mum = s.fx.people[who].pubkey;
  // A record version that lists the laptop and the tablet (the directory, 01 §3), so record fan-out has listed devices to choose between. Mum manages the family
  // and her phone carries the version as the `family` fact (06 §4).
  const v2 = JSON.parse(s.fx.recordEvents[1]!.content) as Record<string, unknown>;
  const devices = { ...(v2['devices'] as Record<string, string[]>) };
  devices[mum] = [s.fx.devices[phoneName].pubkey, laptop.pubkey, tablet.pubkey];
  const v3 = s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_100, tags: [], content: JSON.stringify({ ...v2, version: 3, devices }) });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: JSON.parse(wireJson(v3)) as unknown } });
  s.batch('mumPhone');
  const records = [...s.fx.recordEvents, v3];
  if (o.relabel) {
    const dad = s.fx.vaults.dad;
    const vaults = (v2['vaults'] as { pubkey: string; tiers: Record<string, string> }[]).map((v) => v.pubkey === dad.owner
      ? { ...v, tiers: { private: RELABELLED, family: dad.tiers.family!, 'Swimming club': dad.tiers.private! } } : v);
    const v4 = s.fx.signAs('mum', { kind: 4464, created_at: 1_700_000_200, tags: [], content: JSON.stringify({ ...v2, version: 4, devices, vaults }) });
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'edit', set: { record: JSON.parse(wireJson(v4)) as unknown } });
    s.batch('mumPhone');
    records.push(v4);
  }
  const clock = fakeClock(1_800_000_000_000);
  const locks = inProcessLocks();

  async function device(key: DeviceKey, name: string, as: 'mum' | 'dad' = who) {
    const keyStore = memoryKeyStore(), store: Store = memoryStore(), person = s.fx.people[as].pubkey;
    // Mum's devices hold her vault's root and, as a guardian's, every child's (04 §4); never Dad's.
    for (const v of [s.fx.vaults[as], s.fx.vaults.sam, s.fx.vaults.ada]) {
      const fp = rootFingerprint(v.root);
      await keyStore.put(rootKeyName(v.vaultId, fp), fromHex(v.root, 32));
      await keyStore.put(rootsIndexName(v.vaultId), utf8(JSON.stringify([fp])));
    }
    // Dad's devices delivered his family tier's epoch to Mum's (04 §5), so her devices read his device facts.
    const other = s.fx.vaults[as === 'mum' ? 'dad' : 'mum'], otherEpoch = epochId(1, other.root), otherKey = tierKey(other.root, otherEpoch, other.tiers.family!);
    await keyStore.put(epochKeyName(other.tiers.family!, otherEpoch), otherKey);
    await keyStore.put(epochIndexName(other.tiers.family!), utf8(JSON.stringify([otherEpoch])));
    const mine = s.events.filter((e) => e.pubkey === key.pubkey).map((e) => readFactTags(e)!.counter);
    await store.commit({
      events: { put: s.events.map((e) => ({ id: e.id, wire: wireJson(e), kind: e.kind, author: e.pubkey, v: readFactTags(e)?.tierId ?? null, c: readFactTags(e)?.counter ?? null, authored: e.pubkey === key.pubkey, storedAt: 1_800_000_000 })) },
      meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)), [META.counter]: String(Math.max(0, ...mine)) }),
    });
    const signer = fakeSigner({ key: s.fx.people[as].key, clock });
    const deps = { store, keyStore, locks, device: key, person, signer, rng: insecureSeededRng(`session-${name}`), clock, outboxEndpoints: browserEndpointCodec, pause: async () => {}, closeWaitMs: 0, batchSaveHeld: () => control.batchHeld };
    const f = await openFathom(deps);
    sessions.push(f);
    /** Close this session and open the profile again over the same database and KeyStore (a reload). */
    const reopen = async (): Promise<Fathom> => {
      await f.close();
      const again = await openFathom(deps);
      sessions.push(again);
      return again;
    };
    const profile = { id: name, person, device: key.pubkey, role: 'guardian', name: as, colour: 'blue', lock: 'none', lockRequired: false, setup: null, cursor: 0 } as unknown as ProfileRow;
    const host = { profile, fathom: () => f, store, keyStore, device: key, signer } as unknown as SessionHost;
    return { f, store, keyStore, signer, host, key, reopen };
  }

  const phone = await device(s.fx.devices[phoneName], 'phone');
  const lap = await device(laptop, 'laptop');
  const tab = await device(tablet, 'tablet');
  const confirms: Confirmation[] = [];
  const control = { confirm: true, crashAt: null as string | null, batchHeld: false };
  const ports = {
    clock,
    rng: insecureSeededRng('removal-flow'),
    confirm: async (req: Confirmation) => {
      confirms.push(req);
      return control.confirm;
    },
    checkpoint: (point: string) => {
      if (point === control.crashAt) {
        control.crashAt = null;
        throw new Error(`crash at ${point}`);
      }
    },
    onError: () => undefined,
  };
  /** Every event the phone holds, as wire objects, for another device to receive (what the relays would carry). */
  const phoneEvents = async () => (await phone.store.events()).map((r) => JSON.parse(r.wire) as unknown);
  return { s, laptop, tablet, laptopOld, phone, lap, tab, ports, confirms, control, mum, phoneEvents, phoneKey: s.fx.devices[phoneName], device };
}

type World = Awaited<ReturnType<typeof world>>;

async function removeLaptop(w: World) {
  expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
  return runRemoveDevice(w.phone.host, w.ports, signal());
}

/** The confirmed device root locks (04 §4) among `store`'s wraps addressed to `key`, opened with that device key as the device itself would (no signer). */
async function rootDeliveries(store: Store, key: DeviceKey) {
  const out: { wire: string; vault: string; fp: string; binding: string; sender: string }[] = [];
  for (const r of await store.events()) {
    if (r.kind !== 1059 || !verifySignedEvent(parseWire(r.wire))?.tags.some((t) => t[0] === 'p' && t[1] === key.pubkey)) continue;
    const scope = new OpeningScope();
    try {
      const o = openDeviceSetupMessage(r.wire, key, scope, () => {});
      if (o.kind === 'root') out.push({ wire: r.wire, vault: o.vault, fp: rootFingerprint(toHex(o.root)), binding: o.recipientBinding, sender: o.sender });
    } catch {
      // a record or epoch wrap to the same device: not a root delivery
    } finally {
      scope.cancel();
    }
  }
  return out;
}

/** The identity root locks in `store` that `signer` opens for `vaultId`, by the fingerprint of the root each holds. */
async function identityLocks(store: Store, signer: ReturnType<typeof fakeSigner>, vaultId: string): Promise<string[]> {
  const out: string[] = [];
  for (const r of await store.events()) {
    const wrap = verifySignedEvent(parseWire(r.wire));
    if (!wrap || wrap.kind !== 1059 || !wrap.tags.some((t) => t[0] === 'p' && t[1] === signer.pubkey)) continue;
    const o = await openRootLock({ wrap, signer });
    if (o.ok && o.vaultId === vaultId) out.push(rootFingerprint(o.root));
  }
  return out;
}

/** The epoch a stored fact was sealed under (spec 04 §2 header). */
const epochOf = (ev: VerifiedEvent): string => readFactHeader(ev.content).epochId;

describe('removing one of this person\'s devices (spec 02 §4, 04 §6)', () => {
  it('removes the laptop at its last batch, re-roots Mum\'s and the children\'s vaults, and signs the record with the new fingerprints', async () => {
    const w = await world();
    const before = w.phone.f.snapshot()!;
    const laptopChain = before.ledger.chainFor(w.laptop.pubkey, w.mum);
    expect(removableDevices(before, w.mum, w.s.fx.devices.mumPhone.pubkey)).toEqual([w.laptop.pubkey, w.tablet.pubkey].sort());
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    expect(w.confirms).toEqual([{ kind: 'remove-device', name: 'Device', device: w.laptop.pubkey, npub: null }]); // The laptop has not said which session key is its own, so nothing is named (views/people.test.ts: `signetName`).
    const snap = w.phone.f.snapshot()!;
    expect(snap.ledger.devices.get(w.laptop.pubkey)).toMatchObject({ cut: `1:${laptopChain[0]!.eventId}`, by: 'device' });
    expect(snap.ledger.devices.get(w.tablet.pubkey)?.cut).toBeNull();
    // The second batch at the end confirms the successor notes written after the removal's batch (03 §4: a batch covers them).
    const configs = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'vault.config' && f.author === w.phoneKey.pubkey);
    expect(configs).toHaveLength(3);
    expect(configs.every((f) => f.batchN !== null)).toBe(true);
    const rec = snap.records.at(-1)!;
    const was = before.records.at(-1)!;
    expect(rec.version).toBe(was.version + 1);
    for (const v of [w.s.fx.vaults.mum, w.s.fx.vaults.sam, w.s.fx.vaults.ada]) {
      const entry = rec.vaults.find((e) => e.vaultId === v.vaultId)!;
      expect(entry.rootN).toBe(2);
      expect(entry.rootFp).not.toBe(rootFingerprint(v.root));
      // The new root is held, under its fingerprint, and named current by the vault's config (the successor note, 06 §6).
      expect(await readRootsIndex(w.phone.keyStore, v.vaultId)).toContain(entry.rootFp);
      const cfg = snap.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean; n: number }> };
      expect(Object.entries(cfg.roots).filter(([, r]) => r.current)).toEqual([[entry.rootFp, expect.objectContaining({ n: 2 })]]);
      expect(cfg.roots[rootFingerprint(v.root)]).toMatchObject({ current: false, n: 1 });
    }
    // A reload reads everything again: the record names the new root, and the old root (kept in KeyStore) opens the config and the facts sealed before (04 §6).
    const again = await w.phone.reopen();
    const reread = again.snapshot()!;
    expect(reread.ledger.devices.get(w.s.fx.devices.mumPhone.pubkey)?.cut).toBeNull();
    expect(reread.ledger.devices.get(w.laptop.pubkey)?.cut).not.toBeNull();
    expect(reread.model.items.get(itemKey(w.mum, ENTRY(1).item, 'entry'))?.result.state?.fields['text']).toBe('entry 1');
    expect(reread.records.at(-1)!.eventId).toBe(rec.eventId);
    w.phone.host.fathom = () => again;
    // Dad's vault is not Mum's to re-root.
    expect(rec.vaults.find((e) => e.vaultId === w.s.fx.vaults.dad.vaultId)!.rootN).toBe(1);
    expect(await readDeviceRemoval(w.phone.keyStore)).toBeNull();
    // New facts are sealed under the new root's first epoch (04 §1).
    const saved = await again.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(10) });
    expect(saved.ok).toBe(true);
    const fp = rec.vaults.find((e) => e.pubkey === w.mum)!.rootFp;
    if (saved.ok) expect(epochOf(saved.event)).toBe(`e1-${fp.slice(0, 8)}`);
  });

  it.each([['state-not-ready', 'catching-up'], ['scope-too-large', 'cannot-send'], ['invalid-local-state', 'cannot-send']] as const)('a fan-out refused with %s does not finish as if everything were done: the screen is told %s', async (reason, why) => {
    const w = await world(), keysWaiting = vi.fn();
    const f = w.phone.f, fathom = Object.create(f) as typeof f;
    Object.defineProperty(fathom, 'ensureFamilyEpochFanout', { value: async () => ({ kind: 'refused', reason }) });
    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    const host = { ...w.phone.host, fathom: () => fathom } as typeof w.phone.host;
    expect(await runRemoveDevice(host, { ...w.ports, keysWaiting }, signal())).toEqual({ status: 'done' });
    expect(keysWaiting).toHaveBeenLastCalledWith(why);
  });

  it.each([['state-not-ready', 'catching-up'], ['missing-keys', 'catching-up'], ['scope-too-large', 'cannot-send']] as const)('a child\'s or audience scope held by %s does not finish as if everything were done either: %s', async (reason, why) => {
    const w = await world(), keysWaiting = vi.fn();
    const f = w.phone.f, fathom = Object.create(f) as typeof f;
    Object.defineProperty(fathom, 'ensureChildEpochFanout', { value: async () => ({ kind: 'unchanged', recordId: 'e'.repeat(64), created: 0, existing: 0, remaining: 0, waitingForBindings: 0, dispatch: 'blocked', failed: [reason] }) });
    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    const host = { ...w.phone.host, fathom: () => fathom } as typeof w.phone.host;
    expect(await runRemoveDevice(host, { ...w.ports, keysWaiting }, signal())).toEqual({ status: 'done' });
    expect(keysWaiting).toHaveBeenLastCalledWith(why);
  });

  it('cuts at the batch that arrived while the confirmation was open, not the one before it (02 §4: the earliest cut wins; R4-03)', async () => {
    const w = await world();
    const before = w.phone.f.snapshot()!.ledger.chainFor(w.laptop.pubkey, w.mum);
    w.ports.confirm = async (req: Confirmation) => {
      w.confirms.push(req);
      // While the person reads the dialog, the laptop's next batch reaches the phone.
      const later = w.s.fact(w.laptop, 'mum', 'private', ENTRY(9)), batch = w.s.batch(w.laptop);
      await w.phone.f.receive([later, batch].map((event) => JSON.parse(wireJson(event)) as unknown));
      return true;
    };
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const snap = w.phone.f.snapshot()!, chain = snap.ledger.chainFor(w.laptop.pubkey, w.mum);
    expect(chain).toHaveLength(before.length + 1);
    expect(snap.ledger.devices.get(w.laptop.pubkey)).toMatchObject({ cut: `${chain.length}:${chain.at(-1)!.eventId}`, by: 'device' });
  });

  // Goes round the facade: this is a raw session with `batchSaveHeld` set by hand, so it proves the `held` branch of the removal and nothing about whether a person can reach it. In the app a removal
  // running when the screen opens is waited for first, and one that would start during it is refused and shows as waiting (`root-source-transfer.test.ts`, 02 §3).
  it('a batch standing aside for a device set-up is not taken for saved: the removal waits with nothing cut or re-rooted, and finishes once the hold ends', async () => {
    const w = await world();
    w.control.batchHeld = true;
    expect(await removeLaptop(w)).toEqual({ status: 'waiting', cause: 'working' });
    expect(w.phone.f.snapshot()!.ledger.devices.get(w.laptop.pubkey)?.cut).toBeNull();
    expect(await w.phone.keyStore.get(DEVICE_REMOVAL_NAME)).not.toBeNull();
    w.control.batchHeld = false;
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    expect(w.phone.f.snapshot()!.ledger.devices.get(w.laptop.pubkey)?.cut).not.toBeNull();
  });

  it('a fan-out that went through tells the screen nothing is waiting', async () => {
    const w = await world(), keysWaiting = vi.fn();
    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.phone.host, { ...w.ports, keysWaiting }, signal())).toEqual({ status: 'done' });
    expect(keysWaiting).toHaveBeenLastCalledWith(null);
  });

  it('locks each new root to its holders and stages delivery only for the devices that remain', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const wraps = (await w.phone.store.events()).filter((r) => r.kind === 1059).map((r) => verifySignedEvent(parseWire(r.wire))!);
    const addressed = new Set(wraps.map((x) => x.tags.find((t) => t[0] === 'p')![1]!));
    expect(addressed.has(w.laptop.pubkey)).toBe(false);
    // The record goes to the live listed devices (the tablet among them) and the family's guardians; the new family epochs to Dad's phone.
    expect(addressed.has(w.tablet.pubkey)).toBe(true);
    expect(addressed.has(w.s.fx.devices.dadPhone.pubkey)).toBe(true);
    // Mum's identity root lock holds the new root of her vault.
    const rec = w.phone.f.snapshot()!.records.at(-1)!;
    const mumVault = rec.vaults.find((e) => e.pubkey === w.mum)!;
    const opened = [];
    for (const x of wraps.filter((x) => x.tags.some((t) => t[1] === w.mum))) opened.push(await openRootLock({ wrap: x, signer: w.phone.signer }));
    expect(opened.some((o) => o.ok && o.vaultId === mumVault.vaultId && rootFingerprint(o.root) === mumVault.rootFp)).toBe(true);
    // The children's new roots are locked to both guardians and to the child (04 §3).
    const sam = rec.vaults.find((e) => e.pubkey === w.s.fx.people.sam.pubkey)!;
    expect(opened.some((o) => o.ok && o.vaultId === sam.vaultId && rootFingerprint(o.root) === sam.rootFp)).toBe(true);
    expect(addressed.has(w.s.fx.people.sam.pubkey)).toBe(true);
  });

  it('a root already in the KeyStore but not in the open keys (an earlier delivery stored it and the reload then failed) is taken up by a later copy', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const vaultId = w.s.fx.vaults.mum.vaultId;
    const newFp = w.phone.f.snapshot()!.records.at(-1)!.vaults.find((e) => e.vaultId === vaultId)!.rootFp;
    const mine = (await rootDeliveries(w.phone.store, w.tablet)).find((d) => d.vault === vaultId)!;
    await w.tab.f.receive(await w.phoneEvents());
    await storeRoot(w.tab.keyStore, vaultId, toHex((await w.phone.keyStore.get(rootKeyName(vaultId, newFp)))!));
    const before = w.tab.f.keyAccessRevision;
    expect(await w.tab.f.acceptDeviceRootEnvelope(mine.wire)).toEqual({ ok: true, vaultId, rootFp: newFp });
    expect(w.tab.f.keyAccessRevision).not.toBe(before);
    const again = w.tab.f.keyAccessRevision;
    expect(await w.tab.f.acceptDeviceRootEnvelope(mine.wire)).toEqual({ ok: true, vaultId, rootFp: newFp });
    expect(w.tab.f.keyAccessRevision).toBe(again);
  });
  it('keeps old entries readable on a remaining device, which installs the new root from its device delivery without the signer; the removed device cannot', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const vaultId = w.s.fx.vaults.mum.vaultId;
    const newFp = w.phone.f.snapshot()!.records.at(-1)!.vaults.find((e) => e.vaultId === vaultId)!.rootFp;
    // The phone delivered each new root to the tablet's device key, citing the tablet's binding (04 §4), and to no device of the laptop.
    const tabletBinding = w.tab.f.snapshot()!.ledger.devices.get(w.tablet.pubkey)!.bindingFactId;
    const delivered = await rootDeliveries(w.phone.store, w.tablet);
    expect(delivered.map((d) => d.vault).sort()).toEqual([w.s.fx.vaults.mum.vaultId, w.s.fx.vaults.sam.vaultId, w.s.fx.vaults.ada.vaultId].sort());
    expect(delivered.every((d) => d.binding === tabletBinding && d.sender === w.phoneKey.pubkey)).toBe(true);
    const mine = delivered.find((d) => d.vault === vaultId)!;
    expect(mine.fp).toBe(newFp);
    expect(await rootDeliveries(w.phone.store, w.laptop)).toEqual([]);
    // Before the tablet holds the config or record naming that root, the delivery is not installed (and is kept to try again).
    expect(await w.tab.f.acceptDeviceRootEnvelope(mine.wire)).toEqual({ ok: false, reason: 'not-current' });

    const fresh = await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(11) });
    expect(fresh.ok).toBe(true);
    const wires = await w.phoneEvents();
    const readable = (f: Fathom, n: number) => f.snapshot()!.model.items.get(itemKey(w.mum, ENTRY(n).item, 'entry'))?.result.state?.fields['text'];

    // The removed laptop gets the ciphertext (a public relay may hand it out) but holds only the old root: old entries yes, new no.
    await w.lap.f.receive(wires);
    expect(readable(w.lap.f, 1)).toBe('entry 1');
    expect(readable(w.lap.f, 11)).toBeUndefined();
    // A delivery to another device opens only with that device's key.
    expect(await w.lap.f.acceptDeviceRootEnvelope(mine.wire)).toEqual({ ok: false, reason: 'invalid-envelope' });

    // The tablet follows the successor note; until it holds the new root it reads old entries and writes nothing in that vault: an old root is never written
    // under once a successor is named (06 §6).
    await w.tab.f.receive(wires);
    expect(readable(w.tab.f, 1)).toBe('entry 1');
    expect(readable(w.tab.f, 11)).toBeUndefined();
    const meanwhile = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(12) });
    expect(meanwhile).toMatchObject({ ok: false, reason: 'no-key' });
    // Its own delivery now installs the new root (the accepted config names it), with no call to the signer (04 §5).
    const asked = w.tab.signer.requests.length;
    expect(await w.tab.f.acceptDeviceRootEnvelope(mine.wire)).toEqual({ ok: true, vaultId, rootFp: newFp });
    expect(w.tab.signer.requests.length).toBe(asked);
    expect(await readRootsIndex(w.tab.keyStore, vaultId)).toContain(newFp);
    expect(readable(w.tab.f, 1)).toBe('entry 1');
    expect(readable(w.tab.f, 11)).toBe('entry 11');
    // The same delivery offered again (the live lane re-reads its wraps) changes nothing: no key-access change, so the lane has no reason to restart and be offered it once more.
    const revision = w.tab.f.keyAccessRevision;
    expect(await w.tab.f.acceptDeviceRootEnvelope(mine.wire)).toEqual({ ok: true, vaultId, rootFp: newFp });
    expect(w.tab.f.keyAccessRevision).toBe(revision);
    // The laptop still cannot read what the phone or the tablet write now: no device delivery reaches it.
    const later = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(13) });
    expect(later.ok).toBe(true);
    if (later.ok) {
      expect(epochOf(later.event)).toBe(`e1-${newFp.slice(0, 8)}`);
      await w.lap.f.receive([JSON.parse(wireJson(later.event))]);
    }
    expect(readable(w.lap.f, 13)).toBeUndefined();
    // The signer caveat (02 §4 "End the signer connection too"): the identity root lock is the recovery fallback (04 §3, §8), so anything that can still use the
    // person's signer opens it. A stolen laptop whose My Signet connection was never ended can, which is why the removal ends with "Also disconnect … in My Signet"
    // and the screen says the removed device can use the Signet to open the new keys until then.
    expect(await identityLocks(w.phone.store, w.lap.signer, vaultId)).toContain(newFp);
  });

  it('routes a remaining device\'s real root delivery through the live lane\'s wrap router to the root receiver (05 §6 receive)', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const vaultId = w.s.fx.vaults.mum.vaultId;
    const newFp = w.phone.f.snapshot()!.records.at(-1)!.vaults.find((e) => e.vaultId === vaultId)!.rootFp;
    const mine = (await rootDeliveries(w.phone.store, w.tablet)).find((d) => d.vault === vaultId)!;
    // The record receiver says another inner kind, the epoch receiver another scope; the root receiver keeps it until the config naming its root arrives.
    expect(await routeDeviceWrap(w.tab.f, mine.wire, signal())).toEqual({ kind: 'retry', as: 'root' });
    await w.tab.f.receive(await w.phoneEvents());
    expect(await routeDeviceWrap(w.tab.f, mine.wire, signal())).toEqual({ kind: 'done', as: 'root' });
    expect(await readRootsIndex(w.tab.keyStore, vaultId)).toContain(newFp);
  });

  it('a remaining device refuses a root delivery from a removed device, one citing another binding, and a root nothing names', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    await w.tab.f.receive(await w.phoneEvents());
    const snap = w.tab.f.snapshot()!;
    const vaultId = w.s.fx.vaults.mum.vaultId;
    const binding = snap.ledger.devices.get(w.tablet.pubkey)!.bindingFactId;
    const newRootHex = (await (async () => {
      // the phone's new root, read back from its KeyStore
      const fp = w.phone.f.snapshot()!.records.at(-1)!.vaults.find((e) => e.vaultId === vaultId)!.rootFp;
      return toHex((await w.phone.keyStore.get(rootKeyName(vaultId, fp)))!);
    })());
    const send = (device: DeviceKey, root: string, recipientBinding: string) => {
      const scope = new OpeningScope();
      try {
        return buildDeviceSetupRoot({ device, recipient: w.tablet.pubkey, rng: insecureSeededRng('forged'), clock: w.ports.clock, scope, check: () => {}, vault: vaultId, root: fromHex(root, 32), recipientBinding }).wire;
      } finally {
        scope.cancel();
      }
    };
    // The removed laptop pushing even the right root is refused: the sender must be bound, and not removed, to a root holder (04 §4, 06 §6).
    expect(await w.tab.f.acceptDeviceRootEnvelope(send(w.laptop, newRootHex, binding))).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
    // Dad's phone is bound, but to someone who holds no root of Mum's vault.
    expect(await w.tab.f.acceptDeviceRootEnvelope(send(w.s.fx.devices.dadPhone, newRootHex, binding))).toEqual({ ok: false, reason: 'sender-not-a-root-holder' });
    // From the phone, but citing a binding that is not the tablet's.
    expect(await w.tab.f.acceptDeviceRootEnvelope(send(w.phoneKey, newRootHex, w.laptopOld.id))).toEqual({ ok: false, reason: 'not-for-this-device' });
    // From the phone, a root neither the record nor the config names.
    expect(await w.tab.f.acceptDeviceRootEnvelope(send(w.phoneKey, 'cd'.repeat(32), binding))).toEqual({ ok: false, reason: 'not-current' });
    // A tampered wrap does not open.
    const good = send(w.phoneKey, newRootHex, binding);
    const tampered = JSON.parse(good) as { content: string };
    tampered.content = (tampered.content[0] === 'A' ? 'B' : 'A') + tampered.content.slice(1);
    expect(await w.tab.f.acceptDeviceRootEnvelope(JSON.stringify(tampered))).toEqual({ ok: false, reason: 'invalid-envelope' });
    expect(await readRootsIndex(w.tab.keyStore, vaultId)).toEqual([rootFingerprint(w.s.fx.vaults.mum.root)]);
    // The genuine one is installed.
    expect(await w.tab.f.acceptDeviceRootEnvelope(good)).toMatchObject({ ok: true, vaultId });
  });

  it('a signer-only device refuses even the genuine root delivery and keeps no root (02 §3, M4 task 10)', async () => {
    const w = await world();
    // The tablet is marked before the re-root (it could not write the family tier's new epoch without the new root).
    const marked = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.tablet.pubkey), op: 'edit', set: { signer_only: true } } });
    expect(marked.ok).toBe(true);
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    await w.tab.f.receive(await w.phoneEvents());
    const vaultId = w.s.fx.vaults.mum.vaultId, binding = w.tab.f.snapshot()!.ledger.devices.get(w.tablet.pubkey)!.bindingFactId;
    const fp = w.phone.f.snapshot()!.records.at(-1)!.vaults.find((e) => e.vaultId === vaultId)!.rootFp;
    const root = (await w.phone.keyStore.get(rootKeyName(vaultId, fp)))!;
    const scope = new OpeningScope();
    const good = buildDeviceSetupRoot({ device: w.phoneKey, recipient: w.tablet.pubkey, rng: insecureSeededRng('signer-only-root'), clock: w.ports.clock, scope, check: () => {}, vault: vaultId, root, recipientBinding: binding }).wire;
    scope.cancel();
    const put = vi.spyOn(w.tab.keyStore, 'put');
    expect(await w.tab.f.acceptDeviceRootEnvelope(good)).toEqual({ ok: false, reason: 'signer-only' });
    expect(put).not.toHaveBeenCalled();
    expect(await w.tab.keyStore.get(rootKeyName(vaultId, fp))).toBeNull();
    // Through the live lane's router: dropped for good, never kept for a retry.
    expect(await routeDeviceWrap(w.tab.f, good, signal())).toEqual({ kind: 'done', as: 'none' });
  });

  it('applies removal precedence after the rotation: the laptop\'s later facts and its counter-removal are void', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    // The stolen laptop, still holding Mum's signer connection, writes, removes the phone and gets Mum's batch over both (02 §4 "End the signer connection too").
    const late = await w.lap.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(20) });
    const counter = await w.lap.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.s.fx.devices.mumPhone.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } });
    expect(late.ok && counter.ok).toBe(true);
    const batch = await w.lap.f.requestBatch();
    expect(batch?.state).toBe('signed');
    await w.phone.f.receive((await w.lap.store.events()).map((r) => JSON.parse(r.wire) as unknown));
    const snap = w.phone.f.snapshot()!;
    if (late.ok) expect(snap.ledger.status.get(late.event.id)).toEqual({ kind: 'beyond-cut' });
    expect(snap.model.items.get(itemKey(w.mum, ENTRY(20).item, 'entry'))).toBeUndefined();
    expect(snap.ledger.devices.get(w.s.fx.devices.mumPhone.pubkey)?.cut).toBeNull();
    expect(snap.ledger.devices.get(w.laptop.pubkey)?.cut).not.toBeNull();
    // The laptop's old entry, within its cut, stays.
    expect(snap.model.items.get(itemKey(w.mum, ENTRY(1).item, 'entry'))?.result.state?.fields['text']).toBe('entry 1');
  });

  it('refuses a remover that may not remove the device, before anything is saved', async () => {
    const w = await world();
    const h = w.phone.host;
    expect(await beginRemoveDevice(h, w.s.fx.devices.mumPhone.pubkey)).toEqual({ ok: false, reason: 'this-device' });
    expect(await beginRemoveDevice(h, w.s.fx.devices.dadPhone.pubkey)).toEqual({ ok: false, reason: 'not-own-device' });
    expect(await beginRemoveDevice(h, w.s.fx.devices.samPhone.pubkey)).toEqual({ ok: false, reason: 'not-own-device' });
    expect(await readDeviceRemoval(h.keyStore)).toBeNull();
    // Progress naming another person's device (a tampered or stale value) is refused by the run too, with nothing written.
    const before = (await w.phone.store.events()).length;
    await writeSealedJson(h.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: w.s.fx.devices.dadPhone.pubkey, confirmed: true, vaults: [], record: null });
    expect(await runRemoveDevice(h, w.ports, signal())).toEqual({ status: 'refused', detail: 'not-own-device' });
    expect((await w.phone.store.events()).length).toBe(before);
    expect(await readDeviceRemoval(h.keyStore)).toBeNull();
    // Core stores a root hello only for a vault this person holds and has re-rooted (06 §5 (c)).
    expect(await w.phone.f.storeRootHello({ vaultId: w.s.fx.vaults.mum.vaultId })).toEqual({ ok: false, reason: 'no-successor' });
    expect(await w.phone.f.storeRootHello({ vaultId: w.s.fx.vaults.dad.vaultId })).toEqual({ ok: false, reason: 'not-a-root-holder' });
    expect(await w.phone.f.storeRerootLocks({ vaultId: w.s.fx.vaults.sam.vaultId, rootFp: 'ab'.repeat(32), exclude: [] })).toEqual({ ok: false, reason: 'no-root' });
    // A decline saves nothing and clears the progress.
    w.control.confirm = false;
    expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'declined' });
    expect((await w.phone.store.events()).length).toBe(before);
    expect(await readDeviceRemoval(h.keyStore)).toBeNull();
  });

  it.each(['remove-device:confirmed', 'remove-device:removal-saved', 'remove-device:root-stored', 'remove-device:configured', 'remove-device:locked', 'remove-device:record'])(
    'resumes after a crash at %s with one new root per vault and one record version',
    async (point) => {
      const w = await world();
      const was = w.phone.f.snapshot()!.records.at(-1)!.version;
      w.control.crashAt = point;
      expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'setup-problem' });
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
      // Running again after it finished does nothing.
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
      const snap = w.phone.f.snapshot()!;
      const rec = snap.records.at(-1)!;
      expect(rec.version).toBe(was + 1);
      expect(w.confirms).toHaveLength(1);
      expect(w.phone.signer.requests.filter((r) => r.method === 'sign_event' && r.kind === 4464)).toHaveLength(1);
      for (const v of [w.s.fx.vaults.mum, w.s.fx.vaults.sam, w.s.fx.vaults.ada]) {
        const entry = rec.vaults.find((e) => e.vaultId === v.vaultId)!;
        expect(entry.rootN).toBe(2);
        const configs = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'vault.config' && f.content.item === v.vaultId);
        expect(configs).toHaveLength(1);
        const cfg = snap.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean }> };
        expect(Object.entries(cfg.roots).filter(([, r]) => r.current).map(([k]) => k)).toEqual([entry.rootFp]);
      }
      expect(snap.ledger.devices.get(w.laptop.pubkey)?.cut).not.toBeNull();
      // One set of identity locks and device deliveries per vault, however the crash fell (04 §3, §4): never a second one, never a missing one.
      const vaults = [w.s.fx.vaults.mum, w.s.fx.vaults.sam, w.s.fx.vaults.ada];
      const fpOf = (vaultId: string) => rec.vaults.find((e) => e.vaultId === vaultId)!.rootFp;
      expect((await rootDeliveries(w.phone.store, w.tablet)).map((d) => `${d.vault}:${d.fp}`).sort()).toEqual(vaults.map((v) => `${v.vaultId}:${fpOf(v.vaultId)}`).sort());
      expect(await rootDeliveries(w.phone.store, w.laptop)).toEqual([]);
      for (const v of vaults) expect(await identityLocks(w.phone.store, w.phone.signer, v.vaultId)).toEqual([fpOf(v.vaultId)]);
      const dad = fakeSigner({ key: w.s.fx.people.dad.key, clock: fakeClock(1_800_000_000_000) });
      const sam = fakeSigner({ key: w.s.fx.people.sam.key, clock: fakeClock(1_800_000_000_000) });
      expect(await identityLocks(w.phone.store, dad, w.s.fx.vaults.sam.vaultId)).toEqual([fpOf(w.s.fx.vaults.sam.vaultId)]);
      expect(await identityLocks(w.phone.store, dad, w.s.fx.vaults.mum.vaultId)).toEqual([]);
      expect(await identityLocks(w.phone.store, sam, w.s.fx.vaults.sam.vaultId)).toEqual([fpOf(w.s.fx.vaults.sam.vaultId)]);
    },
  );

  it('removes a device that removed itself with a cut past its own chain: the owner writes the real cut and re-roots (02 §4 rule 4)', async () => {
    const w = await world();
    // The stolen laptop, still holding Mum's signer connection, batches a removal of itself at a cut far past its chain, which would keep everything it writes.
    const fake = `9999:${'ef'.repeat(32)}`;
    const self = await w.lap.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.laptop.pubkey), op: 'edit', set: { removal: { cut: fake, by: 'device' } } } });
    expect(self.ok).toBe(true);
    expect((await w.lap.f.requestBatch())?.state).toBe('signed');
    await w.phone.f.receive((await w.lap.store.events()).map((r) => JSON.parse(r.wire) as unknown));
    let snap = w.phone.f.snapshot()!;
    expect(snap.ledger.devices.get(w.laptop.pubkey)?.cut).toBe(fake);
    // Still offered, and still removable: no re-root has left it out yet.
    expect(removableDevices(snap, w.mum, w.phoneKey.pubkey)).toContain(w.laptop.pubkey);
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    snap = w.phone.f.snapshot()!;
    const chain = snap.ledger.chainFor(w.laptop.pubkey, w.mum);
    // The real cut, at the laptop's last batch, is the earliest and the one that applies.
    expect(snap.ledger.devices.get(w.laptop.pubkey)?.cut).toBe(`${chain.length}:${chain.at(-1)!.eventId}`);
    expect(snap.records.at(-1)!.vaults.find((e) => e.pubkey === w.mum)!.rootN).toBe(2);
    expect(await rootDeliveries(w.phone.store, w.laptop)).toEqual([]);
    // Once removed by another device and re-rooted, it is removed for good.
    expect(removableDevices(snap, w.mum, w.phoneKey.pubkey)).not.toContain(w.laptop.pubkey);
    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: false, reason: 'already-removed' });
  });

  it('stops when the remover itself is removed partway through', async () => {
    const w = await world();
    w.control.crashAt = 'remove-device:locked';
    expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'setup-problem' });
    // Meanwhile the tablet removes the phone (a thief with the tablet and the signer, say), and the phone hears of it.
    const cut = currentCut(w.tab.f.snapshot()!, w.phoneKey.pubkey, w.mum);
    const r = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.phoneKey.pubkey), op: 'edit', set: { removal: { cut, by: 'device' } } } });
    expect(r.ok).toBe(true);
    expect((await w.tab.f.requestBatch())?.state).toBe('signed');
    await w.phone.f.receive((await w.tab.store.events()).map((x) => JSON.parse(x.wire) as unknown));
    expect(w.phone.f.snapshot()!.ledger.devices.get(w.phoneKey.pubkey)?.cut).not.toBeNull();
    const before = (await w.phone.store.events()).length;
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'refused', detail: 'remover-removed' });
    expect((await w.phone.store.events()).length).toBe(before);
    expect(await readDeviceRemoval(w.phone.keyStore)).toBeNull();
  });

  it('does not start when this device does not hold a child\'s root, and names the child', async () => {
    const w = await world();
    await w.phone.keyStore.delete(rootsIndexName(w.s.fx.vaults.ada.vaultId));
    const ada = w.phone.f.snapshot()!.records.at(-1)!.children.find((c) => c.pubkey === w.s.fx.people.ada.pubkey)!.name;
    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: false, reason: 'missing-keys', names: [ada] });
    expect(await readDeviceRemoval(w.phone.keyStore)).toBeNull();
    expect(w.confirms).toEqual([]);
  });

  it('sends a root hello to the managing guardian instead of signing the record when this person is not the managing guardian', async () => {
    const w = await world({ who: 'dad' });
    const was = w.phone.f.snapshot()!.records.at(-1)!;
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const snap = w.phone.f.snapshot()!;
    // The record is the managing guardian's to sign (06 §5 (c)); Dad's devices already follow the successor notes.
    expect(snap.records.at(-1)!.eventId).toBe(was.eventId);
    expect(w.phone.signer.requests.filter((r) => r.method === 'sign_event' && r.kind === 4464)).toHaveLength(0);
    expect(snap.ledger.devices.get(w.laptop.pubkey)?.cut).not.toBeNull();
    const mum = w.s.fx.people.mum;
    const mumSigner = fakeSigner({ key: mum.key, clock: fakeClock(1_800_000_000_000) });
    const hellos = [];
    for (const r of await w.phone.store.events()) {
      const wrap = verifySignedEvent(parseWire(r.wire));
      if (wrap?.kind !== 1059 || !wrap.tags.some((t) => t[1] === mum.pubkey)) continue;
      const o = await openRootHello({ wrap, signer: mumSigner });
      if (o.ok) hellos.push(o);
    }
    const byVault = new Map(hellos.map((o) => [o.vaultId, o]));
    expect(byVault.size).toBe(3);
    for (const v of [w.s.fx.vaults.dad, w.s.fx.vaults.sam, w.s.fx.vaults.ada]) {
      const cfg = snap.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean; n: number }> };
      const [fp] = Object.entries(cfg.roots).find(([, r]) => r.current)!;
      expect(byVault.get(v.vaultId)).toEqual({ ok: true, vaultId: v.vaultId, rootFp: fp, n: 2, from: w.s.fx.devices.dadPhone.pubkey });
    }
    // Dad's own new facts already use his new root (the successor note), before Mum lists it.
    const saved = await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(30) });
    expect(saved.ok).toBe(true);
    const [fp] = Object.entries((snap.model.items.get(itemKey(w.mum, w.s.fx.vaults.dad.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean }> }).roots).find(([, r]) => r.current)!;
    if (saved.ok) expect(epochOf(saved.event)).toBe(`e1-${fp.slice(0, 8)}`);
  });
});

describe('the managing guardian receives a re-root through identity-addressed wraps (spec 05 §6, 06 §5 (c))', () => {
  /** Dad's phone removes Dad's laptop and re-roots; Mum's phone (the managing guardian) receives what Dad's phone holds, as the relays would carry it. */
  async function rerootByDad() {
    const w = await world({ who: 'dad' });
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum');
    await mum.f.receive(await w.phoneEvents());
    const addressed = (await w.phone.store.events()).filter((r) => r.kind === 1059 && verifySignedEvent(parseWire(r.wire))!.tags[0]![1] === w.s.fx.people.mum.pubkey).map((r) => r.wire);
    return { w, mum, addressed };
  }
  /** Opens each wrap through Mum's signer and routes it, as the identity inbox does; the root hello hook lists the root as the runtime's does. */
  async function inbox(mum: Awaited<ReturnType<typeof rerootByDad>>['mum'], wires: readonly string[], ports: World['ports']) {
    const routes: string[] = [];
    for (const wire of wires) {
      const opened = await mum.f.openIdentityWrap(wire);
      if (opened.kind !== 'opened') { routes.push(opened.kind); continue; }
      const route = await routeIdentityWrap(mum.f, opened.token, signal(), {
        rootHello: async (hello, s) => { const outcome = await listHelloRoot(mum.host, ports, s, hello); return outcome.status === 'done' ? 'done' : outcome.signer ? 'signer' : 'retry'; },
      });
      routes.push(`${opened.what}:${route.kind}${'as' in route ? `:${route.as}` : ''}`);
    }
    return routes;
  }

  it('the managing guardian accepts each root hello and signs one record version per re-rooted vault, listing its new root; a repeat does nothing', async () => {
    const { w, mum, addressed } = await rerootByDad();
    const before = mum.f.snapshot()!.records.at(-1)!;
    // A hello for a child's vault (which Mum guards, so holds roots of) waits until Mum holds the root its successor note names: its identity root lock may come
    // later in the same pass (06 §5 (c); wraps are back-dated at random), so it may be retried; the next pass lists it. Dad's own vault is judged by the sender
    // rule alone.
    const first = await inbox(mum, addressed, w.ports);
    expect(first.filter((r) => r.startsWith('root-hello')).every((r) => r === 'root-hello:done:root-hello' || r === 'root-hello:retry:root-hello')).toBe(true);
    const routes = await inbox(mum, addressed, w.ports);
    expect(routes.filter((r) => r.startsWith('root-hello'))).toEqual(Array(3).fill('root-hello:done:root-hello'));
    const after = mum.f.snapshot()!;
    expect(after.records.at(-1)!.version).toBe(before.version + 3);
    // Each vault Dad re-rooted (his own and, as a guardian, each child's) now lists the root his successor note names, with n = 2.
    const dads = w.phone.f.snapshot()!;
    for (const v of [w.s.fx.vaults.dad, w.s.fx.vaults.sam, w.s.fx.vaults.ada]) {
      const cfg = dads.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean }> };
      const [fp] = Object.entries(cfg.roots).find(([, r]) => r.current)!;
      expect(after.ledger.record.vaults.find((e) => e.vaultId === v.vaultId)).toMatchObject({ rootFp: fp, rootN: 2 });
    }
    expect(after.ledger.record.vaults.find((e) => e.vaultId === w.s.fx.vaults.mum.vaultId)!.rootN).toBe(1);
    // The record version is a `family` fact the publish lane fans out like any record change; the slot it was kept in is gone.
    for (const v of [w.s.fx.vaults.dad, w.s.fx.vaults.sam, w.s.fx.vaults.ada]) expect(await mum.keyStore.get(`roothello:${v.vaultId}`)).toBeNull();
    const signs = mum.signer.requests.filter((r) => r.method === 'sign_event' && r.kind === 4464).length;
    expect(signs).toBe(3);
    // The same hellos again (a refetch inside the overlap window, or another of Mum's devices): nothing more is signed.
    const again = await inbox(mum, addressed, w.ports);
    expect(again.filter((r) => r.startsWith('root-hello'))).toEqual(Array(3).fill('root-hello:done:root-hello'));
    expect(mum.f.snapshot()!.records.at(-1)!.version).toBe(before.version + 3);
    expect(mum.signer.requests.filter((r) => r.method === 'sign_event' && r.kind === 4464)).toHaveLength(signs);
  });

  it('a guardian follows a record version from the identity-addressed envelope alone, opened through the signer (06 §5 4464)', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const dad = await w.device(w.s.fx.devices.dadPhone, 'dad-phone', 'dad');
    const toDad = (await w.phone.store.events()).filter((r) => r.kind === 1059 && verifySignedEvent(parseWire(r.wire))!.tags[0]![1] === w.s.fx.people.dad.pubkey).map((r) => r.wire);
    const routes = await inbox(dad, toDad, w.ports);
    expect(routes).toContain('record:done:record');
    expect(dad.f.snapshot()!.ledger.record.eventId).toBe(w.phone.f.snapshot()!.ledger.record.eventId);
    // Again: unchanged, settled.
    expect((await inbox(dad, toDad, w.ports)).filter((r) => r.startsWith('record'))).toEqual(routes.filter((r) => r.startsWith('record')));
  });

  it('a signer-only device of Mum\'s discards the identity root locks (never parks them) and keeps no root (02 §3, M4 task 10)', async () => {
    const { w, mum, addressed } = await rerootByDad();
    const marked = await mum.f.save({ vaultOwner: w.s.fx.people.mum.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(w.s.fx.devices.mumPhone.pubkey), op: 'edit', set: { signer_only: true } } });
    expect(marked.ok).toBe(true);
    const routes = await inbox(mum, addressed, w.ports);
    expect(routes.filter((r) => r.startsWith('root-lock'))).toEqual(Array(2).fill('root-lock:done:none'));
    for (const v of [w.s.fx.vaults.sam, w.s.fx.vaults.ada]) {
      const cfg = mum.f.snapshot()!.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean }> };
      const [fp] = Object.entries(cfg.roots).find(([, r]) => r.current)!;
      expect(await mum.keyStore.get(rootKeyName(v.vaultId, fp))).toBeNull();
    }
  });

  it('installs the identity root locks addressed to Mum (the children\'s vaults she guards) through her signer; another identity cannot open them', async () => {
    const { w, mum, addressed } = await rerootByDad();
    const routes = await inbox(mum, addressed, w.ports);
    expect(routes.filter((r) => r.startsWith('root-lock'))).toEqual(Array(2).fill('root-lock:done:root'));
    for (const v of [w.s.fx.vaults.sam, w.s.fx.vaults.ada]) {
      const cfg = mum.f.snapshot()!.model.items.get(itemKey(v.owner, v.vaultId, 'vault.config'))!.result.state!.fields as { roots: Record<string, { current: boolean }> };
      const [fp] = Object.entries(cfg.roots).find(([, r]) => r.current)!;
      expect(await mum.keyStore.get(rootKeyName(v.vaultId, fp))).not.toBeNull();
    }
    // A wrap addressed to Mum is not Dad's to open: settled on his device without a decrypt.
    const before = w.phone.signer.requests.length;
    for (const wire of addressed) expect((await w.phone.f.openIdentityWrap(wire)).kind).toBe('invalid');
    expect(w.phone.signer.requests).toHaveLength(before);
  });
});

describe('publishing a re-root\'s wraps (spec 04 §6, 05 §5–6, M4 task 5)', () => {
  /** Every queued wrap the re-root proof accepts, dispatched through a fake relay port that records which channel it used. */
  async function publishReroot(f: Fathom, store: Store, skip: ReadonlySet<string> = new Set()) {
    const endpoint = (await f.outbox().read()).configuration.relays[0]!.id, record = f.snapshot()!.ledger.record.eventId;
    const sent: { wrapId: string; channel: 'device' | 'identity'; recipient: string }[] = [];
    const recipientOf = (wire: string) => verifySignedEvent(parseWire(wire))!.tags[0]![1]!;
    const relay = {
      send: (input: { eventId: string; eventWire: string }) => { sent.push({ wrapId: input.eventId, channel: 'device', recipient: recipientOf(input.eventWire) }); return { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }; },
      publishIdentity: (input: { eventId: string; eventWire: string }) => { sent.push({ wrapId: input.eventId, channel: 'identity', recipient: recipientOf(input.eventWire) }); return { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() }; },
    };
    const port = f.wrapPublication();
    for (const row of await store.outbox()) {
      if (skip.has(row.ref)) continue;
      const prepared = await port.prepareRerootPublication({ expectedRecord: record, wrapId: row.ref, endpoint });
      if (prepared.kind !== 'ready') continue;
      const result = await port.beginRerootPublication(prepared.token, relay).result;
      expect(result).toMatchObject({ kind: 'completed', outcome: { kind: 'accepted' }, receipt: 'applied' });
    }
    return { sent, endpoint };
  }

  it('queues the identity root locks and device deliveries, never the lock to a child\'s identity, and sends each on its own channel', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const queued = new Set((await w.phone.store.outbox()).map((row) => row.ref));
    const wraps = (await w.phone.store.events()).filter((r) => r.kind === 1059).map((r) => verifySignedEvent(parseWire(r.wire))!);
    const children = [w.s.fx.people.sam.pubkey, w.s.fx.people.ada.pubkey];
    // The child-identity root locks exist locally (and in the export) but have no queue row: never published (05 §5).
    const childLocks = wraps.filter((x) => children.includes(x.tags[0]![1]!));
    expect(childLocks.length).toBeGreaterThan(0);
    expect(childLocks.some((x) => queued.has(x.id))).toBe(false);
    const { sent, endpoint } = await publishReroot(w.phone.f, w.phone.store);
    // Device root deliveries go on the device connection, to the remaining tablet only; identity root locks on the identity connection, to Mum and Dad (guardians of the children's vaults).
    const deliveries = (await rootDeliveries(w.phone.store, w.tablet)).length;
    expect(sent.filter((x) => x.channel === 'device').map((x) => x.recipient)).toEqual(Array(deliveries).fill(w.tablet.pubkey));
    expect(new Set(sent.filter((x) => x.channel === 'identity').map((x) => x.recipient))).toEqual(new Set([w.mum, w.s.fx.people.dad.pubkey]));
    expect(sent.some((x) => children.includes(x.recipient) || x.recipient === w.laptop.pubkey)).toBe(false);
    // Each receipt merged back; a second pass finds nothing due.
    const rows = new Map((await w.phone.store.outbox()).map((row) => [row.ref, row]));
    for (const x of sent) expect(rows.get(x.wrapId)!.relays[endpoint]?.state).toBe('ok');
    expect((await publishReroot(w.phone.f, w.phone.store)).sent).toEqual([]);
  });

  it('sends a root hello to the managing guardian\'s identity on the identity connection', async () => {
    const w = await world({ who: 'dad' });
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const { sent } = await publishReroot(w.phone.f, w.phone.store);
    const mum = w.s.fx.people.mum.pubkey;
    const mumSigner = fakeSigner({ key: w.s.fx.people.mum.key, clock: fakeClock(1_800_000_000_000) });
    const events = new Map((await w.phone.store.events()).map((r) => [r.id, verifySignedEvent(parseWire(r.wire))!]));
    const hellos = [];
    for (const x of sent.filter((value) => value.recipient === mum)) {
      const opened = await openRootHello({ wrap: events.get(x.wrapId)!, signer: mumSigner });
      if (opened.ok) { hellos.push(opened); expect(x.channel).toBe('identity'); }
    }
    expect(hellos).toHaveLength(3);
  });

  /** Every lane's proof of one queued wrap, as the gift-wrap publisher tries them. */
  async function proofs(f: Fathom, wrapId: string) {
    const endpoint = (await f.outbox().read()).configuration.relays[0]!.id, expectedRecord = f.snapshot()!.ledger.record.eventId, port = f.wrapPublication();
    const out: Record<string, string> = {};
    for (const [lane, prepare] of [['record', port.prepareRecordPublication], ['epoch', port.prepareEpochPublication], ['reroot', port.prepareRerootPublication]] as const) {
      const prepared = await prepare({ expectedRecord, wrapId, endpoint });
      if (prepared.kind === 'ready') port.releaseRecordPublication(prepared.token);
      out[lane] = prepared.kind === 'ready' ? 'ready' : prepared.reason;
    }
    return out;
  }
  const queuedWraps = async (store: Store) => {
    const events = new Map((await store.events()).map((r) => [r.id, r]));
    return (await store.outbox()).filter((row) => row.type === 'event' && events.get(row.ref)?.kind === 1059).map((row) => row.ref);
  };
  const rerootOrigin = (store: Store, key: DeviceKey, wrapId: string) => {
    const naming = rerootNamingKey(key.secretKey);
    try { return store.meta(rerootProofName(naming, wrapId)); } finally { naming.fill(0); }
  };

  it('retires a replaced re-root\'s wraps and an older record\'s envelopes after a second re-root; the panel stops counting them (05 §5)', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const first = await queuedWraps(w.phone.store);
    const firstNamed = (await rootNamingFacts(w.phone.f)).map((x) => x.id);
    const firstReroot: string[] = [];
    for (const id of first) if ((await rerootOrigin(w.phone.store, w.phoneKey, id)) !== null) firstReroot.push(id);
    expect(firstReroot.length).toBeGreaterThan(0);
    // The tablet is removed in turn: a second re-root replaces every root the first one made, and a newer record version replaces the first one's.
    expect(await beginRemoveDevice(w.phone.host, w.tablet.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    const second = (await queuedWraps(w.phone.store)).filter((id) => !first.includes(id));
    const verdicts = new Map<string, Record<string, string>>();
    for (const id of first) verdicts.set(id, await proofs(w.phone.f, id));
    // Each first re-root wrap (identity locks to Mum and Dad, the delivery to the now removed tablet) is superseded by its root; each record envelope by its record.
    for (const id of firstReroot) expect(verdicts.get(id)!.reroot).toBe('superseded');
    const firstRecord = first.filter((id) => verdicts.get(id)!.record === 'superseded');
    expect(firstRecord.length).toBeGreaterThan(0);
    const before = localQueueView(await w.phone.f.outbox().read(), 1_800_000_000);

    const expectedRecord = w.phone.f.snapshot()!.ledger.record.eventId;
    expect(await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord })).toEqual({ kind: 'retired', count: firstReroot.length + firstRecord.length });
    const left = await queuedWraps(w.phone.store);
    for (const id of [...firstReroot, ...firstRecord]) {
      expect(left).not.toContain(id);
      expect(await rerootOrigin(w.phone.store, w.phoneKey, id)).toBeNull();
      // The wrap itself stays (local, and in the export).
      expect((await w.phone.store.events()).some((r) => r.id === id)).toBe(true);
    }
    // Nothing else goes: the second re-root's wraps and the first one's epoch deliveries stay queued, and the second re-root's still prove.
    for (const id of [...second, ...first.filter((id) => !firstReroot.includes(id) && !firstRecord.includes(id))]) expect(left).toContain(id);
    const secondReroot: string[] = [];
    for (const id of second) if ((await rerootOrigin(w.phone.store, w.phoneKey, id)) !== null) secondReroot.push(id);
    expect(secondReroot.length).toBeGreaterThan(0);
    for (const id of secondReroot) expect((await proofs(w.phone.f, id)).reroot).toBe('ready');
    const after = localQueueView(await w.phone.f.outbox().read(), 1_800_000_000);
    expect(after.events.total).toBe(before.events.total - firstReroot.length - firstRecord.length);
    // A repeat finds nothing more.
    expect(await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord })).toEqual({ kind: 'retired', count: 0 });
    // The first re-root's successor notes and record version no longer wait for its retired wraps (they can never reach quorum); the second's wait for its own.
    const named = await rootNamingFacts(w.phone.f);
    expect(named.filter((x) => firstNamed.includes(x.id)).map((x) => x.held)).toEqual(firstNamed.map(() => false));
    expect(named.filter((x) => !firstNamed.includes(x.id)).length).toBeGreaterThan(0);
    expect(named.filter((x) => !firstNamed.includes(x.id)).every((x) => x.held)).toBe(true);
  });

  it('retires a root hello whose root a later re-root replaced', async () => {
    const w = await world({ who: 'dad' });
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const first = await queuedWraps(w.phone.store);
    expect(await beginRemoveDevice(w.phone.host, w.tablet.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    const mum = w.s.fx.people.mum.pubkey, events = new Map((await w.phone.store.events()).map((r) => [r.id, verifySignedEvent(parseWire(r.wire))!]));
    const mumSigner = fakeSigner({ key: w.s.fx.people.mum.key, clock: fakeClock(1_800_000_000_000) });
    const hellos: string[] = [];
    for (const id of first) {
      const wrap = events.get(id)!;
      if (wrap.tags[0]![1] === mum && (await openRootHello({ wrap, signer: mumSigner })).ok) hellos.push(id);
    }
    expect(hellos).toHaveLength(3);
    for (const id of hellos) expect((await proofs(w.phone.f, id)).reroot).toBe('superseded');
    const retired = await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord: w.phone.f.snapshot()!.ledger.record.eventId });
    expect(retired.kind === 'retired' && retired.count >= hellos.length).toBe(true);
    const left = await queuedWraps(w.phone.store);
    for (const id of hellos) expect(left).not.toContain(id);
  });

  it('retires an imported wrap\'s queue row, which no local origin can prove', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const vaultId = w.s.fx.vaults.mum.vaultId, binding = w.phone.f.snapshot()!.ledger.devices.get(w.tablet.pubkey)!.bindingFactId;
    const scope = new OpeningScope();
    let built;
    try {
      built = buildDeviceSetupRoot({ device: w.phoneKey, recipient: w.tablet.pubkey, rng: insecureSeededRng('imported'), clock: w.ports.clock, scope, check: () => {}, vault: vaultId, root: fromHex('ab'.repeat(32), 32), recipientBinding: binding });
    } finally { scope.cancel(); }
    const wrap = verifySignedEvent(parseWire(built.wire))!;
    await w.phone.store.commit({
      events: { put: [{ id: wrap.id, wire: built.wire, kind: 1059, author: wrap.pubkey, v: null, c: null, authored: false, storedAt: 1_800_000_000, imported: true }] },
      outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: wrap.id }), type: 'event', ref: wrap.id, relays: {}, createdAt: 1_800_000_000 }] },
    });
    const queued = await queuedWraps(w.phone.store);
    expect(queued).toContain(wrap.id);
    expect(await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord: w.phone.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'retired', count: 1 });
    expect(await queuedWraps(w.phone.store)).toEqual(queued.filter((id) => id !== wrap.id));
    expect((await w.phone.store.events()).some((r) => r.id === wrap.id)).toBe(true);
  });

  it('proves a re-root\'s wraps as soon as they are stored, before anything names the root (04 §6 step 4), and only for a root this device re-rooted to and holds', async () => {
    const w = await world();
    w.control.crashAt = 'remove-device:locked';
    expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'setup-problem' });
    const step = (await readDeviceRemoval(w.phone.keyStore))!.vaults.find((v) => v.fp !== null)!;
    expect(step.configured).toBe(false);
    const queued = await queuedWraps(w.phone.store);
    const reroot: string[] = [];
    for (const id of queued) if ((await rerootOrigin(w.phone.store, w.phoneKey, id)) !== null) reroot.push(id);
    expect(reroot.length).toBeGreaterThan(0);
    // The marker committed with the wraps lists exactly the queued ones (the identity locks and the tablet's delivery).
    const marker = rerootLocksMarkerName(step.vaultId, step.fp!);
    expect(new Set(decodeRerootLocksMarker((await w.phone.store.meta(marker))!))).toEqual(new Set(reroot));
    for (const id of reroot) expect((await proofs(w.phone.f, id)).reroot).toBe('ready');
    expect(await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord: w.phone.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'retired', count: 0 });
    // A reload keeps it (the marker is durable).
    const again = await w.phone.reopen();
    for (const id of reroot) expect((await proofs(again, id)).reroot).toBe('ready');
    // Without the root in KeyStore, or without this device's marker, a root nothing names proves nothing.
    const root = (await w.phone.keyStore.get(rootKeyName(step.vaultId, step.fp!)))!;
    await w.phone.keyStore.delete(rootKeyName(step.vaultId, step.fp!));
    expect((await proofs(again, reroot[0]!)).reroot).toBe('recipient-not-ready');
    await w.phone.keyStore.put(rootKeyName(step.vaultId, step.fp!), root);
    const value = (await w.phone.store.meta(marker))!;
    await w.phone.store.commit({ meta: { [marker]: null } });
    expect((await proofs(again, reroot[0]!)).reroot).toBe('recipient-not-ready');
    await w.phone.store.commit({ meta: { [marker]: value } });
    expect((await proofs(again, reroot[0]!)).reroot).toBe('ready');
  });

  /** The phone's queued facts that name a root (the successor notes and the record version), and whether the outbox holds each back for its root's wraps. */
  async function rootNamingFacts(f: Fathom) {
    const read = await f.outbox().read(), facts = f.snapshot()!.ledger.facts;
    return read.rows.flatMap((r) => {
      const type = facts.get(r.row.ref)?.content.type;
      return r.row.type === 'event' && (type === 'vault.config' || type === 'family')
        ? [{ id: r.row.ref, type, vault: facts.get(r.row.ref)!.content.item, held: r.source.kind === 'blocked' && r.source.reason === 'awaiting-root-delivery' }] : [];
    });
  }

  /** The phone's staged wraps the outbox holds back for a root's wraps (spec 05 §5): the record version's envelopes and root hellos naming a waiting root. */
  async function heldEnvelopes(f: Fathom, store: Store) {
    const wraps = new Set(await queuedWraps(store));
    return (await f.outbox().read()).rows.filter((r) => wraps.has(r.row.ref) && r.source.kind === 'blocked' && r.source.reason === 'awaiting-root-delivery').map((r) => r.row.ref).sort();
  }

  it('retires a device delivery whose device was removed without a re-root replacing the root, so the facts naming that root no longer wait for it', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const deliveries = (await rootDeliveries(w.phone.store, w.tablet)).map((d) => verifySignedEvent(parseWire(d.wire))!.id);
    expect(deliveries.length).toBeGreaterThan(0);
    // Everything else reaches quorum; the deliveries to the tablet do not, so every root still waits.
    await publishReroot(w.phone.f, w.phone.store, new Set([...deliveries, ...await heldEnvelopes(w.phone.f, w.phone.store)]));
    expect((await rootNamingFacts(w.phone.f)).every((x) => x.held)).toBe(true);
    for (const id of deliveries) expect((await proofs(w.phone.f, id)).reroot).toBe('ready');
    // The tablet removes itself (02 §4: a device may remove itself), and the phone hears of it: no re-root replaces the root for that.
    const self = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.tablet.pubkey), op: 'edit', set: { removal: { cut: `9999:${'ef'.repeat(32)}`, by: 'device' } } } });
    expect(self.ok).toBe(true);
    expect((await w.tab.f.requestBatch())?.state).toBe('signed');
    await w.phone.f.receive((await w.tab.store.events()).map((r) => JSON.parse(r.wire) as unknown));
    expect(w.phone.f.snapshot()!.ledger.devices.get(w.tablet.pubkey)?.cut).not.toBeNull();
    // Its deliveries can never be sent: superseded, retired (queue row and origin; the wrap row stays), and the facts are released.
    for (const id of deliveries) expect((await proofs(w.phone.f, id)).reroot).toBe('superseded');
    const retired = await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord: w.phone.f.snapshot()!.ledger.record.eventId });
    expect(retired).toEqual({ kind: 'retired', count: deliveries.length });
    const left = await queuedWraps(w.phone.store);
    for (const id of deliveries) {
      expect(left).not.toContain(id);
      expect(await rerootOrigin(w.phone.store, w.phoneKey, id)).toBeNull();
      expect((await w.phone.store.events()).some((r) => r.id === id)).toBe(true);
    }
    const released = await rootNamingFacts(w.phone.f);
    expect(released.length).toBeGreaterThan(0);
    expect(released.some((x) => x.held)).toBe(false);
    const sources = new Map((await w.phone.f.outbox().read()).rows.map((r) => [r.row.ref, r.source]));
    for (const x of released) expect(sources.get(x.id)).toMatchObject({ kind: 'fact' });
  });

  it('holds a device delivery whose device a pending removal names, without retiring it: the removal may still turn out void (04 §6, M4 task 10)', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const deliveries = (await rootDeliveries(w.phone.store, w.tablet)).map((d) => verifySignedEvent(parseWire(d.wire))!.id);
    expect(deliveries.length).toBeGreaterThan(0);
    for (const id of deliveries) expect((await proofs(w.phone.f, id)).reroot).toBe('ready');
    // The phone names the tablet for removal; no batch covers it yet. Staging would withhold the root now, so publication withholds the staged lock too, but
    // a pending removal may still turn out void: waiting, not retired.
    const named = await w.phone.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.tablet.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } });
    expect(named.ok).toBe(true);
    expect(w.phone.f.snapshot()!.ledger.devices.get(w.tablet.pubkey)?.cut).toBeNull();
    for (const id of deliveries) expect((await proofs(w.phone.f, id)).reroot).toBe('recipient-not-ready');
    expect(await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord: w.phone.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'retired', count: 0 });
  });

  it('leaves a device a pending removal names out of a re-root\'s device locks, and restages its lock once the removal turns void (04 §6, M4 task 10)', async () => {
    const w = await world();
    const mumVault = w.s.fx.vaults.mum, fp = rootFingerprint(mumVault.root);
    // The phone removes itself at cut 0: pending (accepted, no batch yet) it names the phone, so the tablet's re-root addresses no device lock to it.
    const named = await w.phone.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.phoneKey.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } });
    expect(named.ok).toBe(true);
    await w.tab.f.receive(await w.phoneEvents());
    expect(await w.tab.f.restageWithheldRerootLocks()).toEqual({ ok: true, stored: 0 });
    const stored = await w.tab.f.storeRerootLocks({ vaultId: mumVault.vaultId, rootFp: fp, exclude: [w.laptop.pubkey] });
    expect(stored.ok).toBe(true);
    expect(await rootDeliveries(w.tab.store, w.phoneKey)).toEqual([]);
    // Still named: nothing to restage yet, and the record of the omission stays.
    expect(await w.tab.f.restageWithheldRerootLocks()).toEqual({ ok: true, stored: 0 });
    // The phone is self-bound, so its removal of itself would unbind its own author: once batched it is void (02 §4 rule 5) and names nothing.
    expect((await w.phone.f.requestBatch())?.state).toBe('signed');
    await w.tab.f.receive(await w.phoneEvents());
    expect(w.tab.f.snapshot()!.ledger.devices.get(w.phoneKey.pubkey)?.cut).toBeNull();
    expect(await w.tab.f.restageWithheldRerootLocks()).toEqual({ ok: true, stored: 1 });
    const lock = await rootDeliveries(w.tab.store, w.phoneKey);
    expect(lock).toHaveLength(1);
    expect(lock[0]).toMatchObject({ vault: mumVault.vaultId, fp, sender: w.tab.key.pubkey });
    // It is queued like any re-root delivery, proved before dispatch, and stored once.
    const id = verifySignedEvent(parseWire((await rootDeliveries(w.tab.store, w.phoneKey))[0]!.wire))!.id;
    expect(await queuedWraps(w.tab.store)).toContain(id);
    expect((await proofs(w.tab.f, id)).reroot).toBe('ready');
    expect(await w.tab.f.restageWithheldRerootLocks()).toEqual({ ok: true, stored: 0 });
    expect(await rootDeliveries(w.tab.store, w.phoneKey)).toHaveLength(1);
  });

  it('never publishes a device delivery to a device that has since marked itself signer-only, and retires it (02 §3, M4 task 10)', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const deliveries = (await rootDeliveries(w.phone.store, w.tablet)).map((d) => verifySignedEvent(parseWire(d.wire))!.id);
    expect(deliveries.length).toBeGreaterThan(0);
    const marked = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.tablet.pubkey), op: 'edit', set: { signer_only: true } } });
    expect(marked.ok).toBe(true);
    await w.phone.f.receive((await w.tab.store.events()).map((r) => JSON.parse(r.wire) as unknown));
    // A marker is never cleared (06 §4): the tablet holds no roots for good, so the lock is superseded and retired.
    for (const id of deliveries) expect((await proofs(w.phone.f, id)).reroot).toBe('superseded');
    expect(await w.phone.f.wrapPublication().retireSuperseded({ expectedRecord: w.phone.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'retired', count: deliveries.length });
  });

  it('reads each re-root marker once, a missing one too, until a re-root writes a marker', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const markers: string[] = [], meta = w.phone.store.meta.bind(w.phone.store);
    vi.spyOn(w.phone.store, 'meta').mockImplementation((name: string) => { if (name.startsWith('reroot-locks:')) markers.push(name); return meta(name); });
    const dad = w.s.fx.vaults.dad, dadMarker = rerootLocksMarkerName(dad.vaultId, rootFingerprint(dad.root));
    await w.phone.f.outbox().read();
    // The family facts name Dad's vault, which this re-root did not touch: no marker, and that miss is remembered like the markers found.
    expect(markers).toContain(dadMarker);
    expect(await meta(dadMarker)).toBeNull();
    markers.length = 0;
    await w.phone.f.outbox().read();
    expect(markers).toEqual([]);
    // A re-root writes markers: the misses are read again.
    expect(await beginRemoveDevice(w.phone.host, w.tablet.pubkey)).toEqual({ ok: true });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    markers.length = 0;
    await w.phone.f.outbox().read();
    expect(markers.filter((name) => name === dadMarker)).toHaveLength(1);
    markers.length = 0;
    await w.phone.f.outbox().read();
    expect(markers).toEqual([]);
  });

  it('holds a root hello until the re-root\'s locks and deliveries reach quorum (04 §6 step 4)', async () => {
    const w = await world({ who: 'dad' });
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const mum = w.s.fx.people.mum.pubkey, events = new Map((await w.phone.store.events()).map((r) => [r.id, verifySignedEvent(parseWire(r.wire))!]));
    const mumSigner = fakeSigner({ key: w.s.fx.people.mum.key, clock: fakeClock(1_800_000_000_000) });
    const hellos: string[] = [];
    for (const id of await queuedWraps(w.phone.store)) {
      const wrap = events.get(id)!;
      if (wrap.tags[0]![1] === mum && (await openRootHello({ wrap, signer: mumSigner })).ok) hellos.push(id);
    }
    expect(hellos).toHaveLength(3);
    expect(await heldEnvelopes(w.phone.f, w.phone.store)).toEqual([...hellos].sort());
    // Each hello still proves (the proof never decides ordering); once the locks and deliveries reach quorum the hellos are released.
    for (const id of hellos) expect((await proofs(w.phone.f, id)).reroot).toBe('ready');
    await publishReroot(w.phone.f, w.phone.store, new Set(hellos));
    expect(await heldEnvelopes(w.phone.f, w.phone.store)).toEqual([]);
  });

  it('holds the facts naming a re-root\'s new root until every queued lock and delivery of it reaches quorum, across a reload (04 §6, 05 §5)', async () => {
    const w = await world();
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const vaults = [w.s.fx.vaults.mum.vaultId, w.s.fx.vaults.sam.vaultId, w.s.fx.vaults.ada.vaultId];
    const named = await rootNamingFacts(w.phone.f);
    expect(new Set(named.filter((x) => x.type === 'vault.config').map((x) => x.vault))).toEqual(new Set(vaults));
    expect(named.some((x) => x.type === 'family')).toBe(true);
    expect(named.every((x) => x.held)).toBe(true);
    // The outbox plans none of them (and the Sync panel shows a wait, not a refusal), while the removal fact itself is due.
    const read = await w.phone.f.outbox().read();
    const plan = planOutbox({ snapshot: read, nowSec: 1_800_000_000, active: true, reserved: [], cursors: { event: null, blob: null } });
    expect(plan.dispatch.some((c) => named.some((x) => x.id === c.key.ref))).toBe(false);
    expect(plan.dispatch.length).toBeGreaterThan(0);
    // The record version's envelopes (wraps naming the new roots) wait too, and are never offered to the wrap half (it takes only `unknown-wrap-provenance` rows).
    const heldWraps = await heldEnvelopes(w.phone.f, w.phone.store);
    expect(heldWraps.length).toBeGreaterThan(0);
    for (const id of heldWraps) expect((await proofs(w.phone.f, id)).record).toBe('ready');
    expect(localQueueView(read, 1_800_000_000).events.blocked.find((b) => b.reason === 'root-delivery')?.count).toBe(named.length + heldWraps.length);
    // A reload keeps the hold: it is derived from the stored queue rows and the marker.
    const again = await w.phone.reopen();
    expect((await rootNamingFacts(again)).every((x) => x.held)).toBe(true);
    // Every wrap but one of Mum's vault reaches quorum (one relay here): the children's successor notes go; Mum's and the record (which names all three) still wait.
    const record = again.snapshot()!.ledger.record;
    const mumWraps = decodeRerootLocksMarker((await w.phone.store.meta(rerootLocksMarkerName(vaults[0]!, record.vaults.find((v) => v.vaultId === vaults[0])!.rootFp)))!);
    expect(mumWraps.length).toBeGreaterThan(1);
    await publishReroot(again, w.phone.store, new Set([mumWraps[0]!]));
    const partly = await rootNamingFacts(again);
    for (const x of partly) expect([x.type, x.vault, x.held]).toEqual([x.type, x.vault, x.type === 'family' || x.vault === vaults[0]]);
    expect(await heldEnvelopes(again, w.phone.store)).toEqual(heldWraps);
    await publishReroot(again, w.phone.store, new Set(heldWraps));
    const released = await rootNamingFacts(again);
    expect(released.some((x) => x.held)).toBe(false);
    expect(await heldEnvelopes(again, w.phone.store)).toEqual([]);
    const sources = new Map((await again.outbox().read()).rows.map((r) => [r.row.ref, r.source]));
    for (const x of released) expect(sources.get(x.id)).toMatchObject({ kind: 'fact' });
  });
});

// Spec 05 §6 "only when missing" (owner, 31 October), over real core sessions and the real identity inbox: how often a record change makes a guardian's devices
// ask the signer, and that a device whose device delivery is lost still recovers through its identity root locks (04 §3).
describe('the identity inbox asks the signer only when a device lacks something (spec 05 §6)', () => {
  type Device = Awaited<ReturnType<World['device']>>;
  /** One run of the real identity inbox on `dev` against one relay holding `wires` (a paged read), with `box` as its saved progress. */
  async function inboxPass(dev: Device, clock: World['ports']['clock'], wires: readonly string[], box: { value: unknown }, device: string | null = dev.key.pubkey) {
    const { createIdentityInbox } = await import('./identity-inbox');
    const transport = {
      send: () => {}, pause: () => {}, close: async () => {}, subscribeConnection: () => () => {},
      receiveIdentity(query: { filter: { ids?: string[]; since?: number; until?: number; limit: number } }, callbacks: { batch(n: number, wires: readonly string[]): Promise<string> }) {
        const { ids, since, until, limit } = query.filter;
        const at = (wire: string): number => (JSON.parse(wire) as { created_at: number }).created_at, id = (wire: string): string => (JSON.parse(wire) as { id: string }).id;
        const page = wires.filter((w) => (!ids || ids.includes(id(w))) && (since === undefined || at(w) >= since) && (until === undefined || at(w) <= until))
          .sort((a, b) => at(b) - at(a)).slice(0, limit);
        const result = (async () => {
          if (page.length) await callbacks.batch(1, page);
          return { stop: { kind: 'eose', hints: { finish: true, more: false, auth: false } }, receivedEvents: page.length, receivedBytes: 0, deliveredEvents: page.length, relayComplete: 'unverified' };
        })();
        return { result, settled: result.then(() => {}), cancel() {} };
      },
    };
    const inbox = createIdentityInbox({
      current: () => dev.f, clock, timers: clock, acquireNetwork: async () => ({ release: async () => {} }), load: async () => transport as never,
      progress: { read: async () => box.value, write: async (value) => { box.value = structuredClone(value); } }, report: () => {}, hooks: {},
      ...(device ? { device } : {}), onError: (error) => { throw error; },
    });
    inbox.start();
    return inbox.operation.result;
  }
  const decrypts = (dev: Device): number => dev.signer.requests.filter((r) => r.method === 'nip44_decrypt').length;
  async function addressedTo(store: Store, person: string): Promise<string[]> {
    return (await store.events()).filter((r) => r.kind === 1059 && verifySignedEvent(parseWire(r.wire))!.tags[0]![1] === person).map((r) => r.wire);
  }

  it('a record change costs the devices of a guardian who lacks nothing no signer opening, and the managing guardian\'s device none for its own copy', async () => {
    const w = await world({ who: 'dad' });
    const mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum');
    const dad = w.s.fx.people.dad.pubkey, mumId = w.s.fx.people.mum.pubkey;
    // The managing guardian's phone fans the record out: a device copy to each listed device, and an identity copy to each guardian (Mum, Dad).
    const fanout = await mum.f.ensureRecordFanout({ expectedRecord: mum.f.snapshot()!.ledger.record.eventId, maxWraps: 32 });
    expect(fanout.kind).toBe('committed');
    const toDad = await addressedTo(mum.store, dad), toMum = await addressedTo(mum.store, mumId);
    expect(toDad).toHaveLength(1);
    expect(toMum).toHaveLength(1);
    // As before (no gate): one of Dad's devices opens Dad's copy through the signer.
    const before = decrypts(w.lap);
    expect(await inboxPass(w.lap, w.ports.clock, toDad, { value: null }, null)).toEqual({ kind: 'finished', opened: 1, remaining: 0, stopped: null });
    const openingCost = decrypts(w.lap) - before;
    expect(openingCost).toBeGreaterThanOrEqual(2);
    // Only when missing: Dad's phone and tablet are listed and hold every root the record names for Dad, so they keep the copy, quiet, and never ask.
    for (const dev of [w.phone, w.tab]) {
      const asked = decrypts(dev);
      expect(await inboxPass(dev, w.ports.clock, toDad, { value: null })).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
      expect(decrypts(dev) - asked).toBe(0);
    }
    // The managing guardian's phone opens everything addressed to Mum (hellos are hers to act on), but not the copy it staged itself.
    const asked = decrypts(mum);
    expect(await inboxPass(mum, w.ports.clock, toMum, { value: null })).toEqual({ kind: 'finished', opened: 0, remaining: 0, stopped: null });
    expect(decrypts(mum) - asked).toBe(0);
  });

  it('a device whose root delivery is lost recovers through its identity root locks once the record names the new root, and stops asking when it holds it', async () => {
    const w = await world({ who: 'dad' });
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum');
    const dad = w.s.fx.people.dad.pubkey;
    await mum.f.receive(await w.phoneEvents());
    // The managing guardian lists each new root from its hello (two rounds: a child's hello waits for the root lock it may meet later in the pass).
    for (let round = 0; round < 2; round++) {
      for (const wire of await addressedTo(w.phone.store, w.s.fx.people.mum.pubkey)) {
        const opened = await mum.f.openIdentityWrap(wire);
        if (opened.kind !== 'opened') continue;
        await routeIdentityWrap(mum.f, opened.token, signal(), {
          rootHello: async (hello, s) => { const outcome = await listHelloRoot(mum.host, w.ports, s, hello); return outcome.status === 'done' ? 'done' : outcome.signer ? 'signer' : 'retry'; },
        });
      }
    }
    // Dad's tablet gets everything the relays carry except its device root deliveries (lost): the record versions arrive as Mum's `family` facts.
    const delivered = new Set((await rootDeliveries(w.phone.store, w.tablet)).map((d) => d.wire));
    await w.tab.f.receive([...await w.phoneEvents(), ...(await mum.store.events()).map((r) => JSON.parse(r.wire) as unknown)].filter((e) => !delivered.has(wireJson(e as VerifiedEvent))));
    const record = w.tab.f.snapshot()!.ledger.record;
    const vaults = [w.s.fx.vaults.dad, w.s.fx.vaults.sam, w.s.fx.vaults.ada].map((v) => record.vaults.find((e) => e.vaultId === v.vaultId)!);
    expect(vaults.every((e) => e.rootN === 2)).toBe(true);
    for (const e of vaults) expect(await w.tab.f.holdsRoot(e.vaultId, e.rootFp)).toBe(false);
    // Mum's later record change adds an identity copy to Dad: another wrap the tablet need not open.
    expect((await mum.f.ensureRecordFanout({ expectedRecord: mum.f.snapshot()!.ledger.record.eventId, maxWraps: 32 })).kind).toBe('committed');
    const toDad = [...await addressedTo(w.phone.store, dad), ...await addressedTo(mum.store, dad)];
    const locks = toDad.length;
    const box = { value: null as unknown };
    // First seen missing: nothing is opened during the grace (a device delivery may still come).
    const asked = decrypts(w.tab);
    expect(await inboxPass(w.tab, w.ports.clock, toDad, box)).toMatchObject({ kind: 'finished', opened: 0 });
    expect(decrypts(w.tab)).toBe(asked);
    w.ports.clock.advance(300_000);
    const result = await inboxPass(w.tab, w.ports.clock, toDad, box);
    expect(result).toMatchObject({ kind: 'finished', stopped: null });
    for (const e of vaults) expect(await w.tab.f.holdsRoot(e.vaultId, e.rootFp)).toBe(true);
    const opened = result.kind === 'finished' ? result.opened : -1;
    expect(opened).toBeGreaterThanOrEqual(3);
    expect(opened).toBeLessThanOrEqual(locks);
    // Holding every root, the next pass asks nothing.
    const after = decrypts(w.tab);
    w.ports.clock.advance(300_000);
    expect(await inboxPass(w.tab, w.ports.clock, toDad, box)).toMatchObject({ kind: 'finished', opened: 0 });
    expect(decrypts(w.tab)).toBe(after);
  });
});

describe('a relabelled `private` tier is never delivered as an audience (U10)', () => {
  /** The epoch tiers this device's staged wraps to `device` carry, as its publish lane proves them (anything the lane refuses is left out). */
  async function stagedTiersTo(f: Fathom, store: Store, device: string): Promise<string[]> {
    const port = f.outbox() as SessionOutbox, endpoint = (await port.read()).configuration.relays[0]!.id, expectedRecord = f.snapshot()!.ledger.record.eventId;
    const out: string[] = [];
    for (const r of await store.events()) {
      if (r.kind !== 1059 || !(JSON.parse(r.wire) as { tags: string[][] }).tags.some((t) => t[0] === 'p' && t[1] === device)) continue;
      const seen = await port.inspectEpochPublication({ expectedRecord, wrapId: r.id, endpoint });
      if (seen.kind === 'current-epoch-evidence') out.push(seen.tierId);
    }
    return out.sort();
  }
  /** Mum's phone (`mum`, or a fresh session of it) takes every wrap Dad's devices staged for it through its ordinary accept path; returns whether it can then
   * read Dad's old `private` tier at the first or second epoch of any of `fps`. */
  async function mumReadsOldPrivate(w: World, from: World['phone'][], fps: readonly string[], mum?: World['phone']): Promise<boolean> {
    mum ??= await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum');
    const phone = w.s.fx.devices.mumPhone.pubkey;
    const all = (await Promise.all(from.map((d) => d.store.events()))).flat();
    await mum.f.receive(all.map((r) => JSON.parse(r.wire) as unknown));
    for (const r of all) {
      if (r.kind !== 1059 || !(JSON.parse(r.wire) as { tags: string[][] }).tags.some((t) => t[0] === 'p' && t[1] === phone)) continue;
      await mum.f.acceptDeviceEpochEnvelope(r.wire, { expectedRecord: mum.f.snapshot()!.ledger.record.eventId });
    }
    return fps.some((fp) => [1, 2].some((n) => mum!.f.canReadEpoch(w.s.fx.vaults.dad.tiers.private!, `e${n}-${fp.slice(0, 8)}`)));
  }
  const dadConfigTiers = (f: Fathom, w: World): Record<string, Record<string, unknown>> =>
    (f.snapshot()!.model.items.get(itemKey(w.s.fx.vaults.dad.owner, w.s.fx.vaults.dad.vaultId, 'vault.config'))?.result.state?.fields['tiers'] ?? {}) as Record<string, Record<string, unknown>>;

  it('Dad removing one of his own devices re-roots, and no tier of his old `private` id reaches Mum, nor is any audience entry made for it', async () => {
    const w = await world({ who: 'dad', relabel: true }), dad = w.s.fx.vaults.dad, old = dad.tiers.private!;
    // The relabelling version is the accepted record on Dad's phone.
    expect(w.phone.f.snapshot()!.ledger.record.vaults.find((v) => v.pubkey === dad.owner)!.tiers).toEqual({ private: RELABELLED, family: dad.tiers.family!, 'Swimming club': old });
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const roots = Object.keys((w.phone.f.snapshot()!.model.items.get(itemKey(dad.owner, dad.vaultId, 'vault.config'))!.result.state!.fields['roots']) as Record<string, unknown>);
    expect(roots).toHaveLength(2); // the successor config was saved: Dad's vault re-rooted
    expect(await mumReadsOldPrivate(w, [w.phone], roots)).toBe(false);
    const tiers = await stagedTiersTo(w.phone.f, w.phone.store, w.s.fx.devices.mumPhone.pubkey);
    expect(tiers).toContain(dad.tiers.family!); // the honest family delivery to Mum still goes
    expect(tiers).not.toContain(old);
    // The successor config holds no audience entry for the old `private` id.
    const cfg = dadConfigTiers(w.phone.f, w);
    expect(Object.keys(cfg)).toContain(RELABELLED);
    expect(cfg[old]).toBeUndefined();
  });

  it('a rotation for Mum\'s removed device moves Dad\'s family tier and never his old `private` id, which reaches no one', async () => {
    const w = await world({ who: 'mum', relabel: true }), dad = w.s.fx.vaults.dad, old = dad.tiers.private!;
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const dadPhone = await w.device(w.s.fx.devices.dadPhone, 'dad-phone', 'dad');
    await dadPhone.f.receive(await w.phoneEvents());
    expect(dadPhone.f.snapshot()!.ledger.devices.get(w.laptop.pubkey)?.cuts.length).toBeGreaterThan(0);
    expect(await rotateForRemovals(dadPhone.f)).toBeGreaterThan(0);
    await dadPhone.f.ensureChildEpochFanout({ expectedRecord: dadPhone.f.snapshot()!.ledger.record.eventId });
    // Mum's own phone, at the head her removal signed, takes what Dad's phone staged.
    expect(await mumReadsOldPrivate(w, [dadPhone], [rootFingerprint(dad.root)], w.phone)).toBe(false);
    expect(await stagedTiersTo(dadPhone.f, dadPhone.store, w.s.fx.devices.mumPhone.pubkey)).not.toContain(old);
    const cfg = dadConfigTiers(dadPhone.f, w);
    expect(Object.keys(cfg)).toContain(dad.tiers.family!);
    expect(cfg[old]).toBeUndefined();
  });

  it('without any removal, Dad\'s ordinary fan-out stages nothing of his old `private` id', async () => {
    const w = await world({ who: 'dad', relabel: true }), dad = w.s.fx.vaults.dad, old = dad.tiers.private!;
    const head = w.phone.f.snapshot()!.ledger.record.eventId;
    await w.phone.f.ensureFamilyEpochFanout({ expectedRecord: head });
    await w.phone.f.ensureChildEpochFanout({ expectedRecord: head });
    const tiers = await stagedTiersTo(w.phone.f, w.phone.store, w.s.fx.devices.mumPhone.pubkey);
    expect(tiers).toContain(dad.tiers.family!);
    expect(tiers).not.toContain(old);
    expect(await mumReadsOldPrivate(w, [w.phone], [rootFingerprint(dad.root)])).toBe(false);
  });
});
