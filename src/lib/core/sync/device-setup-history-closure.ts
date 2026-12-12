import { equalBytes, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import type { KeyLookup, OpenResult } from '../events/seal';
import { parseEpochId, rootFingerprint, tierKey } from '../keys/vault';
import type { Ledger } from '../model/ledger';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { DeletedRow } from '../store/store';
import { captureDeviceSetupConfigClaims, DeviceSetupHistoryWork, type DeviceSetupConfigClaim } from './device-setup-config-claims';
import { captureDeviceSetupRecordRootPlan } from './device-setup-root-plan';
import { buildEpochTrialLedger, type EpochTrialInput } from './epoch-trial';

export class DeviceSetupHistoryClosureError extends Error {
  constructor(readonly reason: 'state-not-ready' | 'scope-too-large' | 'no-root' | 'key-conflict' | 'invalid-local-state') { super(reason); }
}
function fail(reason: DeviceSetupHistoryClosureError['reason']): never { throw new DeviceSetupHistoryClosureError(reason); }
export interface DeviceSetupHistoryRoot { readonly vault: string; readonly fp: string; readonly bytes: Uint8Array }
interface Trial { ledger: Ledger; claims: ReadonlyMap<string, DeviceSetupConfigClaim>; opened: Map<string, OpenResult> }
const claimKey = (claim: DeviceSetupConfigClaim): string => JSON.stringify([claim.vault, claim.owner, claim.fp, claim.item, claim.field, claim.carrier, claim.association, claim.selectedBy]);
const rootId = (vault: string, fp: string): string => vault + ':' + fp;

/** Rooted history proof only. This does not confer current writes, ordinary durable credit or adoption.
 * The caller supplies the pinned accepted snapshot and a complete held/barrier inspection, owns the
 * actual writer/provider drain, and still must prove final config/source/recipient parity. */
export async function closeDeviceSetupHistory(args: {
  snapshot: Snapshot; person: string; events: readonly VerifiedEvent[]; barriers: readonly DeletedRow[];
  negativeKeyFor: KeyLookup; tierIndex: EpochTrialInput['tierIndex'];
  rootFor(vault: string, fp: string): Promise<Uint8Array | null>;
  /** Optional invocation-owned decoded cache. The caller must bind it to ONE immutable
   * ciphertext/key basis and return ONLY entries readable under this trial's exact keys.
   * Missing-key predecessors must stay absent: sameAuthority relies on that distinction.
   * Normal callers omit it and retain independent per-trial opening. No adoption grant. */
  openedForBasis?(keyFor: KeyLookup): Map<string, OpenResult>;
  /** A target restart owner retains the same cumulative budget across every discarded trial. */
  work?: DeviceSetupHistoryWork;
  /** See `checkEpochRecordKnowledge`. */
  listedSigners?: boolean;
  scope: OpeningScope; check(): void;
}): Promise<{ readonly roots: readonly DeviceSetupHistoryRoot[]; readonly ledger: Ledger; readonly occupiedItems: readonly string[] }> {
  const resources = new OpeningScope(), roots = new Map<string, DeviceSetupHistoryRoot>(), prefixes = new Map<string, string>(), counts = new Map<string, number>();
  const current = (): void => { args.scope.check(); args.check(); resources.check(); };
  const work = args.work ?? new DeviceSetupHistoryWork(current), verify = new Set<string>();
  resources.defer(() => { for (const root of roots.values()) Uint8Array.prototype.fill.call(root.bytes, 0); roots.clear(); prefixes.clear(); counts.clear(); verify.clear(); });
  let complete = false;
  try {
    const sourceEvents = args.events, sourceBarriers = args.barriers; current();
    if (sourceEvents.length + sourceBarriers.length > 16384) fail('scope-too-large');
    const events: VerifiedEvent[] = [], barriers: DeletedRow[] = [];
    for (const event of sourceEvents) { current(); events.push(event); }
    for (const barrier of sourceBarriers) {
      current(); const { id, type, author, c, l, cause, at } = barrier; current(); barriers.push({ id, type, author, c, l, cause, at });
    }
    const rootFor = args.rootFor, negativeKeyFor = args.negativeKeyFor; current();
    const plans = captureDeviceSetupRecordRootPlan(args.snapshot, args.person, work.visit);
    const scopes = plans.map(plan => ({ vault: plan.vault, owner: plan.owner }));
    const tiers = new Map<string, string>();
    for (const entry of args.snapshot.ledger.record.vaults) {
      work.visit(); if (!plans.some(plan => plan.vault === entry.vaultId && plan.owner === entry.pubkey)) continue;
      for (const tier of Object.values(entry.tiers)) { work.visit(); if (tiers.has(tier)) fail('invalid-local-state'); tiers.set(tier, entry.vaultId); }
    }
    const admit = async (vault: string, fp: string): Promise<void> => {
      current(); if (roots.has(rootId(vault, fp))) return;
      work.visit(); if (roots.size >= 512 || (counts.get(vault) ?? 0) >= 256) fail('scope-too-large');
      const prefix = vault + ':' + fp.slice(0, 8);
      if (prefixes.has(prefix)) fail('key-conflict');
      // Await the actual provider. Logical revocation cannot retire its writer or bytes early.
      current(); const bytes = await rootFor.call(args, vault, fp); let owned: Uint8Array | null = null;
      try {
        current(); if (bytes === null) fail('no-root');
        if (!(bytes instanceof Uint8Array) || bytes.length !== 32) fail('key-conflict');
        owned = new Uint8Array(bytes);
        if (owned.length !== 32 || rootFingerprint(toHex(owned)) !== fp) fail('key-conflict');
        roots.set(rootId(vault, fp), Object.freeze({ vault, fp, bytes: owned })); owned = null;
        prefixes.set(prefix, rootId(vault, fp));
        counts.set(vault, (counts.get(vault) ?? 0) + 1);
      } finally { owned?.fill(0); if (bytes instanceof Uint8Array) Uint8Array.prototype.fill.call(bytes, 0); }
      current();
    };
    const seeds = new Set<string>();
    for (const plan of plans) for (const fp of plan.roots) { work.visit(); await admit(plan.vault, fp); seeds.add(rootId(plan.vault, fp)); }
    const lookup = (available: ReadonlySet<string>): KeyLookup => (tier, epoch) => {
      current(); const vault = tiers.get(tier), parsed = parseEpochId(epoch); if (!vault || !parsed) return null;
      const id = prefixes.get(vault + ':' + parsed.fp8); if (!id || !available.has(id)) return null;
      return tierKey(toHex(roots.get(id)!.bytes), epoch, tier);
    };
    let lookupFailure: { error: unknown } | undefined, conflict = false;
    const trial = (keyFor: KeyLookup): Trial => {
      current(); work.charge(events.length + barriers.length + args.snapshot.records.length);
      // Plaintext never crosses a key basis, direction or round. Only signature checks are shared.
      const opened = args.openedForBasis ? args.openedForBasis(keyFor) : new Map<string, OpenResult>();
      if (args.openedForBasis) {
        const present = new Set(events.map(event => event.id)), barred = new Set(barriers.filter(row => row.type === 'event').map(row => row.id));
        for (const id of opened.keys()) if (!present.has(id) || barred.has(id)) opened.delete(id);
      }
      let ledger: Ledger;
      try {
        ledger = buildEpochTrialLedger({ snapshot: args.snapshot, events, barriers,
          keyFor, tierIndex: args.tierIndex, caches: { verify, open: opened }, scope: resources, listedSigners: args.listedSigners === true }).ledger;
      } catch (error) { current(); if (lookupFailure) throw lookupFailure.error; throw error; }
      current(); if (lookupFailure) throw lookupFailure.error;
      current(); const claims = captureDeviceSetupConfigClaims({ ledger, scopes, work });
      return { ledger, opened, claims: new Map(claims.map(claim => [claimKey(claim), claim])) };
    };
    const union = (positive: KeyLookup): KeyLookup => (tier, epoch) => {
      let known: Uint8Array | null = null, rooted: Uint8Array | null = null, provided: Uint8Array | null = null;
      try {
        current(); provided = negativeKeyFor(tier, epoch);
        if (provided !== null && (!(provided instanceof Uint8Array) || provided.length !== 32)) fail('invalid-local-state');
        if (provided) known = new Uint8Array(provided);
        if (known && known.length !== 32) fail('invalid-local-state');
        current(); rooted = positive(tier, epoch);
        if (known && rooted && !equalBytes(known, rooted)) conflict = true;
        const result = rooted ?? known; if (result === rooted) rooted = null; else known = null; return result;
      } catch (error) { lookupFailure ??= { error }; throw error; }
      finally {
        try { for (const bytes of [known, rooted, provided]) if (bytes instanceof Uint8Array) Uint8Array.prototype.fill.call(bytes, 0); }
        catch (error) { lookupFailure ??= { error }; throw error; }
      }
    };
    let final: Trial;
    for (;;) {
      const available = new Set(roots.keys()), positive = trial(lookup(available));
      const negative = trial(union(lookup(available))); current(); if (conflict) fail('key-conflict');
      let added = false;
      for (const [key, claim] of negative.claims) {
        work.visit(); if (!positive.claims.has(key) || available.has(rootId(claim.vault, claim.fp))) continue;
        await admit(claim.vault, claim.fp); added = true;
      }
      if (added) continue;
      // Even an already seeded target fingerprint cannot excuse an unrooted historical carrier.
      for (const key of negative.claims.keys()) { work.visit(); if (!positive.claims.has(key)) fail('state-not-ready'); }
      for (const event of events) {
        work.visit(); const tier = readFactTags(event)?.tierId, status = negative.ledger.status.get(event.id);
        if (tier && tiers.has(tier) && status?.kind === 'parked' && (status.reason === 'no-key' || status.reason === 'newer-version')) fail('state-not-ready');
      }
      final = negative; break;
    }
    // Rebuild from pinned seeds. Final negative knowledge is a veto, never positive authority.
    // This deliberately holds when authority witnesses changed; no replacement authority may be
    // bootstrapped by the very root whose original claim it would retrospectively justify.
    const replay = new Set(seeds);
    for (;;) {
      const positive = trial(lookup(replay));
      let added = false;
      for (const [key, claim] of positive.claims) {
        work.visit(); if (!final.claims.has(key) || replay.has(rootId(claim.vault, claim.fp))) continue;
        if (!sameAuthority(positive, final, claim, work)) continue;
        const id = rootId(claim.vault, claim.fp); if (!roots.has(id)) fail('state-not-ready');
        // Admit only after this entire round's positive trial; its key basis is immutable.
        replay.add(id); added = true;
      }
      if (added) continue;
      if (replay.size !== roots.size) fail('state-not-ready');
      for (const [key, claim] of final.claims) {
        work.visit(); if (!positive.claims.has(key) || !sameAuthority(positive, final, claim, work)) fail('state-not-ready');
      }
      break;
    }
    current(); const result = [...roots.values()].sort((a, b) => rootId(a.vault, a.fp) < rootId(b.vault, b.fp) ? -1 : rootId(a.vault, a.fp) > rootId(b.vault, b.fp) ? 1 : 0);
    const occupiedItems = new Set<string>();
    for (const opened of final.opened.values()) { work.visit(); if (opened.ok) occupiedItems.add(opened.fact.content.item); }
    complete = true; return Object.freeze({ roots: Object.freeze(result), ledger: final.ledger, occupiedItems: Object.freeze([...occupiedItems].sort()) });
  } finally {
    if (!complete) resources.cancel();
    else {
      try { current(); args.scope.defer(() => resources.cancel()); current(); }
      catch (error) { resources.cancel(); throw error; }
    }
  }
}

/** Conservative ordinary witness congruence. Full chain equality can hold a legitimate history
 * until an ordinary refresh; accepting a changed or circular authority basis is never a fallback. */
function sameAuthority(positive: Trial, final: Trial, claim: DeviceSetupConfigClaim, work: DeviceSetupHistoryWork): boolean {
  const p = positive.ledger, n = final.ledger;
  for (const id of new Set([claim.carrier, claim.association, claim.selectedBy])) {
    work.visit(); const fact = p.facts.get(id), other = n.facts.get(id);
    if (!fact || !other || fact.batchN !== other.batchN || p.status.get(id)?.kind !== 'accepted' || n.status.get(id)?.kind !== 'accepted') return false;
    // Check all opened predecessors, including refused carriers. A newly opened predecessor can
    // change ordinary sequence acceptance without changing the selected configuration fields.
    for (const [priorId, opened] of final.opened) {
      work.visit(); if (!opened.ok || opened.fact.author !== fact.author || opened.fact.counter > fact.counter) continue;
      if (!positive.opened.get(priorId)?.ok) return false;
    }
  }
  for (const [device, binding] of p.devices) {
    work.visit(); const other = n.devices.get(device);
    const pChain = p.chainFor(device, binding.person), nChain = n.chainFor(device, binding.person);
    work.charge(pChain.length + nChain.length + binding.cuts.length + (other?.cuts.length ?? 0));
    if (!other || JSON.stringify(binding) !== JSON.stringify(other) || p.conflicts.has(device) !== n.conflicts.has(device)
      || p.deviceFactSeen(device, binding.person) !== n.deviceFactSeen(device, binding.person)
      || JSON.stringify(p.identityCuts(device, binding.person)) !== JSON.stringify(n.identityCuts(device, binding.person))
      || JSON.stringify(pChain.map(batch => batch.eventId)) !== JSON.stringify(nChain.map(batch => batch.eventId))) return false;
  }
  return true;
}
