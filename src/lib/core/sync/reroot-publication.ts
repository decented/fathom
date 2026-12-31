import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, toHex } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { listedDevice, removalNamedDevices, signerOnlyDevices } from '../bindings/signer-only';
import { holdsRootOf, liveBinding } from '../keys/device-root';
import { rootKeyName } from '../keys/keyring';
import { MetaSealError } from '../keys/meta-seal';
import type { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { outboxKeyOf, type DeletedRow, type Store } from '../store/store';
import type { OutboxConfiguration } from './outbox';
import { captureEpochFanoutRows } from './epoch-fanout-retry';
import type { RecordPublicationContext } from './record-publication-entry';
import type { InspectRecordPublicationOptions, InspectRerootPublicationResult, RecordPublicationRefusal } from './record-publication-types';
import { captureRetainedOriginCut, captureRetainedOriginDevice, readRetainedMetadata, retainedHex64 } from './retained-origin-scope';
import { decodeRerootProof, REROOT_PROOF_MAX_SEALED_CHARS, rerootNamingKey, rerootProofName, transportRoleOf, type RerootProof } from './reroot-publication-evidence';
import { RecordFanoutError, wireDigest } from './record-wrap';
import { rerootRootCurrency } from './reroot-currency';
import { rerootLocksMarkerName } from './reroot-locks-marker';

interface Deps {
  context: RecordPublicationContext; scope: OpeningScope; check(): void;
  open(): boolean; writable(): boolean; snapshot(): Snapshot | null; configuration(): OutboxConfiguration;
}
class PublicationError extends Error {
  constructor(readonly reason: RecordPublicationRefusal) { super(reason); }
}
function fail(reason: RecordPublicationRefusal): never { throw new PublicationError(reason); }

/** Whether the recipient the proof names is still a rightful one under the current record and ledger (spec 04 §3, §4; 06 §5 (c)). Never a child's identity.
 * A device delivery is withheld as staging withholds it (`deviceRootRecipients`, M4 task 10): never to a signer-only device, one the record doesn't list, nor one a pending
 * or in-effect removal names, nor by a device (`self`) the record doesn't list, so a lock staged before the marker or the removal arrived is never published. */
export function recipientCurrent(snapshot: Snapshot, proof: Pick<RerootProof, 'tuple' | 'recipientBinding'>): boolean {
  const record = snapshot.ledger.record, [, , , vaultId, , person, self, role, recipient] = proof.tuple;
  const entry = record.vaults.find(value => value.vaultId === vaultId);
  if (!entry || !holdsRootOf(record, entry, person) || record.children.some(child => child.pubkey === recipient)) return false;
  if (role === 'owner-identity') return entry.pubkey === person && recipient === person;
  // A guardian still joining (listed, no vault yet, 01 §6) gets a child's root only once the record lists their vault: a lock that reached them earlier would
  // stand in their join's vault rule (04 §3) as a vault of theirs from before. They open it through the identity inbox after binding anyway (M4 task 11c part 3).
  if (role === 'guardian-identity') return entry.pubkey !== person && record.guardians.some(guardian => guardian.pubkey === recipient)
    && record.vaults.some(vault => vault.pubkey === recipient);
  if (role === 'root-hello') return recipient === (record.handoverTo ?? record.managing);
  if (signerOnlyDevices(snapshot.ledger).has(recipient) || removalNamedDevices(snapshot.ledger).has(recipient)) return false;
  return listedDevice(record, person, self) && listedDevice(record, person, recipient) && liveBinding(snapshot, recipient, person)?.binding === proof.recipientBinding;
}

/**
 * Whether the recipient the proof names has stopped being a rightful one for good (spec 05 §5 "Gift-wrap publication"): a guardian-identity lock's guardian is no
 * longer in the family, or a device delivery's device was removed, bound again (a new binding) or marked signer-only (a marker is never cleared, 06 §4), while
 * the vault and this person's hold on its root remain. Such a
 * wrap can never be sent, so it is retired and no longer holds back the facts naming its root. A contested or not yet known binding may still settle: not gone.
 * Never a root hello (a hand-over changes its recipient, and its root still needs listing) and never the owner's own lock.
 */
export function rerootRecipientGone(snapshot: Snapshot, proof: RerootProof): boolean {
  const record = snapshot.ledger.record, [, , , vaultId, , person, , role, recipient] = proof.tuple;
  const entry = record.vaults.find(value => value.vaultId === vaultId);
  if (!entry || !holdsRootOf(record, entry, person)) return false;
  if (role === 'guardian-identity') return !record.guardians.some(guardian => guardian.pubkey === recipient);
  if (role !== 'device') return false;
  const bound = snapshot.ledger.devices.get(recipient);
  // A removal not yet batched may still turn out void (02 §4): waiting, not gone. Once in effect the device is cut, which is gone.
  return bound !== undefined && (bound.person !== person || bound.cut !== null || bound.bindingFactId !== proof.recipientBinding || signerOnlyDevices(snapshot.ledger).has(recipient));
}

/** Current-head proof for one re-root wrap this device stored (identity root lock, device root delivery or root hello) to one configured relay.
 * Its sealed local origin names the role; authority is recomputed from the accepted record and ledger: this device still live-bound to its person,
 * a root holder of the vault, and the recipient still a rightful one. No writes and no relay I/O. */
export async function inspectCurrentRerootPublication(deps: Deps, options: Pick<InspectRecordPublicationOptions, 'expectedRecord' | 'wrapId' | 'endpoint'>): Promise<InspectRerootPublicationResult> {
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
    const ownReroot = async (vaultId: string, rootFp: string): Promise<boolean> => {
      const marker = await read('meta', method => (method as Store['meta']).call(store, rerootLocksMarkerName(vaultId, rootFp)));
      const keyStore = context.epoch?.keyStore; check();
      if (marker === null || !keyStore) return false;
      const bytes = await scope.acquire(() => keyStore.get(rootKeyName(vaultId, rootFp)), value => { value?.fill(0); }); check();
      return bytes instanceof Uint8Array && bytes.length === 32 && toHex(sha256(bytes)) === rootFp;
    };
    const held = select(await rows(), await barriers());
    const key = rerootNamingKey(device.secretKey); scope.defer(() => { key.fill(0); });
    const name = rerootProofName(key, held.row.id);
    const sealed = await readRetainedMetadata(store, name, REROOT_PROOF_MAX_SEALED_CHARS, scope, check);
    if (sealed === null) fail('unsupported-purpose');
    const vault = context.vault; check();
    const proof = decodeRerootProof(vault.open(name, sealed), key, name); check();
    const [, , familyId, vaultId, rootFp, person, senderDevice, role, recipient] = proof.tuple;
    if (proof.wrapId !== held.row.id || familyId !== record.familyId || person !== context.person || senderDevice !== device.pubkey) fail('invalid-local-state');
    // A later re-root replaced this root, or the record already lists a hello's root: never this wrap's to publish again (the lane retires it).
    const currency = rerootRootCurrency(record, context.epoch?.configs() ?? new Map(), vaultId, rootFp, role); check();
    if (currency === 'superseded') fail('superseded');
    // Nothing names the root yet: this device's own re-root (its marker, committed with the locks) of a root it holds is current, so its locks and deliveries go
    // out before anything names the root (spec 04 §6 step 4; the fact naming it waits for them, 05 §5).
    if (currency === 'unknown' && !(await ownReroot(vaultId, rootFp))) fail('recipient-not-ready');
    // A hello stored while this device was not bound live has no sender binding in its origin: the current one is checked instead.
    if (proof.senderBinding !== null && proof.senderBinding !== sender.binding) fail('sender-not-bound');
    const row = held.row;
    if (row.kind !== 1059 || row.authored !== false || (row.imported !== undefined && row.imported !== false) || row.v !== null || row.c !== null) fail('invalid-local-state');
    const event = verifySignedEvent(parseWire(row.wire)); check();
    if (!event || event.id !== row.id || event.kind !== 1059 || event.pubkey !== row.author || wireJson(event) !== row.wire
      || JSON.stringify(event.tags) !== JSON.stringify([['p', recipient]]) || wireDigest(row.wire) !== proof.wireDigest) fail('invalid-local-state');
    // A recipient gone for good (a guardian removed, a device unbound or bound again) never becomes ready: the lane retires the wrap.
    if (!recipientCurrent(snapshot, proof)) fail(rerootRecipientGone(snapshot, proof) ? 'superseded' : 'recipient-not-ready');
    const guarded = new Set([row.id, sender.binding, ...(proof.recipientBinding === null ? [] : [proof.recipientBinding])]);
    const final = select(await rows(), await barriers()); check();
    if (JSON.stringify([final.row, final.queue]) !== JSON.stringify([held.row, held.queue])) fail('invalid-local-state');
    if (final.barriers.some(barrier => barrier.type === 'event' && guarded.has(barrier.id))) fail('invalid-local-state');
    if (deps.snapshot() !== snapshot) fail('stale-record');
    const after = deps.configuration(); check();
    if (after.revision !== configuration.revision) fail('invalid-configuration');
    const keyAccessRevision = context.keyAccessRevision(); check();
    if (!HEX64.test(record.eventId)) fail('invalid-local-state');
    return Object.freeze({ kind: 'current-reroot-evidence', dispatch: 'blocked', purpose: 're-root', recordId: record.eventId,
      wrapId: row.id, wire: row.wire, endpoint: options.endpoint, configurationRevision: configuration.revision, keyAccessRevision,
      transportRole: transportRoleOf(role), recipient, senderBinding: sender.binding, recipientBinding: proof.recipientBinding });
  } catch (error) {
    check();
    return { kind: 'refused', reason: error instanceof PublicationError || error instanceof RecordFanoutError ? error.reason
      : error instanceof MetaSealError ? 'invalid-local-state' : 'storage-error' };
  }
}
