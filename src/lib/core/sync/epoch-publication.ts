import { deepFreeze } from '../bytes';
import { MetaSealError } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { DeletedRow } from '../store/store';
import { outboxKeyOf } from '../store/store';
import { DeviceEpochEnvelopeError } from './device-epoch-envelope';
import { inspectEpochHeld } from './device-epoch-held';
import { EpochProtectedReads, freshEpochBaseline } from './device-epoch-state';
import { createEpochRetryEvidence, captureEpochRetryTuple, EpochFanoutEvidenceError, epochRetryPurpose } from './epoch-fanout-evidence';
import { buildSourceEpochInventory, captureSourceEpochPlan, childEpochScopes, EpochFanoutInventoryError } from './epoch-fanout-inventory';
import { captureEpochFanoutTargets, proveEpochFanout } from './epoch-fanout-proof';
import { captureEpochFanoutRows, inspectEpochFanoutRetries, sameEpochFanoutRows } from './epoch-fanout-retry';
import { EpochFanoutStoreError, EpochFanoutStoreReads } from './epoch-fanout-store';
import { EpochTrialHold } from './epoch-trial';
import { EpochFanoutMetadataError } from './epoch-fanout-metadata';
import type { OutboxConfiguration } from './outbox';
import type { RecordPublicationContext } from './record-publication-entry';
import type { InspectEpochPublicationOptions, InspectEpochPublicationResult, RecordPublicationRefusal } from './record-publication-types';
import { captureRetainedOriginCut, captureRetainedOriginDevice, retainedHex64 } from './retained-origin-scope';
import { readRetainedWrapOrigin } from './retained-wrap-origin';

interface Deps {
  context: RecordPublicationContext; scope: OpeningScope; check(): void;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; configuration(): OutboxConfiguration;
}
class PublicationError extends Error {
  constructor(readonly reason: RecordPublicationRefusal) { super(reason); }
}
function fail(reason: RecordPublicationRefusal): never { throw new PublicationError(reason); }

/** Reprove the full source inventory with actual Core-owned keys and physical
 * held facts. Historical origin alone never grants current epoch disclosure. */
export async function inspectCurrentEpochPublication(deps: Deps,
  options: Pick<InspectEpochPublicationOptions, 'expectedRecord' | 'wrapId' | 'endpoint'>,
): Promise<InspectEpochPublicationResult> {
  const { context, scope, check } = deps;
  let protectedReads: EpochProtectedReads | undefined, storeReads: EpochFanoutStoreReads | undefined;
  try {
    check(); const owner = context.epoch; check(); if (!owner) fail('authority-unavailable');
    const snapshot = deps.snapshot(); check(); if (!snapshot) fail('no-family');
    if (snapshot.ledger.record.eventId !== options.expectedRecord) fail('stale-record');
    if (snapshot.ledger.record.storage.mode !== 2) fail('not-mode2');
    const configuration = deps.configuration(); check();
    if (configuration.mode !== 2 || configuration.invalid.some(value => value.role === 'relay')
      || !configuration.relays.some(target => target.id === options.endpoint && target.url === options.endpoint)) fail('invalid-configuration');
    const actual = owner.ring(); check(); if (!actual) fail('authority-unavailable');
    const device = captureRetainedOriginDevice(context.device, scope, check), vaultConfigs = owner.configs(); check();
    protectedReads = new EpochProtectedReads(owner.keyStore, scope, check);
    storeReads = new EpochFanoutStoreReads(context.rawStore, scope, check);
    // Every plan this device stages (its `family` tier, each linked child's `own` tier and each audience tier with another guardian's or a child's device to deliver to, M4 task 10, Ruling 6) has its
    // targets re-proved before the sealed origin is read; the origin then selects the one whose exact tuple it must match. Historical origin never picks what gets proved.
    const family = captureSourceEpochPlan({ snapshot, person: context.person, device, configs: vaultConfigs, reads: protectedReads, check });
    // M4 task 11c: the managing guardian's attested devices, read again for every proof (local evidence, judged against the current ledger in the capture).
    const attested = context.attested ? await scope.wait(() => context.attested!()) : []; check();
    const shapes = [{ plan: family, targets: captureEpochFanoutTargets(snapshot, family, check, attested) }];
    for (const extra of childEpochScopes(snapshot, context.person)) {
      check();
      // A child's or audience scope whose local metadata or targets are unusable proves nothing, but does not stop this device's `family` wraps: a wrap it
      // staged for that scope then finds no current plan (`recipient-not-ready`).
      let plan, targets;
      try {
        plan = captureSourceEpochPlan({ snapshot, person: context.person, device, configs: vaultConfigs, reads: protectedReads, ...extra, check });
        targets = captureEpochFanoutTargets(snapshot, plan, check);
      } catch (error) { check(); if (error instanceof EpochFanoutInventoryError || error instanceof EpochFanoutMetadataError) continue; throw error; }
      if (targets.recipients.length > 0) shapes.push({ plan, targets });
    }
    const rows = captureEpochFanoutRows(await storeReads.rows(), check), held = inspectEpochHeld(rows, check);
    const barriers = async (): Promise<DeletedRow[]> => {
      const raw = await storeReads!.barriers(); check();
      if (!Array.isArray(raw)) fail('invalid-local-state'); if (raw.length > 16384) fail('scope-too-large');
      const count = raw.length, owned: DeletedRow[] = [];
      for (let i = 0; i < count; i++) {
        const { type, id, author, c, l, at, cause } = raw[i]!; check();
        if ((type !== 'event' && type !== 'blob') || !retainedHex64(id)) fail('invalid-local-state');
        owned.push({ type, id, author, c, l, at, cause });
      }
      if (raw.length !== count) fail('invalid-local-state'); return owned;
    };
    const initialBarriers = await barriers();
    const select = (all: typeof rows, deleted: DeletedRow[]) => {
      const matches = all.events.filter(row => row.id === options.wrapId), queues = all.outbox.filter(row => row.id === outboxKeyOf({ type: 'event', ref: options.wrapId }));
      if (matches.length !== 1 || queues.length !== 1 || queues[0]!.needs?.length || all.parked.some(row => row.id === options.wrapId)) fail('invalid-local-state');
      return captureRetainedOriginCut({ row: matches[0]!, queue: queues[0], barriers: deleted }, check);
    };
    const initial = select(rows, initialBarriers);
    // Complete fresh key/trial proof of every plan precedes all sealed retry callbacks; the named plan's inventory follows the origin read.
    const baseline = await freshEpochBaseline({ keyPrimitives: owner.keyPrimitives, actual, reads: protectedReads, record: snapshot.ledger.record,
      records: snapshot.records, vaultConfigs, person: context.person, scope }); check();
    const caches = { verify: new Set<string>(), open: new Map() };
    scope.defer(() => { caches.verify.clear(); caches.open.clear(); });
    const prove = (targets: typeof shapes[number]['targets'][]) => proveEpochFanout({ snapshot, targets, events: held.facts, barriers: initialBarriers,
      keyFor: baseline.keyFor, tierIndex: actual.tierIndex, vaultConfigs, caches, scope, check });
    // One trial proves every scope's targets. When it fails, each scope is proved alone (as staging does), so a child's or audience scope that cannot be proved
    // holds up only its own wraps; the `family` scope failing alone still refuses the whole proof.
    let proved: (typeof shapes[number] & { ledger: ReturnType<typeof proveEpochFanout> })[];
    try { const ledger = prove(shapes.map(value => value.targets)); proved = shapes.map(value => ({ ...value, ledger })); }
    catch (error) {
      baseline.check();
      if (shapes.length === 1) throw error;
      proved = [];
      for (const value of shapes) {
        try { proved.push({ ...value, ledger: prove([value.targets]) }); }
        catch (alone) {
          baseline.check(); check();
          if (value.plan.tierClass === 'family' || !(alone instanceof EpochFanoutInventoryError || alone instanceof EpochTrialHold
            || alone instanceof DeviceEpochEnvelopeError && alone.reason !== 'storage-error')) throw alone;
        }
      }
    }
    baseline.check(); check();
    // Every plan's targets are proved above (a child's or audience plan that failed alone is left out), before the sealed origin is read; the origin then names the one plan whose inventory is built (the others' key
    // histories are not read on every wrap and relay attempt). It must match that plan's exact tuple, so the origin never picks what gets proved.
    const origin = await readRetainedWrapOrigin({ store: context.rawStore, vault: context.vault, device, signal: scope.signal, check }, initial); check();
    if (!origin || origin.purpose !== 'owner-family-epochs') fail('unsupported-purpose');
    const tuple = origin.origin.tuple, head = snapshot.ledger.record;
    // This device's wrap of an older record version: the accepted record never goes back, so it is never publishable again (the current head's own wraps carry the keys).
    if (tuple.familyId === head.familyId && tuple.head !== head.eventId && tuple.sourcePerson === context.person && tuple.sourceDevice === device.pubkey) fail('superseded');
    const which = proved.findIndex(value => value.plan.vault === tuple.vaultId && value.plan.tier === tuple.tierId
      && epochRetryPurpose(value.plan) === tuple.purpose);
    if (which < 0) fail('recipient-not-ready');
    const { plan, targets, ledger } = proved[which]!;
    let inventory;
    try { inventory = await buildSourceEpochInventory({ plan, ledger, baseline, reads: protectedReads, keyPrimitives: owner.keyPrimitives, scope, check }); }
    catch (error) {
      // A child's root this device does not hold (it stages nothing for that child, 04 §5), or another local refusal of a child or audience scope: only a
      // wrap of that scope is held up (`recipient-not-ready`), never this device's `family` wraps.
      if (plan.tierClass !== 'family' && error instanceof EpochFanoutInventoryError) { check(); fail('recipient-not-ready'); }
      // Keys line, part 2 (R2'): the accepted config names a successor root as current (not the record's own `root_fp`) and this device has not installed it yet:
      // its root delivery is on its way, so this is catching up. A missing record root, `missing-keys` and every other reason keep their answers.
      if (plan.tierClass === 'family' && error instanceof EpochFanoutInventoryError && error.reason === 'no-root') {
        const entries = head.vaults.filter(entry => entry.pubkey === plan.owner && entry.vaultId === plan.vault); check();
        if (entries.length === 1 && entries[0]!.rootFp !== plan.metadata.currentRoot) fail('state-not-ready');
      }
      throw error;
    }
    const recipient = targets.recipients.find(target => target.device === tuple.recipientDevice && target.person === tuple.recipientPerson && target.binding === tuple.recipientBinding);
    if (!recipient) fail('recipient-not-ready');
    // The stored tuple's own fields first, so an old `chunkIndex` beyond the current chunk count is judged, never captured. Only an exact match goes on.
    const fixed = tuple.purpose === epochRetryPurpose(plan) && tuple.v === 1 && tuple.familyId === plan.familyId && tuple.head === plan.head
      && tuple.head === head.eventId && tuple.sourcePerson === plan.person && tuple.sourceDevice === plan.device && tuple.sourceBinding === plan.binding
      && tuple.recipientPerson === recipient.person && tuple.recipientDevice === recipient.device && tuple.recipientBinding === recipient.binding
      && tuple.vaultId === plan.vault && tuple.tierId === plan.tier;
    const chunk = Number.isSafeInteger(tuple.chunkIndex) && tuple.chunkIndex >= 0 && tuple.chunkIndex < inventory.chunks.length ? inventory.chunks[tuple.chunkIndex]! : null;
    if (!fixed || tuple.inventoryDigest !== inventory.digest || !chunk || chunk.length !== tuple.epochs.length || chunk.some((epoch, index) => epoch !== tuple.epochs[index])) {
      // Keys line, part 2 (R1): this device's earlier delivery under the current record version that only the inventory (digest, epochs, chunk) separates
      // from the current one, naming no epoch the current inventory lacks, while the current deliveries to the same recipient are all staged: covered, so
      // `superseded` (refusal only). Anything else, a staged delivery that fails its own verification included, keeps `invalid-local-state`; a store failure
      // while checking the staged deliveries answers `storage-error`, as it does elsewhere in this proof.
      let covered = false;
      if (fixed) {
        const current = new Set(inventory.chunks.flat());
        if (tuple.epochs.every(epoch => current.has(epoch))) {
          try {
            const evidence = createEpochRetryEvidence({ device, vault: context.vault, scope, check });
            const retry = await inspectEpochFanoutRetries({ rows, barriers: initialBarriers, inventory, targets, evidence, reads: storeReads, check: () => { check(); baseline.check(); } });
            covered = inventory.chunks.every((_, index) => {
              const want = JSON.stringify(captureEpochRetryTuple(inventory, recipient, index));
              return retry.existing.some(value => value.event.id !== options.wrapId && JSON.stringify(value.tuple) === want);
            });
            check(); baseline.check();
          } catch (error) {
            check();
            if (!(error instanceof EpochFanoutEvidenceError || error instanceof MetaSealError || error instanceof EpochFanoutInventoryError)) throw error;
            covered = false;
          }
        }
      }
      fail(covered ? 'superseded' : 'invalid-local-state');
    }
    const expected = captureEpochRetryTuple(inventory, recipient, tuple.chunkIndex); check();
    if (JSON.stringify(expected) !== JSON.stringify(tuple)) fail('invalid-local-state');
    const evidence = createEpochRetryEvidence({ device, vault: context.vault, scope, check });
    const retry = await inspectEpochFanoutRetries({ rows, barriers: initialBarriers, inventory, targets, evidence, reads: storeReads, check: () => { check(); baseline.check(); } });
    if (!retry.existing.some(value => value.event.id === options.wrapId && value.wire === origin.origin.wire && JSON.stringify(value.tuple) === JSON.stringify(expected))) fail('invalid-local-state');
    // Re-read the complete physical fact/marker/queue basis after every metadata callback.
    const finalRows = captureEpochFanoutRows(await storeReads.rows(), check); check();
    if (!sameEpochFanoutRows(finalRows, rows, check)) fail('invalid-local-state');
    await protectedReads.revalidate(); baseline.check(); check();
    const finalBarriers = await barriers(); select(finalRows, finalBarriers);
    const barred = new Set(initialBarriers.filter(row => row.type === 'event').map(row => row.id));
    const sourceEvents = [...new Set([...snapshot.records.map(record => record.eventId), ...held.facts.filter(event => !barred.has(event.id)).map(event => event.id)])].sort();
    const guarded = new Set([...sourceEvents, options.wrapId, targets.sourceBinding, recipient.binding]);
    if (finalBarriers.some(row => row.type === 'event' && guarded.has(row.id))) fail('invalid-local-state');
    const finalConfiguration = deps.configuration(); check(); baseline.check();
    if (finalConfiguration.revision !== configuration.revision) fail('invalid-configuration');
    return deepFreeze({ kind: 'current-epoch-evidence', dispatch: 'blocked', purpose: 'owner-family-epochs', recordId: plan.head,
      wrapId: options.wrapId, wire: origin.origin.wire, endpoint: options.endpoint, configurationRevision: configuration.revision,
      keyAccessRevision: context.keyAccessRevision(), transportRole: 'device', recipient: recipient.device, senderBinding: plan.binding,
      recipientBinding: recipient.binding, inventoryDigest: inventory.digest, chunkIndex: expected.chunkIndex, epochs: [...expected.epochs],
      vaultId: plan.vault, tierId: plan.tier, sourceEvents });
  } catch (error) {
    check();
    return { kind: 'refused', reason: error instanceof PublicationError ? error.reason
      : error instanceof EpochTrialHold ? 'state-not-ready'
      : error instanceof EpochFanoutInventoryError && error.reason === 'sender-not-bound' ? 'sender-not-bound'
      : (error instanceof EpochFanoutInventoryError || error instanceof EpochFanoutStoreError || error instanceof DeviceEpochEnvelopeError) && error.reason === 'scope-too-large' ? 'scope-too-large'
      : error instanceof EpochFanoutStoreError && error.reason === 'storage-error' || error instanceof DeviceEpochEnvelopeError && error.reason === 'storage-error' ? 'storage-error'
      : error instanceof EpochFanoutInventoryError || error instanceof EpochFanoutEvidenceError || error instanceof EpochFanoutStoreError
        || error instanceof DeviceEpochEnvelopeError || error instanceof MetaSealError ? 'invalid-local-state' : 'storage-error' };
  } finally { await protectedReads?.drain(); await storeReads?.drain(); }
}
