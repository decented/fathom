import type { KeptRemoval } from '../bindings/kept-removals';
import { HEX32 } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { KeyLookup, OpenResult } from '../events/seal';
import { isPlainObject } from '../facts/content';
import { parseFamilyRecord, resolveFamilyRecord } from '../family/record';
import { buildLedger, type ErasedFact, type Ledger } from '../model/ledger';
import { buildModel } from '../model/model';
import { configsKey, foldedConfigs } from '../keys/vault-configs';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { DeletedRow } from '../store/store';
import { DeviceEpochEnvelopeError } from './device-epoch-envelope';

export class EpochTrialHold extends Error {
  constructor(readonly reason: 'missing-proof' | 'missing-record') { super(reason); }
}

/** The trial reads another `vault.config` than the one it ran with. `configs` is what it folded: nothing accepted, only what another round of the trial may run with (04 §5). */
export class EpochConfigurationHold extends EpochTrialHold {
  constructor(readonly configs: ReadonlyMap<string, unknown>) { super('missing-proof'); }
}

/** Negative record knowledge only. It does not accept an extension or preserve any root proof.
 * A restricted bootstrap owner may retain these immutable signed candidates, verify its exact
 * basis, resolve the complete pool and restart every root/config trial under its actual writer. */
export class EpochRecordKnowledgeHold extends EpochTrialHold {
  readonly basis: readonly string[];
  readonly records: readonly VerifiedEvent[];
  readonly newer: readonly string[];
  constructor(basis: readonly string[], records: readonly VerifiedEvent[], newer: readonly string[], readonly unresolved: boolean) {
    super('missing-record'); this.basis = Object.freeze([...basis]); this.records = Object.freeze([...records]); this.newer = Object.freeze([...newer]); Object.freeze(this);
  }
}

export { liveEpochBinding } from '../bindings/live-binding';

/** Signed record knowledge cannot be silently ignored or adopted through candidate-key proof.
 * `listedSigners`: an embedded record counts only when a guardian the accepted record lists signed it. Anyone who once held a family key, a removed or stolen device among them, can
 * seal a fact carrying a record they signed themselves, and such a fact stays in the store: it must not stop this device adding devices (02 §3), accepting an epoch delivery or
 * delivering a rotation's keys (04 §6). The cost, accepted: a real later version from a guardian the accepted record does not list, with its predecessors not here yet, holds nothing
 * until they arrive; the same window exists whenever that fact has not arrived. A new device's install proofs leave it off (decided here). */
export function checkEpochRecordKnowledge(snapshot: Snapshot, ids: Iterable<string>, barred: ReadonlySet<string>, opened: ReadonlyMap<string, OpenResult>, verify: Set<string>, listedSigners = false): void {
  const head = snapshot.ledger.record, floor = snapshot.records[0]!;
  const known = new Set(snapshot.records.map(record => record.eventId)), candidates = [...snapshot.records];
  const discovered: VerifiedEvent[] = [], newer: string[] = [];
  let unresolved = false;
  for (const id of ids) {
    if (barred.has(id)) continue;
    const fact = opened.get(id);
    if (!fact?.ok || fact.fact.content.type !== 'family') continue;
    const raw = verifySignedEvent(fact.fact.content.set?.record, verify);
    if (!raw || raw.kind !== 4464 || barred.has(raw.id) || known.has(raw.id)) continue;
    if (listedSigners && head.handoverTo !== raw.pubkey && !head.guardians.some(member => member.pubkey === raw.pubkey)) continue;
    let body: unknown; try { body = JSON.parse(raw.content); } catch { continue; }
    if (!isPlainObject(body) || typeof body.family_id !== 'string' || body.family_id.length !== 32 || !HEX32.test(body.family_id) || body.family_id !== head.familyId) continue;
    if (typeof body.v === 'number' && Number.isSafeInteger(body.v) && body.v > 1) {
      if (typeof body.version === 'number' && Number.isSafeInteger(body.version) && body.version >= 1) {
        const version = body.version, previous = snapshot.records.find(record => record.version === version - 1);
        if (previous && raw.pubkey !== (previous.handoverTo ?? previous.managing)) continue;
        if (body.version === floor.version && raw.pubkey !== floor.author) continue;
      }
      discovered.push(raw); newer.push(raw.id); unresolved = true; continue;
    }
    const candidate = parseFamilyRecord(raw, verify); if (!candidate) continue;
    if (candidate.version < floor.version) continue;
    const previous = snapshot.records.find(record => record.version === candidate.version - 1);
    if (previous && candidate.author !== (previous.handoverTo ?? previous.managing)) continue;
    if (candidate.version === floor.version && candidate.author !== floor.author) continue;
    discovered.push(raw);
    candidates.push(candidate);
    if (!previous && candidate.version > head.version) unresolved = true;
  }
  // The accepted floor is anchor-signed by ordinary resolution; candidates never join that held floor.
  const resolved = resolveFamilyRecord(candidates, floor.author, head.familyId, snapshot.records);
  if (unresolved || resolved.length !== snapshot.records.length || resolved.some((record, index) => record.eventId !== snapshot.records[index]!.eventId)) {
    throw new EpochRecordKnowledgeHold(snapshot.records.map(record => record.eventId), discovered, newer, unresolved);
  }
}

/** In `listedSigners` mode a carrier whose status is beyond a cut holds nothing: every device drops it (02 §4), so it can't stand for a version that is still to come. Nor does an opened carrier
 * the ledger refused whose author has cuts: a fact reusing a counter is refused before the cut is judged, so it would otherwise outlive the cut, and a refused fact is dropped just the same.
 * One at or below a cut still counts: that is a real fact of the family, and only the version it names coming, or a removal voiding the cut, settles it. A carrier not yet cut still counts too,
 * refused or not, and so does a hostile co-guardian's own device (known limits, 02 §3). */
export function carriersWithinCuts(ledger: Pick<Ledger, 'status' | 'devices'>, ids: Iterable<string>, opened: ReadonlyMap<string, OpenResult>): string[] {
  return [...ids].filter(id => {
    const status = ledger.status.get(id);
    if (status?.kind === 'beyond-cut') return false;
    if (status?.kind !== 'refused') return true;
    const fact = opened.get(id);
    return !fact?.ok || !ledger.devices.get(fact.fact.author)?.cuts.length;
  });
}

export interface EpochTrialInput {
  snapshot: Snapshot;
  events: readonly VerifiedEvent[];
  barriers: readonly DeletedRow[];
  keyFor: KeyLookup;
  tierIndex(tierId: string): { vaultOwner: string; tierName: import('../facts/authority').TierName } | null;
  caches: { verify: Set<string>; open: Map<string, OpenResult> };
  scope: OpeningScope;
  /** See `checkEpochRecordKnowledge`. */
  listedSigners?: boolean;
  /** Judged with the removals that its own facts carry, and with none that is known here in another way (02 §3). */
  carriedOnly?: boolean;
  /** Told of every identity removal the trial's ledger was judged with, those the tried keys opened among them. */
  removals?(found: readonly KeptRemoval[]): void;
}

/** Canonical private trial ledger, including all barrier/predecessor/record negative knowledge.
 * A partial rooted history walk cannot require final configuration parity yet. It grants no adoption. */
export function buildEpochTrialLedger(args: EpochTrialInput): { ledger: Ledger; events: readonly VerifiedEvent[] } {
  const { snapshot, scope, caches, keyFor } = args; scope.check();
  const barred = new Set(args.barriers.filter(row => row.type === 'event').map(row => row.id));
  if (snapshot.records.some(record => barred.has(record.eventId))) throw new DeviceEpochEnvelopeError('barred');
  const events = args.events.filter(event => !barred.has(event.id));
  const erased = (ledger: Ledger): ErasedFact[] => args.barriers.flatMap(row => row.type === 'event' && row.author !== null && row.c !== null && row.l != null && row.cause != null && ledger.status.get(row.cause)?.kind === 'accepted'
    ? [{ id: row.id, author: row.author, c: row.c, l: row.l }] : []);
  const known = args.carriedOnly === true ? { removals: [] } : { removals: snapshot.ledger.removals, ...(snapshot.ledger.heldBack ? { heldBack: snapshot.ledger.heldBack } : {}) };
  let predecessors = erased(snapshot.ledger);
  let ledger = buildLedger({ events, keyFor, tierIndex: args.tierIndex, records: snapshot.records, ...known, erased: predecessors }, { verifyCache: caches.verify, openCache: caches.open });
  // Match ordinary rebuild's accepted-cause predecessor correction, without inventing erased positive evidence.
  const next = erased(ledger), key = (rows: readonly ErasedFact[]) => rows.map(row => row.id).sort().join(',');
  if (key(next) !== key(predecessors)) {
    predecessors = next;
    ledger = buildLedger({ events, keyFor, tierIndex: args.tierIndex, records: snapshot.records, ...known, erased: predecessors }, { verifyCache: caches.verify, openCache: caches.open });
    if (key(erased(ledger)) !== key(predecessors)) throw new EpochTrialHold('missing-proof');
  }
  // Said before anything can stop the trial: a removal a delivery shows is kept, whatever becomes of the delivery (02 §4).
  args.removals?.(ledger.removals);
  const carriers = events.map(event => event.id);
  scope.check(); checkEpochRecordKnowledge(snapshot, args.listedSigners === true ? carriersWithinCuts(ledger, carriers, caches.open) : carriers, barred, caches.open, caches.verify, args.listedSigners === true); scope.check();
  scope.check();
  return { ledger, events };
}

/** Shared private accepted-chain trial; never adopts a ring, model or family authority. */
export function buildEpochTrial(args: EpochTrialInput & { vaultConfigs: ReadonlyMap<string, unknown> }): { ledger: Ledger; events: readonly VerifiedEvent[] } {
  const result = buildEpochTrialLedger(args);
  const folded = foldedConfigs({ records: args.snapshot.records, model: buildModel(result.ledger), ledger: result.ledger });
  if (configsKey(folded) !== configsKey(args.vaultConfigs)) throw new EpochConfigurationHold(folded);
  args.scope.check(); return result;
}
