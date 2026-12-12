import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { MetaSealError } from '../keys/meta-seal';
import { outboxKeyOf, type DeletedRow, type Store } from '../store/store';
import { transitionTargets, type OutboxConfiguration } from './outbox';
import { captureEpochFanoutRows } from './epoch-fanout-retry';
import { recordFanoutGuard } from './record-fanout';
import { historySuperseded } from './record-history';
import { decodeHistoryProof, HISTORY_MARKER_MAX_SEALED_CHARS, HISTORY_PROOF_MAX_SEALED_CHARS, historyMarkerName, historyNamingKey, historyProofName } from './record-history-evidence';
import type { RecordPublicationContext } from './record-publication-entry';
import type { InspectRecordPublicationOptions, InspectHistoryPublicationResult, RecordPublicationRefusal } from './record-publication-types';
import { captureRetainedOriginCut, readRetainedMetadata, retainedHex64 } from './retained-origin-scope';
import { RecordFanoutError, wireDigest } from './record-wrap';

interface Deps {
  context: RecordPublicationContext; scope: OpeningScope; check(): void;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; configuration(): OutboxConfiguration;
}
class PublicationError extends Error { constructor(readonly reason: RecordPublicationRefusal) { super(reason); } }
function fail(reason: RecordPublicationRefusal): never { throw new PublicationError(reason); }

/** Fresh permission for one accepted ancestor, never a permission recovered from an old p1 record-fanout origin. */
export async function inspectCurrentHistoryPublication(deps: Deps, options: Pick<InspectRecordPublicationOptions, 'expectedRecord' | 'wrapId' | 'endpoint'>): Promise<InspectHistoryPublicationResult> {
  const { context, scope, check } = deps, store = context.rawStore;
  try {
    check(); const snapshot = deps.snapshot(); check();
    const authority = recordFanoutGuard({ ...deps, person: context.person, device: context.device }, options.expectedRecord);
    const configuration = deps.configuration(); check();
    if (!configuration.farewell || configuration.invalid.some(value => value.role === 'relay')
      || !transitionTargets(configuration, options.expectedRecord).some(target => target.id === options.endpoint && target.url === options.endpoint)) fail('invalid-configuration');
    const read = async <T>(name: keyof Store, start: (method: unknown) => Promise<T>): Promise<T> => {
      check(); const method = store[name]; check(); const result = await scope.wait(() => start(method)); check(); return result;
    };
    const rows = async () => captureEpochFanoutRows(await read('readAll', method => (method as Store['readAll']).call(store)), check);
    const barriers = async (): Promise<DeletedRow[]> => {
      const raw = await read('deletedRows', method => (method as Store['deletedRows']).call(store));
      if (!Array.isArray(raw) || raw.length > 16384) fail('invalid-local-state');
      return raw.map(row => {
        check(); if ((row.type !== 'event' && row.type !== 'blob') || !retainedHex64(row.id)) fail('invalid-local-state');
        return { ...row };
      });
    };
    const select = (all: Awaited<ReturnType<typeof rows>>, deleted: DeletedRow[]) => {
      check(); const matching = all.events.filter(row => row.id === options.wrapId);
      const queues = all.outbox.filter(row => row.id === outboxKeyOf({ type: 'event', ref: options.wrapId }));
      if (matching.length !== 1 || queues.length !== 1 || all.parked.some(row => row.id === options.wrapId) || queues[0]!.needs?.length) fail('invalid-local-state');
      return captureRetainedOriginCut({ row: matching[0]!, queue: queues[0], barriers: deleted }, check);
    };
    const initial = await rows(), held = select(initial, await barriers());
    const key = historyNamingKey(context.device.secretKey); scope.defer(() => { key.fill(0); });
    const name = historyProofName(key, held.row.id), sealed = await readRetainedMetadata(store, name, HISTORY_PROOF_MAX_SEALED_CHARS, scope, check);
    if (sealed === null) fail('unsupported-purpose');
    const proof = decodeHistoryProof(context.vault.open(name, sealed), key, name); check();
    // The device-keyed marker binds the complete source/authority tuple, not just
    // the wrap id. A missing marker or relabelled authenticated proof is no origin.
    const markerName = historyMarkerName(key, proof);
    const marker = await readRetainedMetadata(store, markerName, HISTORY_MARKER_MAX_SEALED_CHARS, scope, check);
    if (marker === null || context.vault.open(markerName, marker) !== JSON.stringify(proof.wrapId)) fail('invalid-local-state'); check();
    if (proof.wrapId !== held.row.id || proof.familyId !== authority.record.familyId || proof.person !== context.person || proof.senderDevice !== context.device.pubkey) fail('invalid-local-state');
    if (historySuperseded(snapshot!, proof)) fail('superseded');
    if (proof.senderBinding !== authority.senderBinding) fail('sender-not-bound');
    const recipient = authority.recipients.find(value => value.role === proof.role && value.key === proof.recipient);
    if (!recipient || recipient.binding !== proof.recipientBinding) fail('recipient-not-ready');
    const proveBindings = (all: Awaited<ReturnType<typeof rows>>): void => {
      for (const id of [authority.senderBinding, ...(recipient.binding === null ? [] : [recipient.binding])]) {
        check(); const matching = all.events.filter(row => row.id === id), fact = snapshot!.ledger.facts.get(id);
        if (matching.length !== 1 || all.parked.some(row => row.id === id) || !fact) fail('invalid-local-state');
        const row = matching[0]!, event = verifySignedEvent(parseWire(row.wire)); check(); const tags = event && readFactTags(event);
        if (!event || event.id !== id || event.kind !== KIND_FACT || row.kind !== KIND_FACT || event.pubkey !== row.author || event.pubkey !== fact.author
          || wireJson(event) !== row.wire || !tags || tags.counter !== fact.counter || tags.tierId !== fact.tierId || row.c !== tags.counter || row.v !== tags.tierId) fail('invalid-local-state');
      }
    };
    proveBindings(initial);
    const row = held.row, event = verifySignedEvent(parseWire(row.wire)); check();
    if (row.kind !== 1059 || row.authored !== false || row.imported === true || row.v !== null || row.c !== null
      || !event || event.id !== row.id || event.kind !== 1059 || event.pubkey !== row.author || wireJson(event) !== row.wire
      || JSON.stringify(event.tags) !== JSON.stringify([['p', recipient.key]]) || wireDigest(row.wire) !== proof.wireDigest) fail('invalid-local-state');
    const finalRows = await rows(), final = select(finalRows, await barriers()); check(); proveBindings(finalRows);
    if (JSON.stringify([final.row, final.queue]) !== JSON.stringify([held.row, held.queue])) fail('invalid-local-state');
    const sourceEvents = snapshot!.records.map(value => value.eventId);
    const guarded = new Set([...sourceEvents, row.id, authority.senderBinding, ...(recipient.binding === null ? [] : [recipient.binding])]);
    if (final.barriers.some(value => value.type === 'event' && guarded.has(value.id))) fail('invalid-local-state');
    if (deps.snapshot() !== snapshot) fail('stale-record');
    if (deps.configuration().revision !== configuration.revision) fail('invalid-configuration'); check();
    const keyAccessRevision = context.keyAccessRevision(); check();
    return Object.freeze({ kind: 'current-history-evidence', dispatch: 'blocked', purpose: 'record-history', recordId: authority.record.eventId,
      wrapId: row.id, wire: row.wire, endpoint: options.endpoint, configurationRevision: configuration.revision, keyAccessRevision,
      transportRole: recipient.role === 'device' ? 'device' : 'identity', recipient: recipient.key,
      senderBinding: authority.senderBinding, recipientBinding: recipient.binding, sourceEvents });
  } catch (error) {
    check(); return { kind: 'refused', reason: error instanceof PublicationError || error instanceof RecordFanoutError ? error.reason
      : error instanceof MetaSealError ? 'invalid-local-state' : 'storage-error' };
  }
}
