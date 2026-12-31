import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { parseFamilyRecord } from '../family/record';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { MetaSealError } from '../keys/meta-seal';
import { outboxKeyOf, type DeletedRow, type Store } from '../store/store';
import { recordTransitionTargets, type OutboxConfiguration } from './outbox';
import { captureEpochFanoutRows } from './epoch-fanout-retry';
import { EpochFanoutEvidenceError } from './epoch-fanout-evidence';
import { EpochFanoutInventoryError } from './epoch-fanout-inventory';
import { recordFanoutGuard } from './record-fanout';
import { olderRecordCopy } from './record-versions';
import type { RecordPublicationContext } from './record-publication-entry';
import type { InspectRecordPublicationOptions, InspectRecordPublicationResult, RecordPublicationRefusal } from './record-publication-types';
import { captureRetainedOriginCut, retainedHex64 } from './retained-origin-scope';
import { readRetainedWrapOrigin } from './retained-wrap-origin';
import { recordSourceWire, RecordFanoutError, wireDigest } from './record-wrap';

interface Deps {
  context: RecordPublicationContext; scope: OpeningScope; check(): void;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; configuration(): OutboxConfiguration;
}
class PublicationError extends Error {
  constructor(readonly reason: RecordPublicationRefusal) { super(reason); }
}
function fail(reason: RecordPublicationRefusal): never { throw new PublicationError(reason); }

/** Actual-writer proof under the current head. Historical origin is an input to this
 * proof, never a current permission. A copy of an older version in the accepted chain is proved the same way, for whoever is owed the newest (05 §5, record-versions.ts).
 * This function performs no writes or I/O to a relay. */
export async function inspectCurrentRecordPublication(deps: Deps, options: Pick<InspectRecordPublicationOptions, 'expectedRecord' | 'wrapId' | 'endpoint'>): Promise<InspectRecordPublicationResult> {
  const { context, scope, check } = deps, store = context.rawStore;
  try {
    check();
    const snapshot = deps.snapshot(); check();
    const guard = () => { check(); return recordFanoutGuard({ snapshot: () => snapshot, person: context.person, device: context.device,
      open: deps.open, writable: deps.writable, scope }, options.expectedRecord); };
    const initial = guard();
    if (!initial.record.guardians.some(person => person.pubkey === context.person)) fail('not-managing');
    const configuration = deps.configuration(); check();
    if ((configuration.mode !== 2 && !configuration.farewell) || configuration.invalid.some(value => value.role === 'relay')
      || ![...configuration.relays, ...(configuration.previous ?? [])].some(target => target.id === options.endpoint && target.url === options.endpoint)) fail('invalid-configuration');
    // spec 05 §1: the record version that changed storage also goes to the relays it left, and so does each one before it.
    const reaches = (recordId: string): boolean => [...configuration.relays, ...recordTransitionTargets(configuration, snapshot!.records, recordId)]
      .some(target => target.id === options.endpoint && target.url === options.endpoint);
    const chain = context.chain(snapshot!); check();
    const digestOf = (recordId: string): string => {
      const source = chain?.find(value => value.id === recordId);
      if (!source) fail('record-unavailable');
      const sourceWire = recordSourceWire(source), signed = verifySignedEvent(parseWire(sourceWire)); check();
      const parsed = signed && parseFamilyRecord(signed);
      if (!signed || signed.id !== recordId || !parsed || parsed.familyId !== initial.record.familyId
        || recordId === options.expectedRecord && parsed.managing !== context.person) fail('record-unavailable');
      return wireDigest(sourceWire);
    };
    digestOf(options.expectedRecord);
    const read = async <T>(name: keyof Store, start: (method: unknown) => Promise<T>): Promise<T> => {
      check(); const method = store[name]; check(); const result = await scope.wait(() => start(method)); check(); return result;
    };
    const rows = async () => captureEpochFanoutRows(await read('readAll', method => (method as Store['readAll']).call(store)), check);
    const barriers = async (): Promise<DeletedRow[]> => {
      const raw = await read('deletedRows', method => (method as Store['deletedRows']).call(store));
      if (!Array.isArray(raw) || raw.length > 16384) fail('invalid-local-state');
      const count = raw.length, owned: DeletedRow[] = [];
      for (let index = 0; index < count; index++) {
        const row = raw[index]!; check(); const type = row.type; check(); const id = row.id; check();
        if ((type !== 'event' && type !== 'blob') || !retainedHex64(id)) fail('invalid-local-state');
        owned.push({ type, id, author: row.author, c: row.c, l: row.l, at: row.at, cause: row.cause }); check();
      }
      if (raw.length !== count) fail('invalid-local-state'); return owned;
    };
    const select = (all: Awaited<ReturnType<typeof rows>>, deleted: DeletedRow[]) => {
      check(); const matching = all.events.filter(row => row.id === options.wrapId);
      const queues = all.outbox.filter(row => row.id === outboxKeyOf({ type: 'event', ref: options.wrapId }));
      if (matching.length !== 1 || queues.length !== 1 || all.parked.some(row => row.id === options.wrapId)
        || queues[0]!.needs?.length) fail('invalid-local-state');
      return captureRetainedOriginCut({ row: matching[0]!, queue: queues[0], barriers: deleted }, check);
    };
    const initialRows = await rows(), held = select(initialRows, await barriers());
    const origin = await readRetainedWrapOrigin({ store, vault: context.vault, device: context.device, signal: scope.signal, check }, held); check();
    if (!origin || origin.purpose !== 'family-record') fail('unsupported-purpose');
    const proof = origin.origin, tuple = proof.tuple;
    // Recompute sender and recipient authority from the current accepted model,
    // independently of the authenticated historical tuple and queue receipts.
    const current = guard();
    if (tuple[2] !== current.record.familyId || tuple[4] !== context.person || tuple[5] !== context.device.pubkey) fail('invalid-local-state');
    // This device's envelope of an older record version: still owed to whoever is owed the newest, which is taken in only after it.
    if (tuple[3] !== current.record.eventId && olderRecordCopy(snapshot!, tuple, proof.senderBinding, proof.recipientBinding) === 'gone') fail('superseded');
    if (!reaches(tuple[3])) fail('invalid-configuration');
    if (proof.senderBinding !== current.senderBinding || proof.sourceDigest !== digestOf(tuple[3])) fail('invalid-local-state');
    // One made while the device's binding couldn't be read stays good once it can be, and the device proves live: the record is the same.
    const recipient = tuple[6] === 'listed-device' && current.recipients.some(value => value.role === 'device' && value.key === tuple[7])
      ? { role: tuple[6], key: tuple[7], binding: null } : [...current.recipients, ...current.listed].find(value => value.role === tuple[6] && value.key === tuple[7]);
    if (!recipient || recipient.binding !== proof.recipientBinding) fail('recipient-not-ready');
    const proveBindings = (all: Awaited<ReturnType<typeof rows>>): void => {
      for (const id of new Set([current.senderBinding, ...(recipient.binding === null ? [] : [recipient.binding])])) {
        check(); const matching = all.events.filter(row => row.id === id), fact = snapshot!.ledger.facts.get(id);
        if (matching.length !== 1 || all.parked.some(row => row.id === id) || !fact) fail('invalid-local-state');
        const row = matching[0]!, event = verifySignedEvent(parseWire(row.wire)); check();
        const tags = event && readFactTags(event);
        if (!event || event.id !== id || event.kind !== KIND_FACT || row.kind !== KIND_FACT || event.pubkey !== row.author || event.pubkey !== fact.author
          || wireJson(event) !== row.wire || !tags || tags.counter !== fact.counter || tags.tierId !== fact.tierId || row.c !== tags.counter || row.v !== tags.tierId) fail('invalid-local-state');
      }
    };
    proveBindings(initialRows);
    const finalRows = await rows(), final = select(finalRows, await barriers()); check(); proveBindings(finalRows);
    if (JSON.stringify([final.row, final.queue]) !== JSON.stringify([held.row, held.queue])) fail('invalid-local-state');
    const guarded = new Set([options.expectedRecord, tuple[3], proof.wrapId, current.senderBinding, ...(recipient.binding === null ? [] : [recipient.binding])]);
    if (final.barriers.some(row => row.type === 'event' && guarded.has(row.id))) fail('invalid-local-state');
    const afterConfiguration = deps.configuration(); check(); guard();
    if (afterConfiguration.revision !== configuration.revision) fail('invalid-configuration');
    const keyAccessRevision = context.keyAccessRevision(); check();
    return Object.freeze({ kind: 'current-record-evidence', dispatch: 'blocked', purpose: 'family-record', recordId: current.record.eventId,
      wrapId: proof.wrapId, wire: proof.wire, endpoint: options.endpoint, configurationRevision: configuration.revision,
      keyAccessRevision, transportRole: recipient.role === 'guardian-identity' ? 'identity' : 'device',
      recipient: recipient.key, senderBinding: current.senderBinding, recipientBinding: recipient.binding });
  } catch (error) {
    check();
    return { kind: 'refused', reason: error instanceof PublicationError || error instanceof RecordFanoutError ? error.reason
      : error instanceof MetaSealError || error instanceof EpochFanoutEvidenceError || error instanceof EpochFanoutInventoryError ? 'invalid-local-state' : 'storage-error' };
  }
}
