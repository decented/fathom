import { carriedIdentityRemoval, parseRemovalEvent } from '../bindings/bindings';
import { equalBytes, toHex } from '../bytes';
import type { VerifiedEvent, VerifyCache } from '../events/event';
import { readFactTags } from '../events/fact-event';
import type { KeyLookup, OpenResult } from '../events/seal';
import type { FactContent } from '../facts/content';
import { allowedSigners } from '../family/record';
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
/** The facts a set-up packet can name (02 §3): what the new device's install reads. */
export const PACKET_FACT_TYPES: ReadonlySet<string> = new Set(['device', 'batch', 'vault.config']);
/** Whether a fact carries nothing but a removal signed by an identity allowed for that vault: the one thing a device takes from an author it can't attribute (02 §4). */
export function onlyIdentityRemoval(content: FactContent, signers: ReadonlySet<string>): boolean {
  const removal = carriedIdentityRemoval(content, parseRemovalEvent), set = content.set;
  return removal !== null && signers.has(removal.signer) && !!set && Object.keys(set).length === 1 && Object.hasOwn(set, 'removal');
}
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
  /** Signature checks already passed (05 §4), shared by a caller that proves the same events more than once. Never plaintext. */
  verify?: VerifyCache;
  /** A target restart owner retains the same cumulative budget across every discarded trial. */
  work?: DeviceSetupHistoryWork;
  /** See `checkEpochRecordKnowledge`. */
  listedSigners?: boolean;
  /** The device in use only (02 §3): what the new device couldn't attribute is left out of what is proved, and out of the packet. A new device never leaves anything out. */
  leaveOut?: boolean;
  /** Roots that settings not written yet are going to name: they count as named. Only to find out whether everything else holds before they are written. */
  toBeNamed?: readonly { readonly vault: string; readonly fp: string }[];
  scope: OpeningScope; check(): void;
}): Promise<{ readonly roots: readonly DeviceSetupHistoryRoot[]; /** Judged with every fact and all keys: every refusal goes by this one. */ readonly ledger: Ledger;
  /** Judged as the new device can: without what is left out, with the handed-on roots alone and with no removal that only this one knows of. */ readonly provable: Ledger;
  readonly leftOut: ReadonlySet<string>; readonly occupiedItems: readonly string[] }> {
  const resources = new OpeningScope(), roots = new Map<string, DeviceSetupHistoryRoot>(), prefixes = new Map<string, string>(), counts = new Map<string, number>();
  const current = (): void => { args.scope.check(); args.check(); resources.check(); };
  const work = args.work ?? new DeviceSetupHistoryWork(current), verify: VerifyCache = args.verify ?? new Set();
  resources.defer(() => { for (const root of roots.values()) Uint8Array.prototype.fill.call(root.bytes, 0); roots.clear(); prefixes.clear(); counts.clear(); });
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
    for (const { vault, fp } of args.toBeNamed ?? []) { work.visit(); if (!plans.some(plan => plan.vault === vault)) fail('invalid-local-state'); await admit(vault, fp); seeds.add(rootId(vault, fp)); }
    const lookup = (available: ReadonlySet<string>): KeyLookup => (tier, epoch) => {
      current(); const vault = tiers.get(tier), parsed = parseEpochId(epoch); if (!vault || !parsed) return null;
      const id = prefixes.get(vault + ':' + parsed.fp8); if (!id || !available.has(id)) return null;
      return tierKey(toHex(roots.get(id)!.bytes), epoch, tier);
    };
    let lookupFailure: { error: unknown } | undefined, conflict = false;
    const trial = (keyFor: KeyLookup, events: readonly VerifiedEvent[], carriedOnly = false): Trial => {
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
          keyFor, tierIndex: args.tierIndex, caches: { verify, open: opened }, scope: resources, listedSigners: args.listedSigners === true, carriedOnly }).ledger;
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
    /** What of the packet's facts lies open in this trial with an author that it binds to nobody. */
    const unattributed = (from: Trial): Set<string> => {
      const out = new Set<string>();
      for (const [id, opened] of from.opened) {
        work.visit(); if (!opened.ok || !PACKET_FACT_TYPES.has(opened.fact.content.type) || from.ledger.devices.has(opened.fact.author)) continue;
        const vault = tiers.get(opened.fact.tierId), plan = plans.find(plan => plan.vault === vault);
        if (plan && !onlyIdentityRemoval(opened.fact.content, allowedSigners(args.snapshot.ledger.record, plan.owner))) out.add(id);
      }
      return out;
    };
    /** What lies in a vault that isn't handed on: the new device never gets it. So what this one could prove is judged without it, and it is no reason that the new one can't open it; all else goes on seeing it. */
    const elsewhere = new Set<string>();
    if (args.leaveOut === true) {
      const others = new Set<string>();
      for (const entry of args.snapshot.ledger.record.vaults) for (const tier of Object.values(entry.tiers)) { work.visit(); if (!tiers.has(tier)) others.add(tier); }
      for (const event of events) { work.visit(); const tier = readFactTags(event)?.tierId; if (tier && others.has(tier)) elsewhere.add(event.id); }
    }
    const given = (from: readonly VerifiedEvent[]): readonly VerifiedEvent[] => elsewhere.size ? from.filter(event => !elsewhere.has(event.id)) : from;
    let final: Trial, full: Trial, leftOut: ReadonlySet<string> = new Set<string>(), kept: readonly VerifiedEvent[] = events;
    for (;;) {
      const available = new Set(roots.keys()), positive = trial(lookup(available), given(kept));
      const negative = trial(union(lookup(available)), kept); current(); if (conflict) fail('key-conflict');
      let added = false;
      for (const [key, claim] of negative.claims) {
        work.visit(); if (!positive.claims.has(key) || available.has(rootId(claim.vault, claim.fp))) continue;
        await admit(claim.vault, claim.fp); added = true;
      }
      if (added) continue;
      if (args.leaveOut === true) {
        // Always worked out from every fact under all the roots there are by now: one more root can bind an author, or open what an unknown one wrote.
        const out = unattributed(leftOut.size ? trial(lookup(available), given(events)) : positive);
        if (out.size !== leftOut.size || [...out].some(id => !leftOut.has(id))) { leftOut = out; kept = events.filter(event => !out.has(event.id)); continue; }
        if (leftOut.size && unattributed(positive).size) fail('state-not-ready');
      }
      full = leftOut.size ? trial(union(lookup(available)), events) : negative; current(); if (conflict) fail('key-conflict');
      // Even an already seeded target fingerprint cannot excuse an unrooted historical carrier.
      for (const key of negative.claims.keys()) { work.visit(); if (!positive.claims.has(key)) fail('state-not-ready'); }
      for (const event of events) {
        work.visit(); const tier = readFactTags(event)?.tierId, status = full.ledger.status.get(event.id);
        if (tier && tiers.has(tier) && status?.kind === 'parked' && (status.reason === 'no-key' || status.reason === 'newer-version')) fail('state-not-ready');
      }
      final = negative; break;
    }
    // Rebuild from pinned seeds. Final negative knowledge is a veto, never positive authority.
    // This deliberately holds when authority witnesses changed; no replacement authority may be
    // bootstrapped by the very root whose original claim it would retrospectively justify.
    const replay = new Set(seeds); let provable: Ledger;
    for (;;) {
      const positive = trial(lookup(replay), given(kept)), same = sameAuthority(positive, final, elsewhere, work);
      let added = false;
      for (const [key, claim] of positive.claims) {
        work.visit(); if (!final.claims.has(key) || replay.has(rootId(claim.vault, claim.fp))) continue;
        if (!same(claim)) continue;
        const id = rootId(claim.vault, claim.fp); if (!roots.has(id)) fail('state-not-ready');
        // Admit only after this entire round's positive trial; its key basis is immutable.
        replay.add(id); added = true;
      }
      if (added) continue;
      if (replay.size !== roots.size) fail('state-not-ready');
      for (const [key, claim] of final.claims) {
        work.visit(); if (!positive.claims.has(key) || !same(claim)) fail('state-not-ready');
      }
      // The rounds above compare two judgements of one state, so both know the same removals. The new device knows only those that a fact in the packet carries.
      const { removals, heldBack } = args.snapshot.ledger;
      provable = args.leaveOut === true && (removals.length > 0 || heldBack && heldBack.size > 0) ? trial(lookup(replay), given(kept), true).ledger : positive.ledger; break;
    }
    current(); const result = [...roots.values()].sort((a, b) => rootId(a.vault, a.fp) < rootId(b.vault, b.fp) ? -1 : rootId(a.vault, a.fp) > rootId(b.vault, b.fp) ? 1 : 0);
    const occupiedItems = new Set<string>();
    for (const opened of full.opened.values()) { work.visit(); if (opened.ok) occupiedItems.add(opened.fact.content.item); }
    complete = true; return Object.freeze({ roots: Object.freeze(result), ledger: full.ledger, provable, leftOut, occupiedItems: Object.freeze([...occupiedItems].sort()) });
  } finally {
    if (!complete) resources.cancel();
    else {
      try { current(); args.scope.defer(() => resources.cancel()); current(); }
      catch (error) { resources.cancel(); throw error; }
    }
  }
}

/** Conservative ordinary witness congruence. Full chain equality can hold a legitimate history
 * until an ordinary refresh; accepting a changed or circular authority basis is never a fallback.
 * What does not depend on the claim is worked out once for the pair of trials, on the first claim that asks: neither trial changes once it is built. */
function sameAuthority(positive: Trial, final: Trial, elsewhere: ReadonlySet<string>, work: DeviceSetupHistoryWork): (claim: DeviceSetupConfigClaim) => boolean {
  const p = positive.ledger, n = final.ledger;
  /** For each author, the lowest counter of a fact only the final trial could open. Every opened predecessor counts, a refused carrier too: a newly opened predecessor can
   * change ordinary sequence acceptance without changing the selected configuration fields, so a fact at or past that counter has not the same authority in both. One `elsewhere` isn't the new device's to open; what it changes shows in the statuses and the devices compared below. */
  let unopened: Map<string, number> | null = null, devices: boolean | null = null;
  const firstUnopened = (): Map<string, number> => {
    const lowest = new Map<string, number>();
    for (const [id, opened] of final.opened) {
      work.visit(); if (!opened.ok || elsewhere.has(id) || positive.opened.get(id)?.ok) continue;
      const { author, counter } = opened.fact, held = lowest.get(author); if (held === undefined || counter < held) lowest.set(author, counter);
    }
    return lowest;
  };
  return claim => {
    for (const id of new Set([claim.carrier, claim.association, claim.selectedBy])) {
      work.visit(); const fact = p.facts.get(id), other = n.facts.get(id);
      if (!fact || !other || fact.batchN !== other.batchN || p.status.get(id)?.kind !== 'accepted' || n.status.get(id)?.kind !== 'accepted') return false;
      const from = (unopened ??= firstUnopened()).get(fact.author);
      if (from !== undefined && from <= fact.counter) return false;
    }
    return devices ??= sameDevices(p, n, work);
  };
}

function sameDevices(p: Ledger, n: Ledger, work: DeviceSetupHistoryWork): boolean {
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
