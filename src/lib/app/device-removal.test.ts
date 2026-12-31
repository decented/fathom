import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, fakeSigner, SignerRejected } from '../../../test/fake-signer';
import { closeSessions, ENTRY, epochOf, RELABELLED, type RemovalWorld, removalWorld, wires } from '../../../test/fixtures/removal-world';
import {
  deviceItemId,
  epochId,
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
import { insecureSeededRng } from '../core/ports';
import { outboxKeyOf, type Store } from '../core/store/store';
import { rerootNamingKey, rerootProofName } from '../core/sync/reroot-publication-evidence';
import { decodeRerootLocksMarker, rerootLocksMarkerName } from '../core/sync/reroot-locks-marker';
import { planOutbox } from '../core/sync/outbox';
import type { SessionOutbox } from '../core/sync/outbox-session';
import { localQueueView } from '../views';
import type { Confirmation } from './confirm';
import { batchOwnRemoval, beginRemoveDevice, cancelRemoveDevice, currentCut, readDeviceRemoval, removableDevices, rootNamed, runRemoveDevice, stayingAgain, successorConfig, unbindsMe, unsignedForGood, waitsUnnamed, type DeviceRemovalProgress, type RerootStep } from './device-removal';
import { lostRoots } from './settle-removal';
import { removalNamedDevices, removedHere } from '../core/bindings/signer-only';
import { routeDeviceWrap, routeIdentityWrap } from './wrap-router';
import { currentRootOf, rotateForRemovals } from './tier-rotation';
import { runListDevices } from './list-device';
import { listHelloRoot } from './root-hello';
import { DEVICE_REMOVAL_NAME, writeSealedJson } from './key-names';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import type { SessionHost } from './runtime-ports';

// Removing one of this person's own devices (spec 02 §4, 04 §6; M4 plan Task 9), over real core sessions: Mum's phone removes Mum's laptop while Mum's tablet
// remains. Test PINs are 123456 (none is needed here: the profiles are not locked).

afterEach(closeSessions);
const signal = () => new AbortController().signal;
const world = removalWorld;
type World = RemovalWorld;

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

describe('removing one of this person\'s devices (spec 02 §4, 04 §6)', () => {
  it('removes the laptop at its last batch, re-roots Mum\'s and the children\'s vaults, and signs the record with the new fingerprints', async () => {
    const w = await world();
    const before = w.phone.f.snapshot()!;
    const laptopChain = before.ledger.chainFor(w.laptop.pubkey, w.mum);
    expect(removableDevices(before, w.mum, w.s.fx.devices.mumPhone.pubkey)).toEqual([w.laptop.pubkey, w.tablet.pubkey].sort());
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    expect(w.confirms).toEqual([{ kind: 'remove-device', name: 'Device', device: w.laptop.pubkey, npub: null, unread: 'short', count: 0, since: expect.any(Number) }]); // Nothing here can read a relay, so the question says so. The laptop has not said which session key is its own, so nothing is named (views/people.test.ts: `signetName`).
    const snap = w.phone.f.snapshot()!;
    expect(snap.ledger.devices.get(w.laptop.pubkey)).toMatchObject({ cut: `1:${laptopChain[0]!.eventId}`, by: 'identity' });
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
    expect(snap.ledger.devices.get(w.laptop.pubkey)).toMatchObject({ cut: `${chain.length}:${chain.at(-1)!.eventId}`, by: 'identity' });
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

  describe('a batch made before the removal is saved first (02 §4, 03 §3)', () => {
    /** An entry of the phone's, and a batch over it that is signed but not saved yet: the next request saves that one, whatever was written since. */
    const olderBatch = async (w: World, n: number) => {
      expect((await w.phone.host.fathom().save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(n) })).ok).toBe(true);
      w.control.batchHeld = true;
      expect((await w.phone.host.fathom().requestBatch())?.state).toBe('held');
      w.control.batchHeld = false;
    };
    const reopened = async (w: World) => { const f = await w.phone.reopen(); w.phone.host.fathom = () => f; };
    const roots = (w: World) => w.phone.host.fathom().snapshot()!.records.at(-1)!.vaults.find((e) => e.pubkey === w.mum)!.rootN;
    /** In effect by this phone's own fact, which a batch covers, and not only by the identity's removal. */
    const covered = (w: World, device: string) => [...w.phone.host.fathom().snapshot()!.ledger.facts.values()].some((f) => f.author === w.phone.key.pubkey && f.content.item === deviceItemId(device)
      && (f.content.set?.['removal'] as { by?: string } | undefined)?.by === 'device' && f.batchN !== null);

    it('with nothing missing: the removal asks for the next one, and is not called void', async () => {
      const w = await world();
      await olderBatch(w, 20);
      expect(await removeLaptop(w)).toEqual({ status: 'done' });
      expect([covered(w, w.laptop.pubkey), roots(w), w.confirms.length]).toEqual([true, 2, 1]);
      expect(await readDeviceRemoval(w.phone.keyStore)).toBeNull();
    });
    it('with the app shut between the removal and its batch', async () => {
      const w = await world();
      await olderBatch(w, 20);
      w.control.crashAt = 'remove-device:removal-saved';
      expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'setup-problem' });
      await reopened(w);
      expect((await readDeviceRemoval(w.phone.keyStore))?.confirmed).toBe(true);
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
      expect([covered(w, w.laptop.pubkey), roots(w), w.confirms.length]).toEqual([true, 2, 1]);
    });
    it('two removals one after the other: what the first left unconfirmed doesn\'t undo the second', async () => {
      const w = await world(), hold = { ...w.ports, checkpoint: (point: string) => { if (point === 'remove-device:signed') w.control.batchHeld = true; } };
      expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
      expect(await runRemoveDevice(w.phone.host, hold, signal())).toEqual({ status: 'done' });
      w.control.batchHeld = false;
      expect(await beginRemoveDevice(w.phone.host, w.tablet.pubkey)).toEqual({ ok: true });
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
      expect([covered(w, w.laptop.pubkey), covered(w, w.tablet.pubkey), roots(w)]).toEqual([true, true, 3]);
    });
    it('a signed batch that could not be saved says nothing about the removal: it is kept and asked for again', async () => {
      const w = await world(), f = w.phone.f, real = f.requestBatch.bind(f);
      const answered = { ...f, requestBatch: async () => { w.control.batchHeld = true; const item = await real(); w.control.batchHeld = false; return item && { ...item, state: 'signed' as const }; } };
      w.phone.host.fathom = () => answered;
      expect(await removeLaptop(w)).toEqual({ status: 'waiting', cause: 'working' });
      expect((await readDeviceRemoval(w.phone.keyStore))?.confirmed).toBe(true); expect(roots(w)).toBe(1);
      w.phone.host.fathom = () => f;
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    });
  });

  it('a vault\'s config that changes while its new root is being named is no refusal: the next run names it on what is there then', async () => {
    const w = await world(), f = w.phone.f, real = f.saveMany.bind(f); let once = true;
    w.phone.host.fathom = () => ({ ...f, saveMany: async (reqs, o) => { if (!o?.expectedItems || !once) return real(reqs, o); once = false; return { ok: false, reason: 'refused', detail: 'stale-item' }; } });
    expect(await removeLaptop(w)).toEqual({ status: 'waiting', cause: 'working' });
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    expect(f.snapshot()!.records.at(-1)!.vaults.find((e) => e.pubkey === w.mum)!.rootN).toBe(2); expect(w.confirms).toHaveLength(1);
  });

  it('batch after batch that leaves the removal out ends in a wait, and not in asking for ever', async () => {
    let asked = 0;
    const me = '1'.repeat(64), gone = '2'.repeat(64), person = '3'.repeat(64), removal = { id: 'r', author: me, batchN: null, content: { type: 'device', set: { removal: { cut: '0', by: 'device' } } } };
    const snap = () => ({ model: { items: new Map([[itemKey(person, deviceItemId(gone), 'device'), { result: { state: { factIds: ['r'] } } }]]) }, ledger: { facts: new Map([['r', removal]]), chainFor: () => Array.from({ length: asked }) } });
    const host = { profile: { person }, device: { pubkey: me }, fathom: () => ({ writable: true, snapshot: snap, requestBatch: async () => { asked++; return { state: 'signed' }; } }) } as unknown as SessionHost;
    expect(await batchOwnRemoval(host, person, gone, signal())).toEqual({ status: 'waiting', cause: 'working' });
    expect(asked).toBe(20);
  });

  describe('the removal by the person\'s identity (02 §4, 04 §6)', () => {
    /** The epochs under which `store` holds the identity's removal of `device`, beside those the facts binding it lie under. */
    const lies = async (w: World, device: string) => {
      const opened = w.phone.f.snapshot()!.ledger.openedContent, signed: string[] = [], bound: string[] = [];
      for (const r of await w.phone.store.events()) {
        const c = opened.get(r.id);
        if (c?.type !== 'device' || c.item !== deviceItemId(device)) continue;
        const epoch = readFactHeader((JSON.parse(r.wire) as { content: string }).content).epochId;
        if (c.op === 'create') bound.push(epoch); else if ((c.set?.['removal'] as { by?: string } | undefined)?.by === 'identity') signed.push(epoch);
      }
      return { signed: signed.sort(), bound: [...new Set(bound)].sort() };
    };
    const by = (w: World, device: string) => w.phone.f.snapshot()!.ledger.devices.get(device)?.by;
    const signs4469 = (w: World, answer: { yes: boolean }) => { const signer = w.phone.signer as { signEvent(t: { kind: number }): Promise<unknown> }, real = signer.signEvent.bind(signer);
      signer.signEvent = async (t) => { if (t.kind === 4469 && !answer.yes) throw new SignerRejected('no'); return real(t); }; };
    /** The laptop removes the tablet, and the phone reads it. */
    const laptopRemovesTablet = async (w: World, batch = true) => {
      const r = await w.lap.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.tablet.pubkey), op: 'edit', set: { removal: { cut: currentCut(w.lap.f.snapshot()!, w.tablet.pubkey, w.mum), by: 'device' } } } });
      expect(r.ok).toBe(true); if (batch) expect((await w.lap.f.requestBatch())?.state).toBe('signed');
      await w.phone.f.receive((await w.lap.store.events()).map((x) => JSON.parse(x.wire) as unknown));
    };

    it('lies under the epoch the device was bound under, also when that is an old root\'s by then', async () => {
      const w = await world();
      expect(await removeLaptop(w)).toEqual({ status: 'done' });
      const first = await lies(w, w.laptop.pubkey);
      expect(first.signed).toEqual(first.bound); expect(by(w, w.laptop.pubkey)).toBe('identity');
      expect(await beginRemoveDevice(w.phone.host, w.tablet.pubkey)).toEqual({ ok: true });
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
      expect(await lies(w, w.tablet.pubkey)).toEqual(first);
      expect(await w.phone.f.removalReadable(w.tablet.pubkey, w.mum)).toBe(true);
    });
    it('without it the new keys are made all the same, and the removal is not finished until it is there', async () => {
      const w = await world(), answer = { yes: false }; signs4469(w, answer);
      expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'removal-not-signed' });
      expect(w.phone.f.snapshot()!.records.at(-1)!.vaults.find((e) => e.pubkey === w.mum)!.rootN).toBe(2);
      expect(await w.phone.f.removalReadable(w.laptop.pubkey, w.mum)).toBe(false);
      expect(await readDeviceRemoval(w.phone.keyStore)).not.toBeNull();
      answer.yes = true;
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
      expect(await readDeviceRemoval(w.phone.keyStore)).toBeNull(); expect(by(w, w.laptop.pubkey)).toBe('identity');
      expect(w.confirms).toHaveLength(1);
    });
    /** The laptop, or the tablet, names a newer root of a vault, which the phone hasn't got. */
    const movesTo = async (w: World, owner: string, fp: string, by: { f: Fathom } = w.lap) => { const snap = by.f.snapshot()!; return by.f.saveMany([successorConfig(snap, snap.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!, fp, 2, '2026-01-01T00:00:00.000Z').req]); };
    it.each([['the app was closed and opened again', true], ['the app stays open', false]] as const)('is asked for, and kept, also when nothing can be saved in the vault: the page says so and the rest, the record too, follows by itself once the root is here (%s)', async (_name, closed) => {
      const w = await world(), asked: number[] = [], waits: unknown[] = [], signer = w.phone.signer as { signEvent(t: { kind: number }): Promise<unknown> }, real = signer.signEvent.bind(signer);
      signer.signEvent = async (t) => { asked.push(t.kind); return real(t); };
      // The tablet moved the vault to a root the phone hasn't got yet.
      const vault = w.s.fx.vaults.mum, root = 'e7'.repeat(32), fp = rootFingerprint(root);
      expect((await movesTo(w, w.mum, fp, w.tab)).ok).toBe(true);
      await w.phone.f.receive((await w.tab.store.events()).map((x) => JSON.parse(x.wire) as unknown));
      const ports = { ...w.ports, waits: (_device: string, wait: unknown) => void waits.push(wait) };
      expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true }); const before = asked.length;
      for (let run = 0; run < 3; run++) expect(await runRemoveDevice(w.phone.host, ports, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect(asked.slice(before).filter((kind) => kind === 4469)).toHaveLength(1); expect(waits.at(-1)).toEqual({ kind: 'keys', names: [''] });
      const { cut, vaults } = (await readDeviceRemoval(w.phone.keyStore))!, recorded = (f: Fathom) => f.snapshot()!.records.at(-1)!.vaults, sam = w.s.fx.people.sam.pubkey, made = vaults.find((v) => v.owner === sam)!.fp;
      // The children's vaults have their new roots, and the record names them once it can be saved, in Mum's own vault.
      expect(vaults.map((v) => v.configured).sort()).toEqual([false, true, true]); expect(recorded(w.phone.f).filter((v) => v.pubkey !== w.s.fx.people.dad.pubkey).map((v) => v.rootN)).toEqual([1, 1, 1]);
      // The root comes in: by itself, and at the same cut.
      await storeRoot(w.phone.keyStore, vault.vaultId, root);
      const f = closed ? await w.phone.reopen() : w.phone.f; (w.phone.host as { fathom: () => Fathom }).fathom = () => f;
      expect(await runRemoveDevice(w.phone.host, ports, signal())).toEqual({ status: 'done' });
      expect(f.snapshot()!.ledger.identityCuts(w.laptop.pubkey, w.mum)).toEqual([cut]);
      expect(asked.filter((kind) => kind === 4469)).toHaveLength(1); expect(w.confirms).toHaveLength(1);
      expect(recorded(f).find((e) => e.pubkey === w.mum)!.rootN).toBe(3); expect(recorded(f).find((e) => e.pubkey === sam)).toMatchObject({ rootFp: made, rootN: 2 });
    });
    it('where the removed device itself named the missing root after the cut, and that root never comes, the identity\'s own removal holds as soon as it is signed: the root from before is followed by the next', async () => {
      const w = await world(), fp = rootFingerprint('e7'.repeat(32)), asked: number[] = [], waits: unknown[] = [];
      const signer = w.phone.signer as { signEvent(t: { kind: number }): Promise<unknown> }, real = signer.signEvent.bind(signer); signer.signEvent = async (t) => { asked.push(t.kind); return real(t); };
      expect((await movesTo(w, w.mum, fp)).ok).toBe(true);
      await w.phone.f.receive((await w.lap.store.events()).map((x) => JSON.parse(x.wire) as unknown));
      // Under that root nothing can be saved here, a removal neither: what the identity signs can only be kept by itself (02 §4 "Kept removals").
      expect(await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(9) })).toMatchObject({ ok: false, reason: 'no-key' });
      const cut = currentCut(w.phone.f.snapshot()!, w.laptop.pubkey, w.mum), ports = { ...w.ports, waits: (_device: string, wait: unknown) => void waits.push(wait) };
      expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
      expect(await runRemoveDevice(w.phone.host, ports, signal())).toEqual({ status: 'done' }); expect(waits.filter((wait) => wait !== null)).toEqual([]);
      const snap = w.phone.f.snapshot()!, own = snap.records.at(-1)!.vaults.find((e) => e.pubkey === w.mum)!;
      expect(w.phone.f.keptRemovals()).toHaveLength(1); expect(by(w, w.laptop.pubkey)).toBe('identity'); expect(snap.ledger.identityCuts(w.laptop.pubkey, w.mum)).toEqual([cut]);
      expect(asked.filter((kind) => kind === 4469)).toHaveLength(1); expect(w.confirms).toHaveLength(1);
      expect(own.rootN).toBe(2); expect(own.rootFp).not.toBe(fp);
      expect(await w.phone.f.removalReadable(w.laptop.pubkey, w.mum)).toBe(true);
      expect((await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(9) })).ok).toBe(true);
    });
    it.each(['an entry', 'an entry, and a batch over it'])('where this device itself wrote %s under a root that the removed one named after the cut, the removal goes on all the same, and what was written stays stored', async (what) => {
      const w = await world(), root = 'e7'.repeat(32), fp = rootFingerprint(root), waits: unknown[] = [];
      expect((await movesTo(w, w.mum, fp)).ok).toBe(true);
      await w.phone.f.receive((await w.lap.store.events()).map((x) => JSON.parse(x.wire) as unknown));
      await storeRoot(w.phone.keyStore, w.s.fx.vaults.mum.vaultId, root);
      const f = await w.phone.reopen(); w.phone.host.fathom = () => f; w.phone.f = f;
      const own = await f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(9) });
      expect(own.ok).toBe(true); const id = own.ok ? own.event.id : '', wire = async () => (await w.phone.store.events()).find((r) => r.id === id)?.wire;
      expect(readFactHeader((JSON.parse((await wire())!) as { content: string }).content).epochId).toContain(fp.slice(0, 8));
      if (what.includes('batch')) expect((await f.requestBatch())?.state).toBe('signed');
      const ports = { ...w.ports, waits: (_device: string, wait: unknown) => void waits.push(wait) }, was = await wire();
      expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
      expect(await runRemoveDevice(w.phone.host, ports, signal())).toEqual({ status: 'done' }); expect(waits.filter((wait) => wait !== null)).toEqual([]);
      const vault = f.snapshot()!.records.at(-1)!.vaults.find((e) => e.pubkey === w.mum)!;
      expect(by(w, w.laptop.pubkey)).toBe('identity'); expect(f.keptRemovals()).toHaveLength(1); expect(w.confirms).toHaveLength(1);
      expect(vault.rootN).toBe(2); expect(vault.rootFp).not.toBe(fp);
      expect(await wire()).toBe(was);
      expect((await f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(10) })).ok).toBe(true);
      expect((await f.requestBatch())?.state).toBe('signed');
    });
    it('isn\'t asked for ahead of this device\'s own removal where that would leave this device bound to nobody (02 §4 rule 5)', () => {
      const [me, gone, between] = ['1', '2', '3'].map((c) => c.repeat(64)) as [string, string, string];
      const at = (binds: Record<string, { by: string; n: number | null }>) => ({ ledger: { devices: new Map(Object.keys(binds).map((d) => [d, { bindingFactId: `f${d}` }])),
        facts: new Map(Object.entries(binds).map(([d, b]) => [`f${d}`, { author: b.by, batchN: b.n }])) } }) as unknown as Parameters<typeof unbindsMe>[0];
      const says = (binds: Record<string, { by: string; n: number | null }>) => unbindsMe(at(binds), me, gone, `4:${'a'.repeat(64)}`), self = { by: gone, n: 1 };
      expect([says({ [me]: { by: me, n: 1 }, [gone]: self }), says({ [me]: { by: gone, n: 4 }, [gone]: self })]).toEqual([false, false]);
      expect([says({ [me]: { by: gone, n: null }, [gone]: self }), says({ [me]: { by: gone, n: 5 }, [gone]: self })]).toEqual([true, true]);
      expect(says({ [me]: { by: between, n: 2 }, [between]: { by: gone, n: 5 }, [gone]: self })).toBe(true);
    });
    it('a vault whose newest root isn\'t here waits alone, also after a no in My Signet: the others get theirs, nobody is asked again, and it goes on by itself', async () => {
      const w = await world(), answer = { yes: false }, asked: number[] = [], waits: unknown[] = []; signs4469(w, answer);
      const signer = w.phone.signer as { signEvent(t: { kind: number }): Promise<unknown> }, real = signer.signEvent.bind(signer); signer.signEvent = async (t) => { asked.push(t.kind); return real(t); };
      const vault = w.s.fx.vaults.sam, root = 'e7'.repeat(32), fp = rootFingerprint(root), sam = w.s.fx.people.sam.pubkey;
      expect((await movesTo(w, sam, fp, w.tab)).ok).toBe(true);
      expect((await w.tab.f.requestBatch())?.state).toBe('signed'); await w.phone.f.receive((await w.tab.store.events()).map((x) => JSON.parse(x.wire) as unknown));
      const ports = { ...w.ports, waits: (_device: string, wait: unknown) => void waits.push(wait) }, rootN = (owner: string) => w.phone.f.snapshot()!.records.at(-1)!.vaults.find((e) => e.pubkey === owner)!.rootN;
      expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
      for (let run = 0; run < 3; run++) expect(await runRemoveDevice(w.phone.host, ports, signal())).toEqual({ status: 'waiting', cause: 'working' });
      expect(waits.at(-1)).toEqual({ kind: 'keys', names: ['Sam'] }); expect(asked.filter((kind) => kind === 4469)).toHaveLength(1); expect([rootN(w.mum), rootN(sam)]).toEqual([2, 1]);
      await storeRoot(w.phone.keyStore, vault.vaultId, root); const f = await w.phone.reopen(); (w.phone.host as { fathom: () => Fathom }).fathom = () => f; (w.phone as { f: Fathom }).f = f;
      expect(await runRemoveDevice(w.phone.host, ports, signal())).toEqual({ status: 'refused', detail: 'removal-not-signed' }); expect(waits.at(-1)).toBeNull(); expect(rootN(sam)).toBe(3);
      answer.yes = true; expect(await runRemoveDevice(w.phone.host, ports, signal())).toEqual({ status: 'done' });
    });
    /** The laptop's removal by the phone as an earlier version finished it: its own, in a batch, with a new number for the vault's root, and nothing by the identity or about what the laptop had removed. */
    const removedByEarlierVersion = async (w: World) => {
      const r = await w.phone.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.laptop.pubkey), op: 'edit', set: { removal: { cut: currentCut(w.phone.f.snapshot()!, w.laptop.pubkey, w.mum), by: 'device' } } } }); expect(r.ok).toBe(true); expect((await w.phone.f.requestBatch())?.state).toBe('signed');
      const vault = w.phone.f.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === w.mum)!; expect((await w.phone.f.saveMany([successorConfig(w.phone.f.snapshot()!, vault, vault.rootFp, 2, '2026-01-01T00:00:00.000Z').req])).ok).toBe(true);
    };
    it('one an earlier version finished without it is signed from its row later: only that is asked for, and no key changes', async () => {
      const w = await world(), answer = { yes: false }; signs4469(w, answer); await laptopRemovesTablet(w);
      await removedByEarlierVersion(w);
      const snap = () => w.phone.f.snapshot()!, roots = () => snap().records.at(-1)!.vaults.map((v) => v.rootFp), before = roots(), cut = snap().ledger.devices.get(w.laptop.pubkey)!.cut!;
      expect(unsignedForGood(snap(), w.mum, w.laptop.pubkey)).toBe(true);
      await w.phone.keyStore.delete(rootsIndexName(w.s.fx.vaults.ada.vaultId)); // a child's root that isn't here holds up nothing: no key changes
      expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true }); answer.yes = true;
      expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
      expect(w.confirms.at(-1)).toMatchObject({ kind: 'remove-device', device: w.laptop.pubkey, signOnly: true, count: 0, stay: [{ device: w.tablet.pubkey }] });
      expect(snap().ledger.identityCuts(w.laptop.pubkey, w.mum)).toEqual([cut]); expect(by(w, w.tablet.pubkey)).toBe('identity'); expect(roots()).toEqual(before);
      expect(unsignedForGood(snap(), w.mum, w.laptop.pubkey)).toBe(false); expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: false, reason: 'already-removed' });
    });
    it('a device only the removed one had removed is named in the question and stays removed', async () => {
      const w = await world(); await laptopRemovesTablet(w);
      expect(by(w, w.tablet.pubkey)).toBe('device');
      expect(await removeLaptop(w)).toEqual({ status: 'done' });
      expect(w.confirms.at(-1)).toMatchObject({ kind: 'remove-device', device: w.laptop.pubkey, stay: [{ device: w.tablet.pubkey }] });
      expect({ laptop: by(w, w.laptop.pubkey), tablet: by(w, w.tablet.pubkey) }).toEqual({ laptop: 'identity', tablet: 'identity' });
    });
    it('so does one that such a device had removed before', async () => {
      const w = await world(), other = newDeviceKey(insecureSeededRng('one more')), saved = async (from: World['phone'], set: object, op: 'create' | 'edit') => {
        expect((await from.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(other.pubkey), op, set } as never })).ok).toBe(true); expect((await from.f.requestBatch())?.state).toBe('signed');
        for (const to of [w.phone, w.lap, w.tab]) if (to !== from) await to.f.receive((await from.store.events()).map((x) => JSON.parse(x.wire) as unknown)); };
      await saved(w.phone, { device: other.pubkey, label: 'Device', platform: 'web' }, 'create'); await saved(w.tab, { removal: { cut: '0', by: 'device' } }, 'edit'); await laptopRemovesTablet(w); expect(by(w, other.pubkey)).toBe('device');
      expect(await removeLaptop(w)).toEqual({ status: 'done' });
      expect((w.confirms.at(-1) as unknown as { stay: { device: string }[] }).stay.map((d) => d.device)).toEqual([w.tablet.pubkey, other.pubkey].sort()); expect([by(w, w.tablet.pubkey), by(w, other.pubkey)]).toEqual(['identity', 'identity']);
    });
    it('a removal by the removed device that no batch it keeps covers is neither named nor signed, and stays cancelled', async () => {
      const w = await world(); await laptopRemovesTablet(w, false);
      expect(await removeLaptop(w)).toEqual({ status: 'done' });
      expect(w.confirms.at(-1)).not.toHaveProperty('stay');
      expect(w.phone.f.snapshot()!.ledger.devices.get(w.tablet.pubkey)?.cut).toBeNull();
    });
    describe('what the removed device had removed stays removed, whatever My Signet answers', () => {
      type Answer = 'yes' | 'no' | 'silent';
      /** What My Signet answers for each device, and what it is asked for, in order: a device's name, or the kind. */
      const answers = (w: World, says: Record<string, Answer>, names: Record<string, string> = {}) => {
        const asked: string[] = [], of: Record<string, string> = { [w.laptop.pubkey]: 'laptop', [w.tablet.pubkey]: 'tablet', ...names }, at: { do: ((name: string) => void) | null } = { do: null };
        const signer = w.phone.signer as unknown as { signEvent(t: { kind: number; tags: string[][] }): Promise<unknown> }, real = signer.signEvent.bind(signer);
        signer.signEvent = async (t) => {
          const name = t.kind === 4469 ? of[t.tags.find((x) => x[0] === 'p')![1]!]! : String(t.kind); asked.push(name); at.do?.(name);
          if (says[name] === 'no') throw new SignerRejected('no'); if (says[name] === 'silent') throw Object.assign(new Error('no answer'), { name: 'TimeoutError' });
          return real(t);
        };
        return { asked, at, removals: () => asked.filter((name) => !/^\d/.test(name)).sort() };
      };
      const current = (w: World) => w.phone.f.snapshot()!, on = (w: World, device: string) => by(w, device) ?? 'live';
      /** The phone's own removals of a device, and whether a batch covers them. */
      const own = (w: World, device: string, owner = w.mum) => [...current(w).ledger.facts.values()].filter((f) => f.author === w.phoneKey.pubkey && f.vaultOwner === owner && f.content.type === 'device' && f.content.item === deviceItemId(device) && f.content.set?.['removal'] !== undefined).map((f) => f.batchN !== null);
      const again = (w: World, ports: World['ports'] = w.ports) => runRemoveDevice(w.phone.host, ports, signal());
      /** The phone's app is closed and opened again. */
      const reopened = async (w: World) => { await w.phone.f.close(); const f = await w.phone.reopen(); w.phone.host.fathom = () => f; w.phone.f = f; };
      /** The tablet is handed all the phone holds, as a relay would, and is asked for the current root of Mum's vault and for what the phone writes next. */
      const tabletGets = async (w: World) => {
        expect((await w.phone.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(9) })).ok).toBe(true); const vault = current(w).records.at(-1)!.vaults.find((v) => v.pubkey === w.mum)!;
        const wraps = async () => { for (const r of await w.phone.store.events()) if (r.kind === 1059) await w.tab.f.acceptDeviceRootEnvelope(r.wire).catch(() => null); };
        await wraps(); await w.tab.f.receive(await w.phoneEvents()); await wraps();
        return { roots: (await rootDeliveries(w.phone.store, w.tablet)).length, holds: await w.tab.f.holdsRoot(vault.vaultId, vault.rootFp), reads: [...w.tab.f.snapshot()!.model.items.values()].some((x) => x.item === ENTRY(9).item) };
      };
      const NOTHING = { roots: 0, holds: false, reads: false };

      it.each([['signs both', 'yes'], ['says no to the second', 'no'], ['doesn\'t answer for the second', 'silent']] as const)('My Signet %s', async (_name, second) => {
        const w = await world(), says: Record<string, Answer> = { tablet: second }, signer = answers(w, says); await laptopRemovesTablet(w);
        const cut = current(w).ledger.devices.get(w.tablet.pubkey)!.cut; let before: unknown = null;
        signer.at.do = (name) => { if (name === 'laptop' && before === null) before = own(w, w.tablet.pubkey); };
        const first = await removeLaptop(w);
        expect(before, 'the phone had removed it itself, in a batch, before anybody was asked').toEqual([true]);
        expect(first).toEqual(second === 'yes' ? { status: 'done' } : second === 'no' ? { status: 'refused', detail: 'stay-not-signed' } : { status: 'waiting', cause: 'signer' });
        expect({ laptop: on(w, w.laptop.pubkey), tablet: on(w, w.tablet.pubkey), cut: current(w).ledger.devices.get(w.tablet.pubkey)!.cut }).toEqual({ laptop: 'identity', tablet: second === 'yes' ? 'identity' : 'device', cut });
        expect(current(w).records.at(-1)!.vaults.find((v) => v.pubkey === w.mum)!.rootN, 'the new keys wait for nobody').toBe(2);
        expect((await rootDeliveries(w.phone.store, w.tablet)).length).toBe(0);
        if (second !== 'yes') {
          expect((await readDeviceRemoval(w.phone.keyStore))!.stay).toEqual([{ device: w.tablet.pubkey, person: w.mum, cut }]);
          says['tablet'] = 'yes'; await w.ports.clock.advance(301_000); expect(await again(w)).toEqual({ status: 'done' });
        }
        expect(await readDeviceRemoval(w.phone.keyStore)).toBeNull(); expect(on(w, w.tablet.pubkey)).toBe('identity'); expect(current(w).ledger.identityCuts(w.tablet.pubkey, w.mum)).toEqual([cut]);
        expect(await tabletGets(w)).toEqual(NOTHING); expect(w.confirms).toHaveLength(1);
        expect(signer.removals()).toEqual(second === 'yes' ? ['laptop', 'tablet'] : ['laptop', 'tablet', 'tablet']);
      });
      it('of two such devices one is signed and the other refused: only the other is asked for again', async () => {
        const spare = newDeviceKey(insecureSeededRng('a third')), w = await world({ spare }), says: Record<string, Answer> = { spare: 'no' }, signer = answers(w, says, { [spare.pubkey]: 'spare' });
        const r = await w.lap.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(spare.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } }); expect(r.ok).toBe(true); await laptopRemovesTablet(w);
        expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' });
        expect([on(w, w.laptop.pubkey), on(w, w.tablet.pubkey), on(w, spare.pubkey)]).toEqual(['identity', 'identity', 'device']);
        says['spare'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(on(w, spare.pubkey)).toBe('identity');
        expect(signer.removals()).toEqual(['laptop', 'spare', 'spare', 'tablet']); expect(await tabletGets(w)).toEqual(NOTHING); expect(await rootDeliveries(w.phone.store, spare)).toEqual([]);
      });
      it('what was refused isn\'t asked for again while the first one\'s answer is still awaited', async () => {
        const w = await world(), says: Record<string, Answer> = { laptop: 'silent', tablet: 'no' }, signer = answers(w, says); await laptopRemovesTablet(w);
        expect(await removeLaptop(w)).toEqual({ status: 'waiting', cause: 'signer' });
        for (let run = 0; run < 2; run++) { await w.ports.clock.advance(301_000); expect(await again(w)).toEqual({ status: 'waiting', cause: 'signer' }); }
        expect(signer.removals()).toEqual(['laptop', 'laptop', 'laptop', 'tablet']); expect(on(w, w.tablet.pubkey)).toBe('device');
        says['laptop'] = 'yes'; await w.ports.clock.advance(301_000); expect(await again(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' }); expect(signer.removals().filter((x) => x === 'tablet')).toHaveLength(1);
        says['tablet'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(await tabletGets(w)).toEqual(NOTHING);
      });
      it.each(['confirmed', 'stay-saved', 'removal-saved', 'signed', 'root-stored', 'locked', 'configured', 'record'])('the app is closed after the step "%s": it stays removed all the way', async (step) => {
        const w = await world(), says: Record<string, Answer> = { tablet: 'no' }; answers(w, says); await laptopRemovesTablet(w);
        w.control.crashAt = `remove-device:${step}`; expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'setup-problem' }); expect(on(w, w.tablet.pubkey)).toBe('device');
        await reopened(w); expect(on(w, w.tablet.pubkey)).toBe('device'); expect(await again(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' });
        expect([on(w, w.laptop.pubkey), on(w, w.tablet.pubkey)]).toEqual(['identity', 'device']); await reopened(w);
        says['tablet'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(on(w, w.tablet.pubkey)).toBe('identity'); expect(await tabletGets(w)).toEqual(NOTHING); expect(w.confirms).toHaveLength(1);
      });
      it('where the removed device itself named the vault\'s newest root after its cut, the phone\'s own removal follows once the first one is signed', async () => {
        const w = await world(), says: Record<string, Answer> = { tablet: 'no' }, fp = rootFingerprint('e7'.repeat(32)); answers(w, says); await laptopRemovesTablet(w);
        expect((await movesTo(w, w.mum, fp)).ok).toBe(true); await w.phone.f.receive((await w.lap.store.events()).map((x) => JSON.parse(x.wire) as unknown));
        expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' });
        expect([on(w, w.laptop.pubkey), on(w, w.tablet.pubkey), own(w, w.tablet.pubkey)]).toEqual(['identity', 'device', [true]]);
        says['tablet'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(on(w, w.tablet.pubkey)).toBe('identity'); expect(await tabletGets(w)).toEqual(NOTHING);
      });
      it('a child\'s device that this person\'s identity can\'t sign for: the removal isn\'t finished before a batch covers this device\'s own', async () => {
        const w = await world({ noLink: [['sam', 'mum']] }), says: Record<string, Answer> = {}, sams = w.s.fx.devices.samPhone.pubkey, sam = w.s.fx.people.sam.pubkey, signer = answers(w, says, { [sams]: 'sams' });
        expect((await w.lap.f.save({ vaultOwner: sam, tierName: 'own', content: { type: 'device', item: deviceItemId(sams), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } })).ok).toBe(true); expect((await w.lap.f.requestBatch())?.state).toBe('signed');
        // The laptop's own last root of Mum's vault goes with its cut, so the identity's removal of the laptop comes first, and holds; no batch is signed meanwhile.
        expect((await movesTo(w, w.mum, rootFingerprint('e7'.repeat(32)))).ok).toBe(true); await w.phone.f.receive((await w.lap.store.events()).map((x) => JSON.parse(x.wire) as unknown)); expect(on(w, sams)).toBe('device'); says['4461'] = 'no';
        for (let run = 0; run < 2; run++) expect(await (run === 0 ? removeLaptop(w) : again(w))).toEqual({ status: 'refused', detail: 'removal-batch-refused' });
        expect([on(w, w.laptop.pubkey), own(w, sams, sam), (await readDeviceRemoval(w.phone.keyStore))!.stay.map((d) => d.device), removalNamedDevices(current(w).ledger).has(sams)]).toEqual(['identity', [false], [sams], true]);
        // A refused batch is asked for again only when the person asks (03 §3).
        delete says['4461']; expect((await w.phone.f.retryBatch())?.state).toBe('signed'); expect(await again(w)).toEqual({ status: 'done' }); expect([on(w, sams), own(w, sams, sam)]).toEqual(['device', [true]]); expect(signer.removals()).toEqual(['laptop']);
      });
      describe('where nothing can be saved in the vault just now', () => {
        /** A third device of Mum's named a newer root of her vault, which hasn't reached the phone yet. My Signet signs the laptop's removal and says no to the tablet's. */
        const unsaveable = async (o: { unheld?: true } = {}) => {
          const spare = newDeviceKey(insecureSeededRng('a third')), w = await world({ spare }), third = await w.device(spare, 'spare'), says: Record<string, Answer> = { tablet: 'no' }, signer = answers(w, says), root = 'e7'.repeat(32), vault = w.s.fx.vaults.mum; await laptopRemovesTablet(w);
          expect((await movesTo(w, w.mum, rootFingerprint(root), third)).ok).toBe(true); if (o.unheld) w.phone.f.holdBack = () => undefined; await w.phone.f.receive((await third.store.events()).map((x) => JSON.parse(x.wire) as unknown)); expect(await w.phone.f.save({ vaultOwner: w.mum, tierName: 'family', content: ENTRY(8) })).toMatchObject({ ok: false, reason: 'no-key' });
          expect(await removeLaptop(w)).toEqual({ status: 'waiting', cause: 'working' });
          expect([on(w, w.laptop.pubkey), on(w, w.tablet.pubkey), own(w, w.tablet.pubkey)], 'only what is kept with the yes says that it stays removed').toEqual(['identity', 'live', []]);
          return { w, says, signer, root, vault };
        };
        const named = (w: World) => removalNamedDevices(current(w).ledger).has(w.tablet.pubkey);
        /** What the phone makes ready for the tablet when it hands out keys and record versions. */
        const sends = async (w: World) => {
          const to = async () => (await w.phone.store.events()).filter((r) => r.kind === 1059 && (JSON.parse(r.wire) as { tags: string[][] }).tags.some((t) => t[1] === w.tablet.pubkey)).length, before = await to(), o = { expectedRecord: current(w).records.at(-1)!.eventId, signal: signal() };
          await w.phone.f.ensureRecordFanout(o); await w.phone.f.ensureFamilyEpochFanout(o); await w.phone.f.ensureChildEpochFanout(o); await w.phone.f.restageWithheldRerootLocks(); return await to() - before;
        };
        it('it is sent nothing, nobody is asked again by itself, and once the key is here the phone removes it itself', async () => {
          const { w, says, signer, root, vault } = await unsaveable(); expect([named(w), await sends(w)]).toEqual([true, 0]);
          for (let run = 0; run < 2; run++) expect(await again(w)).toEqual({ status: 'waiting', cause: 'working' });
          expect(signer.removals()).toEqual(['laptop', 'tablet']);
          await storeRoot(w.phone.keyStore, vault.vaultId, root); await reopened(w); expect(await again(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' });
          expect([on(w, w.tablet.pubkey), own(w, w.tablet.pubkey), named(w), await sends(w)]).toEqual(['device', [true], true, 0]);
          says['tablet'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(on(w, w.tablet.pubkey)).toBe('identity'); expect(await tabletGets(w)).toEqual(NOTHING);
        });
        it('and the progress can\'t be read any more: what the removed device had done says that it stays removed', async () => {
          const { w } = await unsaveable(); await w.phone.keyStore.put(DEVICE_REMOVAL_NAME, new TextEncoder().encode('{')); await reopened(w);
          expect(await again(w)).toEqual({ status: 'waiting', cause: 'working' }); expect(own(w, w.tablet.pubkey)).toEqual([]);
          expect([(await readDeviceRemoval(w.phone.keyStore))?.stay.map((d) => d.device), named(w), await sends(w)]).toEqual([[w.tablet.pubkey], true, 0]);
        });
        it('the other vaults\' new roots aren\'t made for it either, by what the removal itself kept', async () => {
          const { w } = await unsaveable({ unheld: true }); expect(named(w), 'nothing else keeps it out here').toBe(false);
          expect((await readDeviceRemoval(w.phone.keyStore))!.vaults.filter((v) => v.locked && v.configured), 'the children\'s vaults have theirs').toHaveLength(2); expect(await rootDeliveries(w.phone.store, w.tablet)).toEqual([]);
        });
        it('a press asks for it again while the vault still waits', async () => {
          const { w, says, signer } = await unsaveable(); const { askedAgain } = await import('./device-removal'); says['tablet'] = 'yes'; askedAgain(w.laptop.pubkey);
          expect(await again(w)).toEqual({ status: 'waiting', cause: 'working' }); expect(signer.removals()).toEqual(['laptop', 'tablet', 'tablet']); expect(on(w, w.tablet.pubkey)).toBe('identity');
        });
        it('it hides nothing the tablet wrote and takes back no key; and once the removal is over without it, it counts again, and that is known', async () => {
          const { w } = await unsaveable(), { countsAgain } = await import('./removal-signature'), wrote = () => [...current(w).model.items.values()].some((x) => x.item === ENTRY(2).item), roots = async () => Promise.all(['mum', 'sam', 'ada'].map((n) => w.phone.f.holdsRoot(w.s.fx.vaults[n as 'mum'].vaultId, rootFingerprint(w.s.fx.vaults[n as 'mum'].root))));
          const late = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'private', content: ENTRY(7) }); expect(late.ok).toBe(true); await w.phone.f.receive((await w.tab.store.events()).map((x) => JSON.parse(x.wire) as unknown));
          expect([wrote(), [...current(w).model.items.values()].some((x) => x.item === ENTRY(7).item), await roots(), removedHere(current(w).ledger, w.tablet.pubkey), named(w)]).toEqual([true, true, [true, true, true], false, true]);
          // Another of Mum's devices removes the phone meanwhile, so the phone's removal of the laptop stops for good.
          const cut = currentCut(w.tab.f.snapshot()!, w.phoneKey.pubkey, w.mum), r = await w.tab.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(w.phoneKey.pubkey), op: 'edit', set: { removal: { cut, by: 'device' } } } }); expect(r.ok).toBe(true);
          expect((await w.tab.f.requestBatch())?.state).toBe('signed'); await w.phone.f.receive((await w.tab.store.events()).map((x) => JSON.parse(x.wire) as unknown));
          expect(await again(w)).toEqual({ status: 'refused', detail: 'remover-removed' }); expect(await readDeviceRemoval(w.phone.keyStore)).toBeNull();
          expect([named(w), on(w, w.tablet.pubkey), countsAgain(current(w), w.tablet.pubkey), countsAgain(current(w), w.laptop.pubkey), countsAgain(current(w), w.phoneKey.pubkey)]).toEqual([false, 'live', true, false, false]);
        });
      });
      describe('where the progress of the removal can\'t be read any more', () => {
        const held = (w: World) => [...current(w).ledger.heldBack ?? []], unread = { status: 'refused', detail: 'removal-unread' };
        /** What is left of the progress: none of it, all but the list of what stays removed, or that list and which device it was. */
        const spoil = async (w: World, left: 'nothing' | 'no list' | 'the list') => {
          const { stay, ...rest } = (await readDeviceRemoval(w.phone.keyStore))!;
          if (left === 'nothing') await w.phone.keyStore.put(DEVICE_REMOVAL_NAME, new TextEncoder().encode('{"v":1,'));
          else await writeSealedJson(w.phone.keyStore, DEVICE_REMOVAL_NAME, left === 'no list' ? { ...rest, stay: [stay[0]!.device] } : { v: 1, device: rest.device, confirmed: true, vaults: 'none', stay });
          await expect(readDeviceRemoval(w.phone.keyStore)).rejects.toThrow();
        };
        it.each([['nothing', unread], ['no list', { status: 'done' }], ['the list', { status: 'done' }]] as const)('left of it: %s; the removal goes on, and what stays removed is known again', async (left, end) => {
          const w = await world(), says: Record<string, Answer> = { tablet: 'no' }, signer = answers(w, says); await laptopRemovesTablet(w);
          expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' }); const { stay } = (await readDeviceRemoval(w.phone.keyStore))!; expect(stay).toHaveLength(1);
          await spoil(w, left); await reopened(w); expect(await again(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' });
          expect((await readDeviceRemoval(w.phone.keyStore))).toMatchObject({ device: w.laptop.pubkey, stay }); expect([held(w), on(w, w.laptop.pubkey), on(w, w.tablet.pubkey)]).toEqual([[w.tablet.pubkey], 'identity', 'device']);
          says['tablet'] = 'yes'; expect(await again(w)).toEqual(end); expect(on(w, w.tablet.pubkey)).toBe('identity'); expect([await readDeviceRemoval(w.phone.keyStore), held(w)]).toEqual([null, []]);
          expect(await tabletGets(w)).toEqual(NOTHING); expect(w.confirms).toHaveLength(1); expect(signer.removals()).toEqual(['laptop', 'tablet', 'tablet', 'tablet']);
        });
        it('before the first one\'s removal is in a batch: it goes on from this device\'s own', async () => {
          const w = await world(), says: Record<string, Answer> = { tablet: 'no' }; answers(w, says); await laptopRemovesTablet(w);
          w.control.crashAt = 'remove-device:removal-saved'; expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'setup-problem' }); expect(own(w, w.laptop.pubkey)).toEqual([false]);
          await spoil(w, 'nothing'); expect(await again(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' }); expect([on(w, w.laptop.pubkey), on(w, w.tablet.pubkey), held(w)]).toEqual(['identity', 'device', [w.tablet.pubkey]]);
        });
        it('no other removal can be started over it, nor can it be called off', async () => {
          const w = await world(); answers(w, { tablet: 'no' }); await laptopRemovesTablet(w); await removeLaptop(w); await spoil(w, 'nothing');
          expect(await beginRemoveDevice(w.phone.host, w.tablet.pubkey)).toEqual({ ok: false, reason: 'running' }); expect(await cancelRemoveDevice(w.phone.host)).toBe(false); await expect(readDeviceRemoval(w.phone.keyStore)).rejects.toThrow();
        });
        it('the list has only what this device, or one removed here, had removed and nobody has confirmed: not what lies past a cut, what only removed itself, or what would unbind this device', async () => {
          const spare = newDeviceKey(insecureSeededRng('a third')), w = await world({ spare }), me = w.phoneKey.pubkey, says: Record<string, Answer> = { tablet: 'no' }; answers(w, says); await laptopRemovesTablet(w); const { stayingAgain } = await import('./device-removal');
          expect(stayingAgain(current(w), me, w.mum), 'while the one that removed it counts, its removal holds').toEqual([]);
          // Past its last batch the laptop removes one more.
          expect((await w.lap.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(spare.pubkey), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } })).ok).toBe(true);
          const held = (await w.lap.store.events()).map((x) => JSON.parse(x.wire) as unknown);
          expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' }); await w.phone.f.receive(held);
          expect(stayingAgain(current(w), me, w.mum).map((d) => d.device)).toEqual([w.tablet.pubkey]);
          expect(stayingAgain(current(w), w.tablet.pubkey, w.mum), 'never the device that asks').toEqual([]);
          // The phone set the tablet up, so a removal of it from the very start by the tablet would leave the tablet bound to nobody.
          expect((await w.tab.f.save({ vaultOwner: w.mum, tierName: 'family', content: { type: 'device', item: deviceItemId(me), op: 'edit', set: { removal: { cut: '0', by: 'device' } } } })).ok).toBe(true); expect(stayingAgain(w.tab.f.snapshot()!, w.tablet.pubkey, w.mum)).toEqual([]);
          says['tablet'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(stayingAgain(current(w), me, w.mum)).toEqual([]);
        });
      });
      it('from the row of a removal that an earlier version finished: refused, it stays removed and unfinished; signed, no key changes', async () => {
        const w = await world(), says: Record<string, Answer> = { laptop: 'no', tablet: 'no' }, signer = answers(w, says); await laptopRemovesTablet(w);
        await removedByEarlierVersion(w);
        expect(unsignedForGood(current(w), w.mum, w.laptop.pubkey)).toBe(true); const roots = JSON.stringify(current(w).records.at(-1)!.vaults), batches = () => signer.asked.filter((x) => x === '4461').length, had = batches();
        says['laptop'] = 'yes'; expect(await removeLaptop(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' }); expect([on(w, w.laptop.pubkey), on(w, w.tablet.pubkey)]).toEqual(['identity', 'device']); expect(batches() - had).toBe(1);
        says['tablet'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(on(w, w.tablet.pubkey)).toBe('identity'); expect(JSON.stringify(current(w).records.at(-1)!.vaults)).toBe(roots); expect(signer.removals()).toEqual(['laptop', 'tablet', 'tablet']);
      });
      it('from such a row, refused while the first one\'s answer is still awaited: a press asks for it again once that is there', async () => {
        const w = await world(), says: Record<string, Answer> = { laptop: 'silent', tablet: 'no' }, signer = answers(w, says); await laptopRemovesTablet(w);
        await removedByEarlierVersion(w);
        expect(await removeLaptop(w)).toEqual({ status: 'waiting', cause: 'signer' });
        says['laptop'] = 'yes'; await w.ports.clock.advance(301_000); expect(await again(w)).toEqual({ status: 'refused', detail: 'stay-not-signed' }); expect(signer.removals()).toEqual(['laptop', 'laptop', 'tablet']);
        says['tablet'] = 'yes'; expect(await again(w)).toEqual({ status: 'done' }); expect(on(w, w.tablet.pubkey)).toBe('identity'); expect(signer.removals()).toEqual(['laptop', 'laptop', 'tablet', 'tablet']);
      });
    });
    it('nothing else is saved under a named epoch', async () => {
      const w = await world(), epochId = readFactHeader(w.laptopOld.content).epochId;
      expect(await w.phone.f.save({ vaultOwner: w.mum, tierName: 'family', epochId, content: ENTRY(9) })).toEqual({ ok: false, reason: 'refused', detail: 'named-epoch' });
    });
  });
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
  async function rerootByDad(o: { unlisted?: boolean } = {}) {
    const w = await world({ who: 'dad', ...o });
    expect(await removeLaptop(w)).toEqual({ status: 'done' });
    const mum = await w.device(w.s.fx.devices.mumPhone, 'mum-phone', 'mum');
    await mum.f.receive(await w.phoneEvents());
    const addressed = (await w.phone.store.events()).filter((r) => r.kind === 1059 && verifySignedEvent(parseWire(r.wire))!.tags[0]![1] === w.s.fx.people.mum.pubkey).map((r) => r.wire);
    return { w, mum, addressed };
  }
  /** Opens each wrap through Mum's signer and routes it, as the identity inbox does; the root hello hook lists the root as the runtime's does. */
  async function inbox(mum: Awaited<ReturnType<typeof rerootByDad>>['mum'], wires: readonly string[], ports: World['ports'], declined: ReadonlySet<string> = new Set()) {
    const routes: string[] = [];
    for (const wire of wires) {
      const opened = await mum.f.openIdentityWrap(wire);
      if (opened.kind !== 'opened') { routes.push(opened.kind); continue; }
      const route = await routeIdentityWrap(mum.f, opened.token, signal(), {
        declined: (device) => declined.has(device),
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

  it('the root hellos of a phone the record doesn\'t list yet sign nothing and stay, after a no to it too; after a yes they are done', async () => {
    const { w, mum, addressed } = await rerootByDad({ unlisted: true }), phone = w.phone.key.pubkey;
    const version = (): number => mum.f.snapshot()!.records.at(-1)!.version, before = version();
    const hellos = async (declined: ReadonlySet<string> = new Set()): Promise<string[]> => (await inbox(mum, addressed, w.ports, declined)).filter((r) => r.startsWith('root-hello'));
    for (let n = 0; n < 2; n++) expect(await hellos()).toEqual(Array(3).fill('root-hello:retry:root-hello'));
    expect(version()).toBe(before);
    // After a no they are laid aside (identity-inbox.test.ts), still there for a later yes.
    expect(await hellos(new Set([phone]))).toEqual(Array(3).fill('root-hello:retry:root-hello'));
    expect(version()).toBe(before);
    // The yes: the record lists the phone, and what it asked for goes on by itself.
    expect(await runListDevices(mum.host, { ...w.ports, confirm: async () => true } as never, signal(), new Set())).toEqual({ status: 'done' });
    expect(mum.f.snapshot()!.records.at(-1)!.devices[w.s.fx.people.dad.pubkey]).toContain(phone);
    const listed = version();
    await hellos();
    expect(await hellos()).toEqual(Array(3).fill('root-hello:done:root-hello'));
    expect(version()).toBe(listed + 3);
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

describe('a root another parent\'s phone names meanwhile (04 §6 step 7, 06 §6)', () => {
  const ROOT = 'e7'.repeat(32), THEIRS = rootFingerprint(ROOT);
  const wires = async (d: { store: Store }): Promise<unknown[]> => (await d.store.events()).map((r) => JSON.parse(r.wire) as unknown);
  const samOf = (w: World, f: Fathom) => f.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === w.s.fx.vaults.sam.vaultId)!;
  /** Sam's current root on this phone, its number, and the device that named it. */
  const current = (w: World, f = w.phone.host.fathom()) => {
    const snap = f.snapshot()!, entry = samOf(w, f), fp = currentRootOf(snap, entry), by = rootNamed(snap, entry.pubkey, entry.vaultId, fp);
    return { fp, n: (by?.content.set?.['roots'] as Record<string, { n: number }> | undefined)?.[fp]?.n, by: by?.author };
  };
  /** Dad's phone removes his laptop. Mum's phone knows nothing of it: it has written a good deal since, so what it says last wins, and it names root `n` of Sam's vault. */
  async function unaware(n: number, spare?: DeviceKey) {
    const w = await world({ who: 'dad', ...(spare ? { spare } : {}) }), mum = await w.device(w.s.fx.devices.mumPhone, 'mum phone', 'mum');
    for (let i = 0; i < 40; i++) expect((await mum.f.save({ vaultOwner: w.s.fx.people.mum.pubkey, tierName: 'private', content: ENTRY(100 + i) })).ok).toBe(true);
    expect((await mum.f.saveMany([successorConfig(mum.f.snapshot()!, samOf(w, mum.f), THEIRS, n, '2026-01-01T00:00:00.000Z').req])).ok).toBe(true);
    expect((await mum.f.requestBatch())?.state).toBe('signed');
    return { w, mum };
  }
  /** One run of the removal; `events` come in once all its roots are named and told of, just before it looks whether it is done. */
  async function runs(w: World, events: readonly unknown[]) {
    const f = w.phone.host.fathom(); let told = false, came = false;
    w.phone.host.fathom = () => ({ ...f, requestBatch: async () => { if (told && !came) { came = true; await f.receive([...events]); } return f.requestBatch(); } });
    const out = await runRemoveDevice(w.phone.host, { ...w.ports, keysWaiting: () => { told = true; } }, signal());
    w.phone.host.fathom = () => f; expect(came).toBe(true);
    return out;
  }
  /** Mum's root gets here, as its lock does, and the phone is opened again. */
  const getsTheRoot = async (w: World) => { await storeRoot(w.phone.keyStore, w.s.fx.vaults.sam.vaultId, ROOT); const f = await w.phone.reopen(); w.phone.host.fathom = () => f; };
  const made = (w: World) => [...w.phone.host.fathom().snapshot()!.ledger.facts.values()].filter((f) => f.author === w.phoneKey.pubkey && f.content.type === 'vault.config' && f.content.item === w.s.fx.vaults.sam.vaultId && f.content.set?.['roots'] !== undefined).length;
  const steps = async (w: World) => (await readDeviceRemoval(w.phone.keyStore))?.vaults.map((v) => [v.vaultId === w.s.fx.vaults.sam.vaultId ? 'sam' : 'other', v.fp !== null && v.configured]).sort();

  it('with the same number, before the removal ends: it isn\'t done, and makes the next one for that vault alone', async () => {
    const { w, mum } = await unaware(2); expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    const out = await runs(w, await wires(mum));
    expect(current(w)).toEqual({ fp: THEIRS, n: 2, by: mum.key.pubkey }); // of the two, hers is the one that counts
    expect([out, await steps(w)]).toEqual([{ status: 'waiting', cause: 'working' }, [['other', true], ['other', true], ['sam', false]]]);
    await getsTheRoot(w);
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' });
    expect(current(w)).toEqual({ fp: expect.any(String), n: 3, by: w.phoneKey.pubkey }); expect(current(w).fp).not.toBe(THEIRS); expect(w.confirms).toHaveLength(1);
  });
  it('with a higher number, by a phone that was removed since: the one made here stands, and no other is made', async () => {
    const spare = newDeviceKey(insecureSeededRng('mum spare')), { w, mum } = await unaware(3, spare), other = await w.device(spare, 'mum spare', 'mum');
    await other.f.receive(await wires(mum));
    const gone = { device: mum.key.pubkey, person: w.s.fx.people.mum.pubkey }; expect((await other.f.confirmRemovals([{ ...gone, cut: currentCut(other.f.snapshot()!, gone.device, gone.person) }])).ok).toBe(true);
    expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    expect(await runs(w, [...await wires(mum), ...await wires(other)])).toEqual({ status: 'done' });
    expect(w.phone.host.fathom().snapshot()!.ledger.devices.get(gone.device)?.cut).not.toBeNull();
    expect([current(w), made(w), lostRoots(w.phone.f.snapshot()!, w.mum, w.phoneKey.pubkey)]).toEqual([{ fp: expect.any(String), n: 2, by: w.phoneKey.pubkey }, 1, null]); expect(current(w).fp).not.toBe(THEIRS);
  });
  it('with a higher number, by a phone in use: that one stands, and no other is made', async () => {
    const { w, mum } = await unaware(3); expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    expect(await runs(w, await wires(mum))).toEqual({ status: 'done' });
    expect([current(w), made(w), await readDeviceRemoval(w.phone.keyStore)]).toEqual([{ fp: THEIRS, n: 3, by: mum.key.pubkey }, 1, null]);
  });
  it('before Mum\'s identity has been told of the new roots: the removal goes on by itself', async () => {
    const { w, mum } = await unaware(2), events = await wires(mum); let named = 0; expect(await beginRemoveDevice(w.phone.host, w.laptop.pubkey)).toEqual({ ok: true });
    const out = await runRemoveDevice(w.phone.host, { ...w.ports, checkpoint: async (at: string) => { if (at === 'remove-device:configured' && ++named === 3) await w.phone.f.receive([...events]); } }, signal());
    expect(current(w)).toMatchObject({ fp: THEIRS }); expect(out).toEqual({ status: 'waiting', cause: 'working' });
    await getsTheRoot(w);
    expect(await runRemoveDevice(w.phone.host, w.ports, signal())).toEqual({ status: 'done' }); expect(current(w)).toMatchObject({ n: 3, by: w.phoneKey.pubkey });
  });
  it('after the removal is done: the vault it lost is known from the facts alone; one with a higher number by a phone in use is not a loss', async () => {
    for (const n of [2, 3]) {
      const { w, mum } = await unaware(n), lost = () => lostRoots(w.phone.f.snapshot()!, w.mum, w.phoneKey.pubkey);
      expect(await removeLaptop(w)).toEqual({ status: 'done' }); expect([lost(), await readDeviceRemoval(w.phone.keyStore)]).toEqual([null, null]);
      await w.phone.f.receive(await wires(mum)); expect(current(w)).toMatchObject({ fp: THEIRS, n });
      if (n === 3) expect(lost()).toBeNull(); else expect(lost()).toMatchObject({ device: w.laptop.pubkey, vaults: [{ vaultId: w.s.fx.vaults.sam.vaultId, fp: null }] });
    }
  });
});

describe('new roots nobody asked for, some of them still waiting (04 §6)', () => {
  it.each([['a later root of the other parent\'s in the record is no reason for another version of it', 3], ['one of the other parent\'s with the same number, which the record has: ours is made again above it, though another vault still waits', 2]] as const)('%s', async (_name, number) => {
    const w = await world(), f = w.phone.host.fathom(), dad = await w.device(w.s.fx.devices.dadPhone, 'dad phone', 'dad'), { mum, sam, ada } = w.s.fx.vaults;
    const entry = (d: Fathom, vaultId: string) => d.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === vaultId)!;
    const names = async (vaultId: string, root: string, n: number) => {
      expect((await dad.f.saveMany([successorConfig(dad.f.snapshot()!, entry(dad.f, vaultId), rootFingerprint(root), n, '2026-01-01T00:00:00.000Z').req])).ok).toBe(true);
      expect((await dad.f.requestBatch())?.state).toBe('signed');
      await f.receive(await wires(dad));
    };
    const signed = () => w.phone.signer.requests.filter((r) => r.kind === 4464).length, versions = () => f.snapshot()!.records.length;
    // Ada's next root waits: Dad's phone has named one that isn't here.
    await names(ada.vaultId, 'e8'.repeat(32), 2);
    await writeSealedJson(w.phone.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: w.laptop.pubkey, confirmed: true, vaults: [mum, sam, ada].map((v) => ({ vaultId: v.vaultId, owner: v.owner, fp: null, n: 0, locked: false, configured: false, hello: false })), record: null, stay: [], sentFirst: true });
    w.phone.host.fathom = () => ({ ...f, rerootLocksSent: async () => true }); // the servers have every lock
    const run = () => runRemoveDevice(w.phone.host, w.ports, signal());
    for (let i = 0; i < 2; i++) expect((await run()).status).toBe('waiting'); // made and locked, then named
    expect((await readDeviceRemoval(w.phone.keyStore))!.vaults.map((v) => [v.configured, v.n])).toEqual([[true, 2], [true, 2], [false, 0]]);
    // Then Dad's phone, which knows nothing of that, names a later one for Sam's, and the record lists it. It has written a good deal since, so what it says last wins.
    for (let i = 0; i < 40; i++) expect((await dad.f.save({ vaultOwner: w.s.fx.people.dad.pubkey, tierName: 'private', content: ENTRY(100 + i) })).ok).toBe(true);
    const theirs = rootFingerprint('e7'.repeat(32));
    await names(sam.vaultId, 'e7'.repeat(32), number);
    const snap = f.snapshot()!, next = nextRecord(latestRecordEvent(snap), { vaults: snap.records.at(-1)!.vaults.map((v) => (v.vaultId === sam.vaultId ? { ...v, rootFp: theirs, rootN: number } : v)) });
    expect((await f.save(familyFact(await signRecord(w.phone.signer, next, w.ports.clock.nowSeconds())))).ok).toBe(true);
    expect(entry(f, sam.vaultId)).toMatchObject({ rootFp: theirs, rootN: number });
    const ours = (await readDeviceRemoval(w.phone.keyStore))!.vaults[1]!.fp;
    const before = [signed(), versions()];
    for (let i = 0; i < 2; i++) expect((await run()).status).toBe('waiting');
    const step = (await readDeviceRemoval(w.phone.keyStore))!.vaults[1]!;
    if (number === 3) { expect([signed(), versions()]).toEqual(before); expect(step).toMatchObject({ fp: ours, n: 2 }); return; }
    // Dropped at once; the next one is made on his, once that is here.
    expect(step).toMatchObject({ fp: null, configured: false }); await storeRoot(w.phone.keyStore, sam.vaultId, 'e7'.repeat(32)); await f.receive(await wires(dad));
    for (let i = 0; i < 2; i++) expect((await run()).status).toBe('waiting');
    const again = (await readDeviceRemoval(w.phone.keyStore))!.vaults[1]!; expect(again.fp).not.toBe(ours); expect(again).toMatchObject({ n: 3, configured: true }); expect(entry(f, sam.vaultId)).toMatchObject({ rootFp: again.fp, rootN: 3 });
  });

  it('while one vault waits and the managing guardian hasn\'t listed another\'s new root, a batch is asked for what was written, and not again and again for the batch before it', async () => {
    const w = await world({ who: 'dad' }), f = w.phone.host.fathom(), { dad, sam, ada } = w.s.fx.vaults, mum = await w.device(w.s.fx.devices.mumPhone, 'mum phone', 'mum');
    const entry = mum.f.snapshot()!.records.at(-1)!.vaults.find((v) => v.vaultId === ada.vaultId)!;
    expect((await mum.f.saveMany([successorConfig(mum.f.snapshot()!, entry, rootFingerprint('e8'.repeat(32)), 2, '2026-01-01T00:00:00.000Z').req])).ok).toBe(true);
    expect((await mum.f.requestBatch())?.state).toBe('signed'); await f.receive(await wires(mum)); // a root of Ada's that isn't here: hers waits
    await writeSealedJson(w.phone.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: w.laptop.pubkey, confirmed: true, vaults: [dad, sam, ada].map((v) => ({ vaultId: v.vaultId, owner: v.owner, fp: null, n: 0, locked: false, configured: false, hello: false })), record: null, stay: [], sentFirst: true });
    w.phone.host.fathom = () => ({ ...f, rerootLocksSent: async () => true });
    const run = () => runRemoveDevice(w.phone.host, w.ports, signal()), batches = () => f.snapshot()!.ledger.chainFor(w.s.fx.devices.dadPhone.pubkey, dad.owner).length;
    for (let i = 0; i < 3; i++) expect((await run()).status).toBe('waiting');
    expect((await readDeviceRemoval(w.phone.keyStore))!.vaults.map((v) => [v.configured, v.hello])).toEqual([[true, true], [true, true], [false, false]]);
    const before = batches(); expect(before).toBeGreaterThan(0); for (let i = 0; i < 3; i++) expect((await run()).status).toBe('waiting'); expect(batches()).toBe(before);
    expect((await f.save({ vaultOwner: dad.owner, tierName: 'private', content: ENTRY(200) })).ok).toBe(true); for (let i = 0; i < 2; i++) await run(); expect(batches()).toBe(before + 1);
  });

  it('waitsUnnamed: some not named yet, and those that are have been told', () => {
    const open: RerootStep = { vaultId: 'ab'.repeat(16), owner: 'cd'.repeat(32), fp: null, n: 0, locked: false, configured: false, hello: false };
    const named: RerootStep = { ...open, vaultId: '12'.repeat(16), fp: 'ef'.repeat(32), n: 2, locked: true, configured: true };
    const progress = (...vaults: RerootStep[]): DeviceRemovalProgress => ({ v: 1, device: 'a1'.repeat(32), confirmed: true, vaults, record: null, stay: [], sentFirst: true });
    const record = (rootN: number, rootFp = named.fp!) => ({ records: [{ vaults: [{ vaultId: named.vaultId, rootFp, rootN }] }] }) as unknown as Parameters<typeof waitsUnnamed>[1];
    expect(waitsUnnamed(progress(open), null)).toBe(true);
    expect(waitsUnnamed(progress({ ...named, hello: true }, open), record(1))).toBe(true);
    expect(waitsUnnamed(progress(named, open), record(2))).toBe(true);
    expect(waitsUnnamed(progress(named, open), record(3, '34'.repeat(32)))).toBe(true); // a later root, not ours
    expect(waitsUnnamed(progress(named, open), record(1))).toBe(false);
    expect(waitsUnnamed(progress({ ...named, hello: true }), record(2))).toBe(false);
    const { sentFirst: _, ...asked } = progress(open);
    expect(waitsUnnamed(asked, null)).toBe(false);
    expect(waitsUnnamed(null, null)).toBe(false);
  });
});
