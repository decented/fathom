import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, fromHex, fromUtf8, HEX32, HEX64, toHex } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import type { OpenResult } from '../events/seal';
import { isPlainObject } from '../facts/content';
import { epochSetName, parseEpochSet } from '../keys/epoch-set';
import type { KeyRing } from '../keys/keyring';
import { loadRing } from '../keys/ring-load';
import { firstEpoch, parseVaultConfig, tierNameOf } from '../keys/ring-metadata';
import { parseEpochId, tierKey } from '../keys/vault';
import { configsKey, foldedConfigs } from '../keys/vault-configs';
import { removalNamedDevices, removedHere } from '../bindings/signer-only';
import type { Ledger } from '../model/ledger';
import { buildModel } from '../model/model';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { KeyStore } from '../ports';
import type { DeletedRow, Store } from '../store/store';
import { inspectEpochHeld } from './device-epoch-held';
import { EpochProtectedReads, freshEpochBaseline, type EpochBaseline, type EpochKeyPrimitives } from './device-epoch-state';
import { captureDeviceSetupRootPlan, type DeviceSetupRootVaultPlan } from './device-setup-root-plan';
import { rootsOnlyRead } from '../keys/roots-read';
import { closeDeviceSetupHistory } from './device-setup-history-closure';
import { DEVICE_SETUP_SOURCE_HISTORY_WORK, DeviceSetupHistoryWork } from './device-setup-config-claims';
import type { DeviceSetupReads } from './device-setup-store';
import { EPOCHS_KNOWN_MAX } from './epoch-choice';
import { captureEpochConfig, captureSourceEpochMetadata } from './epoch-fanout-metadata';
import { buildEpochTrialLedger, liveEpochBinding } from './epoch-trial';
import { assertRecordSender, wireDigest } from './record-wrap';

export class DeviceSetupSourceProofError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large' | 'sender-not-bound' | 'not-member' | 'no-root' | 'key-conflict' | 'state-not-ready',
    /** A device that is removed here, or going to be, and that the new device would take for live (02 §3). */ readonly removed?: string) { super(reason); }
}
function fail(reason: DeviceSetupSourceProofError['reason']): never { throw new DeviceSetupSourceProofError(reason); }
function byteLength(value: Uint8Array): number {
  return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
}
export interface DeviceSetupSourceRoot { readonly vault: string; readonly fp: string; readonly bytes: Uint8Array }
export interface DeviceSetupSourceProof {
  readonly head: string; readonly binding: string;
  /** Judged with everything that is here and all keys. Every refusal goes by this one, never by what the new device can prove (02 §3). */
  readonly ledger: Ledger;
  /** The facts the packet leaves out: the new device couldn't tell whose they are. */
  readonly leftOut: ReadonlySet<string>;
  /** The vaults whose settings the new device couldn't work out from the packet. Never one unless the caller asked for them (`unwritten`). */
  readonly unproved: readonly string[];
  readonly plans: readonly DeviceSetupRootVaultPlan[]; readonly roots: readonly DeviceSetupSourceRoot[];
  readonly digest: string; readonly baseline: EpochBaseline; readonly barriers: readonly DeletedRow[];
  readonly occupiedItems: readonly string[];
}

/** Admit the actual source before any protected provider or durable setup maintenance. */
export function assertDeviceSetupSourceAdmission(args: { snapshot: Snapshot; person: string; device: DeviceKey; check(): void }) {
  const { snapshot, person, device, check: current } = args;
  current(); assertRecordSender(device); current();
  const record = snapshot.ledger.record;
  if (record.storage.mode !== 2) fail('state-not-ready');
  const identities = new Set<string>(); let members = 0;
  for (const list of [record.guardians, record.children]) for (const member of list) {
    current(); if (++members > 16384) fail('scope-too-large');
    if (identities.has(member.pubkey) || member.pubkey === device.pubkey) fail('invalid-local-state'); identities.add(member.pubkey);
  }
  if (!record.guardians.some(member => member.pubkey === person)) fail('not-member');
  const source = liveEpochBinding(snapshot.ledger, device.pubkey, person); if (!source) fail('sender-not-bound');
  current(); return source;
}

/** Fresh source proof, under an actual caller-owned writer reservation. No root is disclosed or persisted here.
 * Private historical knowledge is used only in this trial; ordinary loading and durable credit are unchanged. */
export async function proveDeviceSetupSource(args: {
  snapshot: Snapshot; person: string; device: DeviceKey; actual: KeyRing; keyStore: KeyStore;
  keyPrimitives: EpochKeyPrimitives; rawStore: Store; reads: DeviceSetupReads; scope: OpeningScope;
  /** Only to find out, before a code is asked for, which settings have to be written once more (02 §3): those that differ are named (`unproved`) instead of refused, and all else is judged as if they had been. */
  unwritten?: boolean;
  /** Scope/session authority only; this proof checks its shared meter after its error latch. */
  check(): void;
}): Promise<DeviceSetupSourceProof> {
  const { snapshot, person, device, reads, scope, actual, rawStore } = args;
  let failed = false, failure: unknown;
  const current = (): void => { scope.check(); args.check(); if (failed) throw failure; reads.check(); };
  const refused = (error: unknown): never => { if (!failed) { failed = true; failure = error; } throw failure; };
  const source = assertDeviceSetupSourceAdmission({ snapshot, person, device, check: current }), record = snapshot.ledger.record;
  let plans = captureDeviceSetupRootPlan(snapshot, person, current);
  const own = plans.find(plan => plan.owner === person); if (!own) fail('invalid-local-state');
  // Own configuration data before the first actual provider callback.
  const configs = new Map<string, unknown>();
  for (const [vault, config] of foldedConfigs(snapshot)) configs.set(vault, captureEpochConfig(config, current));
  const keys: KeyStore = {
    get: name => {
      try {
        return reads.acquire(async () => {
          let raw: Uint8Array | null = null, owned: Uint8Array | null = null;
          try {
            const get = args.keyStore.get; current(); const value: unknown = await get.call(args.keyStore, name);
            if (value instanceof Uint8Array) raw = value;
            current(); if (value !== null && raw === null) fail('invalid-local-state');
            if (!raw) { reads.charge(0); return null; }
            const length = byteLength(raw); reads.charge(length);
            if ((name.startsWith('epoch:') || name.startsWith('root:')) && length !== 32) fail('invalid-local-state');
            // Allocate only the admitted intrinsic length. Typed-array set bypasses provider
            // length/iterator/slice methods and refuses a source grown beyond this fixed copy.
            owned = new Uint8Array(length); Uint8Array.prototype.set.call(owned, raw); current();
            if (byteLength(raw) !== length || byteLength(owned) !== length) fail('invalid-local-state');
            Uint8Array.prototype.fill.call(raw, 0); raw = null;
            const result = owned; owned = null; return result;
          } finally {
            try { if (raw) Uint8Array.prototype.fill.call(raw, 0); }
            finally { if (owned) Uint8Array.prototype.fill.call(owned, 0); }
          }
        }, ownedScope, value => { if (value) Uint8Array.prototype.fill.call(value, 0); }).catch(refused);
      }
      catch (error) { return refused(error); }
    },
    put: async () => fail('invalid-local-state'), delete: async () => fail('invalid-local-state'),
  };
  // Logical cancellation stops dispatch; cleanup waits for the actual loader/read promises.
  const ownedScope = new OpeningScope(), protectedReads = new EpochProtectedReads(keys, ownedScope, current);
  let complete = false;
  try {
    const rows = await reads.read(() => { const read = rawStore.readAll; current(); return read.call(rawStore); }); current();
    const held = inspectEpochHeld(rows, current);
    const rawBarriers = await reads.read(() => { const read = rawStore.deletedRows; current(); return read.call(rawStore); }); current();
    if (!Array.isArray(rawBarriers) || rawBarriers.length > 16384) fail('scope-too-large');
    const barriers: DeletedRow[] = [], barrierCount = rawBarriers.length;
    for (let index = 0; index < barrierCount; index++) {
      const { id, type, author, c, l, cause, at } = rawBarriers[index]!; current(); barriers.push({ id, type, author, c, l, cause, at });
    }
    if (rawBarriers.length !== barrierCount) fail('state-not-ready');
    // This cold module owns the actual loader promise. The ordinary facade's cancellable wait is
    // intentionally not a physical drain for work after its final protected read.
    const keyPrimitives: EpochKeyPrimitives = { ...args.keyPrimitives, loadKeyRing: input => loadRing({ ...input, signal: undefined }, ownedScope,
      { ...args.keyPrimitives, sha256, equalBytes, fromHex, HEX32, HEX64, toHex, parseEpochId, tierKey, isPlainObject }) };
    const baseline = await freshEpochBaseline({ reads: protectedReads, keyPrimitives, actual,
      record, records: snapshot.records, vaultConfigs: configs, person, scope: ownedScope }); current();
    // Signatures already checked in this step are not checked again (05 §4), here or in the closure below; what this trial opens is its own.
    const caches = { verify: reads.verified, open: new Map<string, OpenResult>() }; ownedScope.defer(() => { caches.open.clear(); });
    let ledger: Ledger;
    try { ledger = buildEpochTrialLedger({ snapshot, events: held.facts, barriers, keyFor: baseline.keyFor, tierIndex: actual.tierIndex, caches, scope: ownedScope, listedSigners: true }).ledger; }
    catch (error) { baseline.check(); throw error; }
    baseline.check(); current();
    const historyWork = new DeviceSetupHistoryWork(current, DEVICE_SETUP_SOURCE_HISTORY_WORK);
    const close = (toBeNamed: readonly { readonly vault: string; readonly fp: string }[]) => closeDeviceSetupHistory({ snapshot, person, events: held.facts, barriers, negativeKeyFor: baseline.keyFor,
      tierIndex: actual.tierIndex, rootFor: (vault, fp) => protectedReads.get(args.keyPrimitives.rootKeyName(vault, fp)), scope: ownedScope, check: current, listedSigners: true,
      verify: reads.verified, work: historyWork, leaveOut: true, toBeNamed });
    const folded = (of: Ledger): Map<string, unknown> => foldedConfigs({ records: snapshot.records, model: buildModel(of), ledger: of });
    const covered = new Map(plans.map(plan => [plan.vault, plan])), one = (of: ReadonlyMap<string, unknown>, vault: string): string => configsKey(new Map(of.has(vault) ? [[vault, of.get(vault)]] : []));
    let history = await close([]);
    const differing = (): string[] => { const proved = folded(history.provable); return [...covered.keys()].filter(vault => one(proved, vault) !== one(configs, vault)); };
    let unproved = differing();
    if (unproved.length && args.unwritten === true) {
      // Nothing holds that could be written again: that is no difference to mend.
      if (unproved.some(vault => !configs.has(vault))) fail('state-not-ready');
      history = await close(unproved.flatMap(vault => { const plan = covered.get(vault)!; return plan.roots.map(fp => ({ vault, fp })); }));
      unproved = [...new Set([...unproved, ...differing()])].sort();
    } else if (unproved.length) fail('state-not-ready');
    baseline.check(); current(); ledger = history.ledger;
    if (configsKey(folded(ledger)) !== configsKey(configs)) fail('state-not-ready');
    // The new device goes by what it is given: a device it would take for live has to be that person's, and live, by everything known here (02 §3).
    const named = removalNamedDevices(ledger), shown = removalNamedDevices(history.provable);
    for (const [device, bound] of history.provable.devices) {
      current(); if (removedHere(history.provable, device) || history.provable.conflicts.has(device)) continue;
      const all = ledger.devices.get(device); if (!all || all.person !== bound.person || ledger.conflicts.has(device)) fail('state-not-ready');
      // A removal that isn't in effect yet keeps every key from a device too (04 §6), so the new one has to know of it as well.
      if (!removedHere(ledger, device) && (!named.has(device) || shown.has(device))) continue;
      // What the packet can't show it does no harm where the settings that hold name the device: they keep every key from it (04 §6).
      const entry = record.vaults.find(vault => vault.pubkey === bound.person && covered.has(vault.vaultId));
      if (!entry || !captureSourceEpochMetadata(entry, configs.get(entry.vaultId), current, bound.person === person ? 'family' : 'own').removed.includes(device)) throw new DeviceSetupSourceProofError('state-not-ready', device);
    }
    plans = captureDeviceSetupRootPlan(snapshot, person, current, history.roots);
    const historyRoots = new Map(history.roots.map(root => [root.vault + ':' + root.fp, root]));
    const freshSource = liveEpochBinding(ledger, device.pubkey, person);
    if (!freshSource || freshSource.bindingFactId !== source.bindingFactId || barriers.some(row => row.type === 'event' && row.id === source.bindingFactId)) fail('sender-not-bound');
    const proofFact = ledger.facts.get(source.bindingFactId), ownEntry = record.vaults.find(entry => entry.vaultId === own.vault)!;
    if (!proofFact || proofFact.vaultOwner !== person || proofFact.tierName !== 'family' || proofFact.tierId !== ownEntry.tiers.family) fail('sender-not-bound');
    const roots: DeviceSetupSourceRoot[] = []; ownedScope.defer(() => { for (const root of roots) root.bytes.fill(0); });
    for (const plan of plans) {
      current(); const entry = record.vaults.find(value => value.vaultId === plan.vault)!;
      // A current root that is here only to be read with isn't handed on: the new device would write under it (04 §6). Once another is current it goes along as an earlier one.
      if (plan.currentRoot !== entry.rootFp && (await rootsOnlyRead(protectedReads, plan.vault)).has(plan.currentRoot)) fail('no-root');
      current(); const indexRaw = await protectedReads.get(`roots:${plan.vault}`);
      try {
        current();
        if (indexRaw !== null) {
          if (indexRaw.length > 65536) fail('scope-too-large');
          let value: unknown; try { value = JSON.parse(fromUtf8(indexRaw)); } catch { fail('invalid-local-state'); }
          if (!Array.isArray(value)) fail('invalid-local-state'); if (value.length > 16384) fail('scope-too-large');
          for (const fp of value) {
            if (typeof fp !== 'string' || !HEX64.test(fp)) fail('invalid-local-state');
            if (plan.roots.some(known => known !== fp && known.slice(0, 8) === fp.slice(0, 8))) fail('key-conflict');
            // An index grants no root authority and cannot silently disappear from a claim of
            // complete history. Unknown entries require authenticated history reconciliation.
            if (!plan.roots.includes(fp)) fail('state-not-ready');
          }
        }
      } finally { indexRaw?.fill(0); }
      const ownedRoots = new Map<string, Uint8Array>();
      for (const fp of plan.roots) {
        current(); const root = historyRoots.get(plan.vault + ':' + fp); if (!root) fail('state-not-ready');
        roots.push(root); ownedRoots.set(fp.slice(0, 8), root.bytes);
      }
      const config = parseVaultConfig(configs.get(plan.vault), plan.vault, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId });
      for (const [name, tier] of Object.entries(entry.tiers)) {
        current(); const epochs = new Set(plan.roots.map(firstEpoch));
        const add = (epoch: string): void => { if (!parseEpochId(epoch)) fail('invalid-local-state'); if (!epochs.has(epoch) && epochs.size >= EPOCHS_KNOWN_MAX) fail('scope-too-large'); epochs.add(epoch); };
        for (const ep of config?.epochs.get(tier) ?? []) add(ep.id);
        const indexed = await protectedReads.get(args.keyPrimitives.epochIndexName(tier));
        try {
          current();
          if (indexed !== null) {
            if (indexed.length > 65536) fail('scope-too-large');
            let value: unknown; try { value = JSON.parse(fromUtf8(indexed)); } catch { fail('invalid-local-state'); }
            if (!Array.isArray(value)) fail('invalid-local-state'); if (value.length > EPOCHS_KNOWN_MAX) fail('scope-too-large');
            for (const epoch of value) { if (typeof epoch !== 'string') fail('invalid-local-state'); add(epoch); }
          }
        } finally { indexed?.fill(0); }
        const capsuleRaw = await protectedReads.get(epochSetName(tier));
        let capsule: ReturnType<typeof parseEpochSet> | null = null;
        try {
          current();
          if (capsuleRaw !== null) capsule = parseEpochSet(capsuleRaw, { familyId: record.familyId, recipientPerson: person, vaultOwner: plan.owner,
            vaultId: plan.vault, tierId: tier, tierClass: tierNameOf(name) }, { HEX32, HEX64, isPlainObject, parseEpochId });
        } finally { capsuleRaw?.fill(0); }
        for (const epoch of Object.keys(capsule?.epochs ?? {})) add(epoch);
        for (const fact of ledger.facts.values()) if (fact.vaultOwner === plan.owner && fact.tierId === tier) {
          add(fact.epochId);
          // One that counts and lies under a root that isn't handed on (04 §6 "A root that was never named") can't be opened with those that are, and the packet refuses it: refused here already, before a code is shown and a device bound.
          if (!ownedRoots.has(parseEpochId(fact.epochId)!.fp8) && snapshot.model.status.get(fact.id)?.kind === 'accepted') fail('state-not-ready');
        }
        for (const epoch of epochs) {
          const root = ownedRoots.get(parseEpochId(epoch)!.fp8); if (!root) continue;
          let raw: Uint8Array | null = null, heldKey: Uint8Array | null = null, fresh: Uint8Array | null = null, derived: Uint8Array | null = null;
          try {
            raw = await protectedReads.get(args.keyPrimitives.epochKeyName(tier, epoch)); current();
            heldKey = actual.keyFor(tier, epoch); fresh = baseline.freshKeyFor(tier, epoch); derived = tierKey(toHex(root), epoch, tier);
            if ([raw, heldKey, fresh].some(key => key !== null && !equalBytes(key, derived!)) || capsule?.epochs[epoch] && capsule.epochs[epoch] !== toHex(derived)) fail('key-conflict');
            baseline.check(); current();
          } finally { raw?.fill(0); heldKey?.fill(0); fresh?.fill(0); derived?.fill(0); }
        }
      }
    }
    roots.sort((a, b) => a.vault < b.vault ? -1 : a.vault > b.vault ? 1 : a.fp < b.fp ? -1 : a.fp > b.fp ? 1 : 0);
    baseline.check(); current();
    const digest = wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', record.familyId, record.eventId, person, device.pubkey, source.bindingFactId, roots.map(root => [root.vault, root.fp])]));
    complete = true;
    return Object.freeze({ head: record.eventId, binding: source.bindingFactId, ledger, plans, roots: Object.freeze(roots), digest, baseline, leftOut: history.leftOut, unproved: Object.freeze(unproved), barriers: Object.freeze(barriers), occupiedItems: history.occupiedItems });
  } catch (error) {
    // The ordinary epoch loader may catch a provider/limit failure as no-key. Keep the
    // first actual protected error ahead of its tolerant diagnostic or a later error.
    if (failed) current(); throw error;
  } finally {
    await protectedReads.drain();
    try {
      if (!complete) ownedScope.cancel();
      else {
        try { current(); scope.defer(() => ownedScope.cancel()); current(); }
        catch (error) { ownedScope.cancel(); throw error; }
      }
    } finally {
      // Scope cancellation may schedule acquired-value cleanup on the shared read owner.
      await reads.drain();
    }
    if (complete) {
      try { current(); }
      catch (error) { ownedScope.cancel(); await reads.drain(); throw error; }
    }
  }
}
