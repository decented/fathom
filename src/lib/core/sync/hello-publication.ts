import { itemKey } from '../model/context';
import { HEX64 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { liveBinding } from '../keys/device-root';
import { MetaSealError } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { outboxKeyOf, type DeletedRow, type Store } from '../store/store';
import type { OutboxConfiguration } from './outbox';
import { captureEpochFanoutRows } from './epoch-fanout-retry';
import type { RecordPublicationContext } from './record-publication-entry';
import type { InspectHelloPublicationResult, InspectRecordPublicationOptions, RecordPublicationRefusal } from './record-publication-types';
import { captureRetainedOriginCut, captureRetainedOriginDevice, readRetainedMetadata, retainedHex64 } from './retained-origin-scope';
import { decodeHelloProof, HELLO_PROOF_MAX_SEALED_CHARS, helloNamingKey, helloProofName, type HelloProof } from './hello-publication-evidence';
import { RecordFanoutError, wireDigest } from './record-wrap';

interface Deps {
  context: RecordPublicationContext; scope: OpeningScope; check(): void;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; configuration(): OutboxConfiguration;
}
class PublicationError extends Error {
  constructor(readonly reason: RecordPublicationRefusal) { super(reason); }
}
function fail(reason: RecordPublicationRefusal): never { throw new PublicationError(reason); }

/**
 * Whether a stored `devices` hello can never be sent usefully again (spec 06 §5 (d)): the record already lists the device for the member, the device's binding
 * to the member is gone (removed, or bound to someone else), or the managing guardian it is addressed to is no longer the one to act (a hand-over: a new hello is
 * then stored for the new one). A binding not yet known is not gone.
 */
export function helloSuperseded(snapshot: Snapshot, proof: HelloProof): boolean {
  const record = snapshot.ledger.record, [kind, , , member, , recipient, add] = proof.tuple;
  // A chain copy for a joining guardian (M4 task 11c): wanted while this person manages, the recipient is a guardian the record lists no device for, and the
  // version is in the accepted chain.
  if (kind === 'child-concern') {
    const entry = snapshot.model.items.get(itemKey(member, add, 'entry'))?.result.state;
    return !record.children.some(c => c.pubkey === member) || !record.guardians.some(g => g.pubkey === recipient)
      || !entry || entry.tombstoned || entry.fields.mode !== 'guided_ai';
  }
  if (kind === 'guardian-chain') return (record.handoverTo ?? record.managing) !== member || !record.guardians.some(guardian => guardian.pubkey === recipient)
    || (record.devices[recipient] ?? []).length > 0 || !snapshot.records.some(value => value.eventId === add);
  if ((record.devices[member] ?? []).includes(add)) return true;
  if (recipient !== (record.handoverTo ?? record.managing)) return true;
  // Not bound live to the member any more: bound to someone else, removed, or contested (a binding in conflict is not bound live, 05 §5).
  if (snapshot.ledger.conflicts.has(add)) return true;
  const bound = snapshot.ledger.devices.get(add);
  return bound !== undefined && (bound.person !== member || bound.cut !== null || bound.cuts.length > 0);
}

/** Current-head proof for one `devices` hello this device stored, to one configured relay, on the identity channel. Its sealed local origin names the member, the
 * added device and the managing guardian; authority is recomputed: this device still live-bound to its person (the member), the hello still wanted. No writes. */
export async function inspectCurrentHelloPublication(deps: Deps, options: Pick<InspectRecordPublicationOptions, 'expectedRecord' | 'wrapId' | 'endpoint'>): Promise<InspectHelloPublicationResult> {
  const { context, scope, check } = deps, store = context.rawStore;
  try {
    check();
    if (!deps.open()) fail('closed');
    if (!deps.writable()) fail('not-writer');
    const snapshot = deps.snapshot(); check();
    if (!snapshot) fail('no-family');
    const record = snapshot.ledger.record;
    if (record.eventId !== options.expectedRecord) fail('stale-record');
    if (record.storage.mode !== 2) fail('not-mode2');
    const configuration = deps.configuration(); check();
    if (configuration.mode !== 2 || configuration.invalid.some(value => value.role === 'relay')
      || !configuration.relays.some(target => target.id === options.endpoint && target.url === options.endpoint)) fail('invalid-configuration');
    const device = captureRetainedOriginDevice(context.device, scope, check);
    const sender = liveBinding(snapshot, device.pubkey, context.person);
    if (!sender) fail('sender-not-bound');
    const read = async <T>(name: keyof Store, start: (method: unknown) => Promise<T>): Promise<T> => {
      check(); const method = store[name]; check(); const result = await scope.wait(() => start(method)); check(); return result;
    };
    const rows = async () => captureEpochFanoutRows(await read('readAll', method => (method as Store['readAll']).call(store)), check);
    const barriers = async (): Promise<DeletedRow[]> => {
      const raw = await read('deletedRows', method => (method as Store['deletedRows']).call(store));
      if (!Array.isArray(raw) || raw.length > 16384) fail('invalid-local-state');
      return raw.map(row => { if ((row.type !== 'event' && row.type !== 'blob') || !retainedHex64(row.id)) fail('invalid-local-state'); return { ...row }; });
    };
    const select = (all: Awaited<ReturnType<typeof rows>>, deleted: DeletedRow[]) => {
      check(); const matching = all.events.filter(row => row.id === options.wrapId);
      const queues = all.outbox.filter(row => row.id === outboxKeyOf({ type: 'event', ref: options.wrapId }));
      if (matching.length !== 1 || queues.length !== 1 || all.parked.some(row => row.id === options.wrapId) || queues[0]!.needs?.length) fail('invalid-local-state');
      return captureRetainedOriginCut({ row: matching[0]!, queue: queues[0], barriers: deleted }, check);
    };
    const held = select(await rows(), await barriers());
    const key = helloNamingKey(device.secretKey); scope.defer(() => { key.fill(0); });
    const name = helloProofName(key, held.row.id);
    const sealed = await readRetainedMetadata(store, name, HELLO_PROOF_MAX_SEALED_CHARS, scope, check);
    if (sealed === null) fail('unsupported-purpose');
    const vault = context.vault; check();
    const proof = decodeHelloProof(vault.open(name, sealed), key, name); check();
    const [, , familyId, member, senderDevice, recipient] = proof.tuple;
    if (proof.wrapId !== held.row.id || familyId !== record.familyId || member !== context.person || senderDevice !== device.pubkey) fail('invalid-local-state');
    // A chain copy (guardian-chain.ts) carries an accepted record version, so it is the same outer as any record envelope: one `p` tag to the recipient.
    if (helloSuperseded(snapshot, proof)) fail('superseded');
    if (proof.senderBinding !== sender.binding) fail('sender-not-bound');
    const row = held.row;
    if (row.kind !== 1059 || row.authored !== false || (row.imported !== undefined && row.imported !== false) || row.v !== null || row.c !== null) fail('invalid-local-state');
    const event = verifySignedEvent(parseWire(row.wire)); check();
    if (!event || event.id !== row.id || event.kind !== 1059 || event.pubkey !== row.author || wireJson(event) !== row.wire
      || JSON.stringify(event.tags) !== JSON.stringify([['p', recipient]]) || wireDigest(row.wire) !== proof.wireDigest) fail('invalid-local-state');
    const final = select(await rows(), await barriers()); check();
    if (JSON.stringify([final.row, final.queue]) !== JSON.stringify([held.row, held.queue])) fail('invalid-local-state');
    if (final.barriers.some(barrier => barrier.type === 'event' && (barrier.id === row.id || barrier.id === sender.binding))) fail('invalid-local-state');
    if (deps.snapshot() !== snapshot) fail('stale-record');
    const after = deps.configuration(); check();
    if (after.revision !== configuration.revision) fail('invalid-configuration');
    const keyAccessRevision = context.keyAccessRevision(); check();
    if (!HEX64.test(record.eventId)) fail('invalid-local-state');
    return Object.freeze({ kind: 'current-hello-evidence', dispatch: 'blocked', purpose: 'devices-hello', recordId: record.eventId,
      wrapId: row.id, wire: row.wire, endpoint: options.endpoint, configurationRevision: configuration.revision, keyAccessRevision,
      transportRole: 'identity', recipient, senderBinding: sender.binding, recipientBinding: null });
  } catch (error) {
    check();
    return { kind: 'refused', reason: error instanceof PublicationError || error instanceof RecordFanoutError ? error.reason
      : error instanceof MetaSealError ? 'invalid-local-state' : 'storage-error' };
  }
}
