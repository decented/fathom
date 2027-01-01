import { HEX32, HEX64, toHex, utf8 } from './bytes';
import { removedHere } from './bindings/signer-only';
import { familyDevices, type FoundRemoval, keepRemovals, KEPT_REMOVALS_NAME, type KeptRemoval, readKeptRemovals, signedRemoval, writeKeptRemovals } from './bindings/kept-removals';
import { EVENT_PUBLISH_MAX_BYTES } from './sync/publish-limit';
import { sha256 } from '@noble/hashes/sha2.js';
import { trustStored, type VerifiedEvent, type VerifyCache, verifySignedEvent } from './events/event';
import { clampCreatedAt, type DeviceKey, KIND_FACT, readFactTags } from './events/fact-event';
import { parseBatch } from './batches/batch';
import type { ConfirmRemovalsResult, RemovalToConfirm } from './pipeline/readable-removal';
import { createSignQueue, type QueueItem, type SignQueue } from './batches/sign-queue';
import { allowedSigners, childRootLockTargets, familyViewOf, farewellRecord, type FamilyRecord, KIND_FAMILY_RECORD, syncBefore } from './family/record';
import { batchDue, batchQueueId, latestRelaySec, nextBatchTemplate, storeKV } from './pipeline/batching';
import { canRead, oneKey, type OpenResult, UnreadableMemo } from './events/seal';
import { parseWire, wireJson } from './events/wire';
import { type KeyRing, loadKeyRing, rootKeyName, acceptedKeyPrimitives, storeRoot } from './keys/keyring';
import type { ProofBuildResult, ProofSelection } from './proof/format';
import { buildRootHello, buildRootLock } from './keys/root-lock';
import { deviceRootRecipients, type DeviceRootVerdict, holdsRootOf, judgeDeviceRoot, judgeRootHello, liveBinding, type RootHelloVerdict, withheldRootDevices } from './keys/device-root';
import { reminderIdKey } from './keys/reminder-id-key';
import { rerootNamingKey, rerootProofName, type RerootProof, type RerootRole } from './sync/reroot-publication-evidence';
import { decodeRerootWithheld, decodeRerootLocksMarker, encodeRerootLocksMarker, encodeRerootWithheld, guardianLocksMarkerName, REROOT_WITHHELD_META_PREFIX, rerootLocksMarkerName, rerootWithheldMarkerName } from './sync/reroot-locks-marker';
import { wireDigest } from './sync/record-wrap';
import { buildDeviceSetupRoot, DEVICE_SETUP_ENVELOPE_MAX_BYTES, openDeviceSetupMessage } from './sync/device-setup-message';
import { currentRootFp, parseVaultConfig } from './keys/ring-metadata';
import { rootUndecided } from './keys/root-notes';
import { markRootRead, rootsOnlyRead } from './keys/roots-read';
import { newId, parseEpochId, rootFingerprint } from './keys/vault';
import { isPlainObject } from './facts/content';
import { configsKey, foldedConfigs, rootsLeftOut } from './keys/vault-configs';
import { DEVICE_SETUP_META_PREFIX, isSealedMetaName, type MetaVault, openMetaVault, PCAL_FOLLOW_META_PREFIX, PCAL_PUB_META_PREFIX, sealedMetaStore } from './keys/meta-seal';
import type { Clock, Held, IdentitySigner, KeyStore, Locks, Rng } from './ports';
import { applyDeletions, liftBarrier } from './pipeline/deletion';
import { admit, claimedIds, notWriter, type ReceiveResult } from './pipeline/receive';
import { firstRoot } from './model/first-root';
import type { ErasedFact } from './model/ledger';
import { rebuild, reconcile, type Snapshot } from './pipeline/rebuild';
import type { CloseChildOptions, CloseChildResult, RecoverOptions, RecoverResult, SelfBindResult } from './pipeline/recover';
import { RESTORE_MARKER } from './pipeline/recovery-meta';
import { SETUP_ERASURE_HOLD_LIMIT, SETUP_ERASURE_HOLD_PREFIX, setupErasureHolds } from './pipeline/setup-erasure-hold';
import type { SaveManyResult, SaveRequest, SaveResult, SealedFact, SessionInternals } from './pipeline/save';
import type { TierName } from './facts/authority';
import type { FactType } from './facts/types';
import { itemKey } from './model/model';
import { barrierKeyOf, blobMetadataReceipts, dbName, outboxKeyOf, type OutboxRow, type BlobRow, type DeletedRow, type EventRow, META, type ParkedRow, type Store, type Write } from './store/store';
import { planOutboxV2, readStoreSchema } from './store/outbox-migration';
import { applyToRows, isEmptyWrite, mergeWrites, type Rows } from './store/write';
import { type AttemptToken, type EndpointCodec, type OutboxSessionPort } from './sync/outbox';
import { createRemovalQueue, removalRequests, type RemovalQueue } from './sync/removal-queue';
import { type HelloKey, type HelloKeys, helloKeysNow, noteHelloKey, waitingKeys } from './sync/hello-keys';
import { createSessionOutbox, sessionOutboxConfiguration, type OutboxMediaPolicy, type OutboxRepairRelays, type SessionOutbox, type SeedOutboxHistoryOptions, type SeedOutboxHistoryResult, type WrapPublicationPort } from './sync/outbox-session';
import type { PrepareFactRepairOptions, PrepareFactRepairResult } from './sync/fact-repair-types';
import type { PrepareMediaRepairOptions, PrepareMediaRepairResult } from './sync/media-repair-types';
import { createDeviceAuth, type RelayAuthInput, type RelayAuthResult } from './sync/device-auth';
import { OpeningScope } from './opening';
import type { RetireSupersededOptions, RetireSupersededResult } from './sync/record-publication-types';
import type { EnsureRecordFanoutOptions, RecordFanoutResult, RecordFanoutRefusal } from './sync/record-fanout-types';
import type { BlobUploadAuthOperation, BlobUploadAuthResult } from './sync/blob-upload-auth-types';
import type { FiniteReceiveGuard } from './sync/finite-receive';
import type { EpochHandoverCarried } from './sync/epoch-handover';
import type { SessionWorkGuard } from './sync/session-work-guard';
type FiniteReceiver = ReturnType<typeof import('./sync/finite-receive')['createFiniteReceiver']>;
import type { OpenFiniteFactReceiveOptions, OpenFiniteFactReceiveResult } from './sync/finite-receive-types';
import { captureFiniteFactOptions } from './sync/requested-fact-ids';
import type { AcceptDeviceRecordEnvelopeOptions, AcceptDeviceRecordEnvelopeResult } from './sync/device-record-envelope-types';
import type { OpenedIdentityWrap } from './sync/identity-wrap';
import type { AcceptDeviceEpochEnvelopeOptions, AcceptDeviceEpochEnvelopeResult } from './sync/device-epoch-envelope-types';
import { createEpochFanoutEntry } from './sync/epoch-fanout-entry';
import { createRecordFanoutEntry } from './sync/record-fanout-entry';
import type { EnsureFamilyEpochFanoutOptions, FamilyEpochFanoutResult } from './sync/epoch-fanout-types';
import type { DeliveredEpochsRead } from './sync/epoch-delivered';
import { createDeviceSetupSourceEntry } from './sync/device-setup-source-entry';
import type { AcceptChildDeviceSetupHelloResult, ChildDeviceSetupPacketResult, ChildSetupCeremony, ChildSetupDeps, ConfirmChildDeviceSetupResult, IssueChildDeviceSetupResult } from './sync/child-device-setup-source';
import type { CheckDeviceSetupSourceResult, ReadDeviceSetupSourcePacketResult, InspectDeviceSetupSourcePreparationsResult, AcceptDeviceSetupSourceHelloOptions, AcceptDeviceSetupSourceHelloResult, CancelDeviceSetupSourceOptions, CancelDeviceSetupSourceResult, ConfirmDeviceSetupSourceOptions, ConfirmDeviceSetupSourceResult, DeviceSetupCandidateHandle, DeviceSetupCeremonyHandle, DeviceSetupSourceResult, IssueDeviceSetupSourceOptions, IssueDeviceSetupSourceResult, StageDeviceSetupSourceOptions, StageDeviceSetupSourceResult } from './sync/device-setup-source-types';
type DeviceSetupSourceOwner = ReturnType<typeof import('./sync/device-setup-source-owner')['createDeviceSetupSourceOwner']>;

/**
 * What asking for a batch answers. `signed` means the batch fact has been saved, and every caller reads it so. `held` is never stored: the item is signed in the queue and its fact stands aside for a device set-up
 * (`FathomDeps.batchSaveHeld`), so nothing is saved yet and no signer is being waited on. A caller that needs the batch in the ledger comes back, as it does for `requested`.
 */
export type BatchAnswer = Omit<QueueItem, 'state'> & { state: QueueItem['state'] | 'held' };

export interface FathomDeps {
  /**
   * True while a device set-up's source ceremony is open on this session (the runtime's `holdSessionFact`). A signed batch then stays signed in the queue: a code lasts only as long as the snapshot it was issued on
   * (device-setup-source-leases.ts), so saving the fact would end the ceremony. It is asked here, not counted in the core, so a core swapped in during a hold is held too. A child's session has no such hold.
   */
  localProfiles?(): Promise<readonly import('./sync/local-concern').LocalRecipient[]>;
  batchSaveHeld?(): boolean;
  /** Private observation only: initial real operations/late disposal, not the
   * returned facade's lifetime or any profile/phase/writer permission. */
  observeOpeningRetirement?(actual: Promise<void>): void;
  /** Explicit transport composition; absent means no endpoint dispatch. */
  outboxEndpoints?: EndpointCodec;
  outboxMediaPolicy?: OutboxMediaPolicy;
  /** The relays storage changes left in the last 30 days (spec 05 §1): repair-only, never live or ordinary publication targets. */
  outboxRepairRelays?: OutboxRepairRelays;
  /** Whether a restore is finishing (spec 05 §6): the catch-up's read may then answer a relay's AUTH though this device isn't bound yet. */
  restoring?(): boolean;
  /** Cancels provisional opening resources; detached after a successful facade handoff. */
  signal?: AbortSignal;
  /** Trusted app registry check; physically awaited inside the native writer before ordinary loading. */
  checkProfileOpening?: () => Promise<void>;
  store: Store;
  keyStore: KeyStore;
  locks: Locks;
  clock: Clock;
  rng: Rng;
  device: DeviceKey;
  /** The person this device belongs to (their identity pubkey): gift wraps addressed to it are kept (spec 05 §6 step 2). */
  person: string;
  signer: IdentitySigner | null;
  /** Told once per fact of a fault in this build's own check of it (`LedgerOptions.onError`): for a developer, without the fact's content. */
  onError?: (error: Error) => void;
  /** Waits `ms` (the app passes its timers; core has none). Used only while a reader waits for a writer's new `meta` key; absent means a bare yield. */
  pause?: (ms: number) => Promise<void>;
  /**
   * How long `close` waits for a write in flight (spec 15 §3-§4: closing clears memory), measured with `pause`. Past it the
   * session zeroes its keys anyway and the stuck write fails with `no-key` if it ever resumes. Default `CLOSE_WAIT_MS`.
   * Without `pause` core has no clock, so `close` waits for the write however long it takes.
   */
  closeWaitMs?: number;
  /**
   * Test seam. The memo of facts that could not be opened (spec 05 §4); the session makes its own when absent. `null` turns the
   * session-wide memo off (a rebuild still shares one between its own steps), with identical results.
   */
  unreadableMemo?: UnreadableMemo | null;
}

/** How long `close` waits for a hung write before it zeroes the keys anyway (needs `FathomDeps.pause`). */
export const CLOSE_WAIT_MS = 5000;

/**
 * Restore's import (spec 05 §9 Restore): `receive`, except that every gift wrap is kept as stored whoever it is
 * addressed to (the round trip is byte for byte, and child-identity root locks exist nowhere else). A wrap is still
 * fully verified, checked against the barrier and deduplicated. Keyed by a symbol the public index does not export, so
 * only `restore` (by its module path) reaches it; the relay path keeps the addressee rule (06 §1).
 */
export const IMPORT_EXPORT_LINES: unique symbol = Symbol('fathom.importExportLines');
/** The key of `Fathom`'s commit through the session's guarded store view; used by `restore` only (spec 15 §3 "A write that resumes afterwards fails"). */
export const SESSION_COMMIT: unique symbol = Symbol('fathom.sessionCommit');

/** What one settle erased (spec 05 §7): event ids and blob hashes are separate key spaces, so they are reported apart. */
export interface ErasedIds {
  events: string[];
  blobs: string[];
}

export interface SaveManyOptions {
  /** Opted-in child AI session, stored atomically with its new entry. */
  concern?: import('./sync/concern-send').DraftConcern;
  expectedRecord?: string;
  expectedItems?: readonly { vaultOwner: string; item: string; type: FactType; factIds: readonly string[] | null }[];
  /** Exact accepted item set for a direct string-valued relation, including tombstoned states.
   * Detects related items added after an editor captured its individual item versions. */
  expectedRelatedItems?: readonly { vaultOwner: string; type: FactType; field: string; value: string; items: readonly { item: string; factIds: readonly string[] }[] }[];
  /** Asked with the write lock held, right before the save: false saves nothing (`stale-item`). For what rests on more than an item's versions, as a removal's cut does. */
  still?(): boolean;
}

export interface Fathom {
  /** Private shared calendars (spec 09 B.8): the sealed read keys of one follow (`pcal-follow:<32-hex follow id>`), local only, never exported, synced or sent. Null when there are none or the session is closed. */
  privateCalendarKeys(followId: string): Promise<string | null>;
  /** Writes those keys, or deletes them with null. False when this session cannot write (closed, wiped, or not the writer). */
  setPrivateCalendarKeys(followId: string, value: string | null): Promise<boolean>;
  /** Private shared calendars, publishing (spec 09 B.4): this device's sealed record for one share (`pcal-pub:<32-hex share item id>`), local only, never exported, synced or sent. */
  privateCalendarRecord(shareItem: string): Promise<string | null>;
  /** Writes that record, or deletes it with null. False when this session cannot write. */
  setPrivateCalendarRecord(shareItem: string, value: string | null): Promise<boolean>;
  localConcernCopies(factId: string): Promise<{
    copies: readonly import('./sync/local-concern').LocalCopy[];
    published(): Promise<void>;
  } | null>;
  acceptLocalConcern(id: string, wire: string, signal?: AbortSignal): Promise<'settled' | 'pending' | 'busy' | 'discard'>;
  prepareJournalConcern(value: {entry:string; note:string}, feature?: 'log_turn' | 'entry_wrap'): Promise<import('./sync/concern-send').DraftConcern | null>;
  /** Read-only protected bound-source selections; never a staging or writer grant. */
  inspectDeviceSetupSourcePreparations(options?: IssueDeviceSetupSourceOptions): Promise<InspectDeviceSetupSourcePreparationsResult>;
  /** Reprove and read bounded target ciphertext; no publication or delivery credit. */
  readDeviceSetupSourcePacket(bindingFact: string, options?: IssueDeviceSetupSourceOptions): Promise<ReadDeviceSetupSourcePacketResult>;
  /** Persists a short-lived same-person adult setup QR locally before disclosure; no transport activation. */
  checkDeviceSetupSource(options?: IssueDeviceSetupSourceOptions): Promise<CheckDeviceSetupSourceResult>;
  issueDeviceSetupSource(options?: IssueDeviceSetupSourceOptions): Promise<IssueDeviceSetupSourceResult>;
  /** Fully verifies a local signed hello before persisting its first candidate and exposing check words. */
  acceptDeviceSetupSourceHello(wire: string, options?: AcceptDeviceSetupSourceHelloOptions): Promise<AcceptDeviceSetupSourceHelloResult>;
  /** Durably aborts the exact unconfirmed ceremony, including a retired handle; never undoes binding. */
  cancelDeviceSetupSource(ceremony: DeviceSetupCeremonyHandle, options?: CancelDeviceSetupSourceOptions): Promise<CancelDeviceSetupSourceResult>;
  /** Explicit same-person check-word confirmation; binding and spent journal commit atomically. */
  confirmDeviceSetupSource(candidate: DeviceSetupCandidateHandle, options?: ConfirmDeviceSetupSourceOptions): Promise<ConfirmDeviceSetupSourceResult>;
  /** Fresh local blocked root/record/directory staging; no publication or remote completion. */
  stageDeviceSetupSource(bindingFact: string, options?: StageDeviceSetupSourceOptions): Promise<StageDeviceSetupSourceResult>;
  /** Explicit local device-addressed signed-record reception against this already-trusted family. */
  acceptDeviceRecordEnvelope(wire: string, options: AcceptDeviceRecordEnvelopeOptions): Promise<AcceptDeviceRecordEnvelopeResult>;
  /** Explicit current-bound adult fixed-family epoch reception, with durable acceptance separate from refold. */
  acceptDeviceEpochEnvelope(wire: string, options: AcceptDeviceEpochEnvelopeOptions): Promise<AcceptDeviceEpochEnvelopeResult>;
  /** Of these ids, the gift wraps this device holds, exactly as stored: a delivery it could not take in when it came is offered again from here (spec 05 §6). */
  heldWraps(ids: readonly string[]): Promise<{ id: string; wire: string }[]>;
  /** The key messages held beside a different key (spec 04 §5), from devices that still count: offered again when a removal comes and after a reopening, whatever the relays still have. */
  heldKeyMessages(): Promise<{ id: string; wire: string }[]>;
  /** The newest key messages stored here, to be offered once more after the update that notes who brought each key (spec 04 §5); null once `storedKeysOffered` has said that it was done. */
  storedKeyMessages(): Promise<{ id: string; wire: string }[] | null>;
  storedKeysOffered(): Promise<void>;
  /**
   * Keeps signed identity removals (4469) on this device, each with the device it came from (this one's own key for one just signed here). They count from then on, also where no fact that carries
   * them is here or can be saved (spec 02 §4 "Kept removals"). What isn't a signed 4469 is left out. True if any was new.
   */
  keepRemovals(found: readonly FoundRemoval[]): Promise<boolean>;
  /**
   * Takes in notices of removals (4470, spec 02 §4 "Notices") read from a relay: the removal in each is kept as `keepRemovals` keeps it, as from the device that signed the notice. What isn't a
   * notice of this family, or is signed by a device this one doesn't ask for (`noticeAuthors`), is left out. True if any removal was new.
   */
  receiveNotices(raws: readonly unknown[]): Promise<boolean>;
  /** The devices whose notices of removals this one asks the relays for: every one any version of the record here lists or listed, for anybody; its own;
   * and, 256 at most, the keys in waiting hellos and the devices only a version that lost names. `turn`: of those last two only the ones whose turn it is (`WAITING_A_TURN`); left out, all. */
  noticeAuthors(turn?: number): string[];
  /** The identity removals kept here, whether or not they count now. */
  keptRemovals(): readonly KeptRemoval[];
  /** The devices those came from, for the screens. */
  heldKeyDevices(): Promise<string[]>;
  /** A self-binding `devices` hello that waits for the identity removals of the member's listed devices: this device then fetches the facts of the key it names, which carry them (spec 02 §2),
   * though the record doesn't list it. Judged here, and again at every use; one key per member, in this session's memory. A fetch hint: it binds nothing. True when what this device fetches changed. */
  followHello(hello: HelloKey): boolean;
  /** That hello has ended (listed, declined, settled): its key is followed no longer. */
  endHello(device: string): void;
  /** The keys followed now, by member. */
  followedKeys(): { member: string; device: string }[];
  /** Explicit fixed facts-only query authority; no transport/runtime activation. */
  openFiniteFactReceive(options: OpenFiniteFactReceiveOptions): Promise<OpenFiniteFactReceiveResult>;
  /** Guarded local queue projection/preparation/completion; this facade performs no network I/O. */
  outbox(): OutboxSessionPort;
  /** The NIP-09 deletions and Blossom deletes this device owes for what it erased (spec 05 §7); local only, the publish lane sends them. */
  removals(): RemovalQueue;
  /** Explicit local insertion of missing accepted-history queue rows; never starts networking. */
  seedOutboxHistory(options: SeedOutboxHistoryOptions): Promise<SeedOutboxHistoryResult>;
  /** Prepares one eligible queued fact for explicit repair; no receipt reset or network grant. */
  prepareFactRepair(options: PrepareFactRepairOptions): Promise<PrepareFactRepairResult>;
  /** Deliberate local preparation of one held ciphertext re-upload; no network. */
  prepareMediaRepair(options: PrepareMediaRepairOptions): Promise<PrepareMediaRepairResult>;
  /** Spec 05 §6: puts this device's notices of removals that this relay took and has lost (`held`: those it has) back in the queue for it. How many. */
  offerNoticesAgain(endpoint: string, held: ReadonlySet<string>): Promise<number>;
  /** The publish lane's gift-wrap view (spec 05 §5–6): prepare and dispatch one staged record or owner-family epoch wrap to one relay, with a fresh proof each time. */
  wrapPublication(): WrapPublicationPort;
  /** Stages accepted predecessor settings under the current farewell authority; never ordinary history or received wraps. */
  ensureRecordHistory(options: EnsureRecordFanoutOptions): Promise<RecordFanoutResult>;
  /** Stages fresh envelopes of this exact accepted record locally; the publish lane dispatches them through `wrapPublication`. */
  ensureRecordFanout(options: EnsureRecordFanoutOptions): Promise<RecordFanoutResult>;
  /** Stages complete own-family epoch history to accepted other-adult devices locally; dispatch stays blocked. */
  ensureFamilyEpochFanout(options: EnsureFamilyEpochFanoutOptions): Promise<FamilyEpochFanoutResult>;
  /** The `own` tier of every child with a link from this guardian, staged for that child's devices (04 §5, M4 task 10); same options and results. */
  ensureChildEpochFanout(options: EnsureFamilyEpochFanoutOptions): Promise<FamilyEpochFanoutResult>;
  /**
   * The epochs this device delivered (staged for delivery, or handed over in a child's set-up packet), by tier and recipient device, from its own sealed retry
   * evidence and hand-over records (sync/epoch-delivered.ts; 04 §6, M4 task 10, ruling F7: a device that delivered a tier's current epoch to a device a removal
   * later names rotates the tier again). Read outside the writer lock; every
   * read carries `stagingGeneration`, this session's `epochStagingGeneration` observed before the read began, so no read comes without it. Null when this
   * session is closed, not the writer, or the evidence cannot be read. Local only.
   */
  deliveredEpochs(): Promise<DeliveredEpochsRead | null>;
  /**
   * This session's epoch staging generation (04 §6): an in-memory counter, raised right after every store commit of an epoch delivery staging
   * (`ensureFamilyEpochFanout`, `ensureChildEpochFanout`: owner-family and child tiers, every caller), right after every commit of a child set-up packet's
   * hand-over records (`childDeviceSetupPacket`, ruling F7) and right after every commit of a hosted child profile's hand-over records
   * (`recordEpochHandover`, ruling F8), never by a staging or record call that commits nothing. A judgement that a delivery was not made holds only while it is
   * unchanged. Starts at 0 with each session.
   */
  epochStagingGeneration(): number;
  /**
   * Commits this device's hand-over records (sync/epoch-handover.ts, F7's format and purpose label; 04 §6, ruling F8) for what a guardian's device gives a child
   * profile it hosts: per tier, the epoch ids the profile's key store holds after the give (`carried`, at most 256 ids each, in epoch order), for the profile's
   * device `recipient`. In one turn of the writer lock: the session must be open and the writer; a name already present whose value opens is not written again
   * (one that does not open counts as absent); the missing ones are sealed and then, with no await between, committed through the raw store only while the
   * session is still on `built`, the snapshot the caller decided from, and `epochStagingGeneration` is raised right after the commit resolves. `unchanged`:
   * nothing was missing, so nothing is committed or raised. `closed`: closed or not the writer. `moved`: the snapshot is no longer `built`. `failed`: the records
   * could not be read, sealed or committed. Never throws. For a device the snapshot already names (a profile given keys before its removal, or before this
   * change), committing a record is a deliberate exception to "no hand-over record to a cut device": it is safe only because the commit raises the generation,
   * so a "not sent" judged before it is judged again (04 §6, rot24 E2).
   */
  recordEpochHandover(built: Snapshot, recipient: string, carried: readonly EpochHandoverCarried[]): Promise<'committed' | 'unchanged' | 'closed' | 'moved' | 'failed'>;
  /** Fixed short-lived device credential for this actual prepared blob token; no payload reads or networking. */
  authenticateBlobUpload(token: AttemptToken, signal?: AbortSignal): Promise<BlobUploadAuthResult>;
  /** Explicit owned device credential, with physical retirement separate from logical cancellation. */
  beginBlobUploadAuthentication(token: AttemptToken, signal?: AbortSignal): BlobUploadAuthOperation;
  /** Ephemeral device-only NIP-42 capability; current normalized mode-2 relay and exact challenge only. */
  authenticateRelay(input: RelayAuthInput, signal: AbortSignal): Promise<RelayAuthResult>;
  /** Whether the farewell to the relays a switch back to mode 1 left is owed now (spec 05 §1): the same configuration the outbox sends from, so a note whose relays all normalise away owes nothing. */
  farewellOwed(): boolean;
  /** The relays that farewell contacts, canonical and sorted: only those of the accepted head's note, the same configuration the outbox sends from (so not an earlier change's, which mode 1 never contacts). Empty when no farewell is owed. Read-only. */
  farewellRelays(): readonly string[];
  /** Identity this session belongs to; capabilities cannot stand in for a different viewer. */
  readonly person: string;
  /** Changes after explicit key refresh and across session opens, even when the record stays the same. */
  readonly keyAccessRevision: string;
  /** A fresh copy of this profile's reminder-id key (HMAC key, derived from the device secret; nothing stored). The caller zeroes it. Throws once the session is closed. */
  reminderIdKey(): Uint8Array;
  /** Exact epoch capability of THIS session. Never infers a child's access from a guardian's root. */
  canReadEpoch(tierId: string, epochId: string): boolean;
  /** Reload newly provisioned keys under the writer lock and retry parked facts. */
  refreshKeys(): Promise<void>;
  /** False when another tab holds the writer lock (spec 05 §4); `save` and `receive` then return `not-writer`. */
  readonly writable: boolean;
  /** Immutable; replaced after every change, never patched. Null while there is no family, and after `close` (spec 15 §3). */
  snapshot(): Snapshot | null;
  subscribe(fn: (s: Snapshot | null) => void): () => void;
  setFamily(args: { anchor: string; familyId: string; records: readonly VerifiedEvent[] }): Promise<void>;
  receive(raws: readonly unknown[]): Promise<ReceiveResult>;
  save(req: SaveRequest): Promise<SaveResult>;
  /** Several facts in one write: consecutive counters, one candidate check, one commit (spec 03 §2, 05 §3). With expectedRecord, refuse stale-family-record under
   * the write lock before sealing or committing if the accepted family base changed while the caller confirmed or signed a whole-record change. */
  saveMany(reqs: readonly SaveRequest[], opts?: SaveManyOptions): Promise<SaveManyResult>;
  /** Whether a batch is due now (spec 03 §3: 24 hours since the last, or 200 unbatched facts; also a batch already signed for the next position, once per session, because saving it asks nothing). False without a family. */
  batchDue(): Promise<boolean>;
  /**
   * Asks for the device's next batch (spec 03 §3) and returns its sign-queue item, or null when the session is
   * read-only, has no signer or family, or nothing is left to batch. The template is built once per position
   * (`batch:<device>:<n>`) and kept: asking again returns the same item without building another, so retries are
   * byte-identical and a refused item is left alone. It also drains the queue, and when an item has come back signed
   * (now, or on an earlier call that the signer answered late) saves it as a `batch` fact. n advances only when that
   * fact is saved, so calling again is how a batch signed late is picked up.
   */
  requestBatch(): Promise<BatchAnswer | null>;
  /**
   * Resolves once the write lock has passed everything queued for it when this was called, so a save already on its way has landed. It waits for no signer: `requestBatch` asks the signer with no lock held.
   */
  writeQueuePassed(): Promise<void>;
  /**
   * The person asked to retry a refused batch (spec 03 §3: a refusal is retried only when the person asks; a new template
   * is built only then). When the item for position `n` (default: the next one) is `rejected`, it is replaced by a freshly
   * built template under the same id, and then handled as `requestBatch` does. An item for a position the chain has
   * moved past is returned unchanged.
   */
  retryBatch(n?: number): Promise<BatchAnswer | null>;
  /**
   * Recovery after restore (spec 02 §2 case 2, 05 §9) with the identity `signer`; use `recover` (pipeline/recover.ts).
   * `waiting-for-signer` until every signature is in, and nothing is stored before then.
   */
  recover(signer: IdentitySigner, opts?: RecoverOptions): Promise<RecoverResult>;
  /** The identity's own removal (4469) of devices already being removed, signed and saved where every phone that could take one of them for live can read it (spec 02 §4, 04 §6; pipeline/readable-removal.ts).
   * `signer`: the identity, for a session opened without one. `together`: none counts before all are signed. */
  confirmRemovals(wanted: readonly RemovalToConfirm[], again?: boolean, o?: { signer?: IdentitySigner; together?: boolean }): Promise<ConfirmRemovalsResult>;
  /** The devices that an unfinished removal on this device says stay removed (spec 02 §4), in place of those named before: no root, key or record version is sent to one, whatever the ledger says of it. It hides
   * nothing and takes nothing back. Not kept here: the app names them again when it opens, for as long as that removal is under way. */
  holdBack(devices: readonly string[]): void;
  /** Beside those: every device of a child's that one of `makers` set up and that isn't among `known` is sent nothing either, from the moment it shows (spec 02 §2 "A child's device that can't be seen yet"). Not
   * kept here: the app names them again when it opens. */
  holdUnseen(seen: { readonly makers: readonly string[]; readonly known: readonly string[] } | null): void;
  /** Whether such a removal is there for `device` (false while the signature is missing). */
  removalReadable(device: string, person: string): Promise<boolean>;
  /**
   * Self-binding of a first device (spec 02 §2 case 1, 03 §3) with the session's identity signer: this device's `device`
   * fact and the identity batch covering it are stored together, because a lone first `device` fact is parked
   * (`unknown-device`). Only for a device that isn't bound yet (`already-bound` otherwise). `waiting-for-signer` when
   * the signer hasn't answered, with nothing stored; call again later to complete (the request is kept byte-identical).
   * Also `no-signer`, `no-family`, `signer-not-allowed`, `signer-refused`, `not-writer`.
   */
  selfBind(args: { label: string; platform: string }): Promise<SelfBindResult>;
  /**
   * A linked guardian closes and removes a child's `device` (spec 02 §2 "Closing batches are chained", §4 rule 7, 06 §4 batch row) with the identity `signer`: chained closing batches over the
   * facts of that device this profile holds and the identity's removal at the last, carried here in the child's `own` tier. Does not bind this device. What the child writes meanwhile is closed over too, unless `dropLater`. See `runCloseChildDevice` for the reasons.
   */
  closeChildDevice(signer: IdentitySigner, device: string, opts?: CloseChildOptions): Promise<CloseChildResult>;
  /**
   * Forgets what is queued for closing a child's `device`, signed or not, so that the signer isn't asked for it any more and none of it can be stored. `removal`: the removal alone; the next call queues it
   * again at the last of the closing batches, which then cover all that is held as that call begins.
   */
  forgetClosing(signer: IdentitySigner, device: string, what: 'all' | 'removal'): Promise<void>;
  /**
   * A person's press (spec 03 §3: a refusal is retried only when the person asks; review G1-01): forgets the refused recovery, close-child and
   * self-binding items queued for `signer` (the session's signer when omitted), so the next call of those flows builds them anew and asks again.
   * `finishing`: a restore or a new sign-in isn't over yet, so the removals it signs besides are asked for again too. Never called on a timer.
   */
  retryRefusedSigning(signer?: IdentitySigner, finishing?: boolean): Promise<void>;
  /**
   * spec 10 §4 (M7): an evidence bundle of this selection, built from what this device holds. The only keys in it are per-fact keys (the chosen items whose text is shown, and
   * the devices' bindings) and the chosen media's file keys; never a tier key, a root or a device key.
   */
  proofBundle(selection: ProofSelection): Promise<ProofBuildResult>;
  /**
   * The ciphertext of the blob with this SHA-256 (spec 05 §4 blobs), or null when it is absent or has been erased
   * (spec 05 §7). Reads never take the write lock, so a read-only session can read too.
   */
  blob(sha256: string): Promise<Uint8Array | null>;
  /**
   * Stores blobs that arrive from outside (another profile's exchange now, media servers in M4) before the events that
   * cite them (spec 05 §5: blobs come first), under the write lock. For each: the barrier first (spec 05 §6 step 1,
   * §7: a hash in `deleted` is refused as `deleted`), then the SHA-256 of the bytes against the claimed hash (`hash`).
   * A session that isn't the writer drops every blob as `not-writer`. A blob already held is reported in `stored` and
   * left as it is (its upload state is kept); so is a hash repeated within the call, once. `server`: the media server (its endpoint id) the bytes were fetched from, which
   * is then known to hold the blob (05 §5): what waits for that goes, and it is not uploaded there again. */
  receiveBlobs(blobs: readonly { sha256: string; bytes: Uint8Array; server?: string }[]): Promise<ReceiveBlobsResult>;
  /**
   * Calls `fn` after each settle that erased events or blobs (spec 05 §7), once per settle, with the erased event ids and
   * the barred blob hashes as two lists (each sorted and unique; event ids and blob hashes are separate key spaces, so a
   * value in `blobs` says nothing about an event of that id), once the erasure is committed and the new snapshot has been
   * published to subscribers. Called only when either list is non-empty. Never
   * for a read-only session (it erases nothing), and not for the erasure in the opening commit of `openFathom` (no
   * listener can exist yet: read `store.deletedRows()` then). A throwing `fn`, or one that returns a rejected promise, never breaks the session or the others (the session doesn't await it).
   * It runs inside the write lock, so it must not wait on the session.
   */
  onErased(fn: (erased: ErasedIds) => void): () => void;
  /**
   * Builds the child's vault root lock (spec 04 §3: locked to every guardian's identity and to the child's own) and stores the
   * wraps in the database as kind-1059 rows, so the export carries them and a forgotten-lock re-key keeps them (04 §3, 05 §4,
   * §9; in mode 1 the child's lock "exists nowhere else"). Local origin only: it is the one way such wraps are stored
   * besides an export being restored, and `receive` still takes only wraps addressed to this device or person. The root is
   * read from the session's own `KeyStore`, never passed in. Callable only by a session whose person is a guardian in the
   * accepted record, for a child the record lists with a vault of this id, whose root fingerprint matches the entry. The
   * wraps are never opened by this app (they are for the child's own signer and the other guardians). Once per child: when a
   * lock to the child's identity is already in the database it stores nothing more (`stored: 0`), so a repeat after a crash adds no duplicates.
   */
  storeChildRootLocks(args: { vaultId: string; child: string }): Promise<StoreChildLocksResult>;
  /**
   * Re-rooting (spec 04 §3, §4, §6): locks a new root, held in this session's `KeyStore` under `rootFp`, to its rightful holders and stores the wraps as kind-1059
   * rows: identity root locks (the owner for an adult's vault; every guardian and the child for a child's, 04 §3), and a confirmed device root lock (04 §4: `p` = the
   * device, `e` = its binding) to each other bound, live device of this person, leaving out `exclude` (the device being removed). Callable only from a bound, live
   * device of a root holder of the vault. The root is read from `KeyStore`, never passed in. Once per vault and root: the rows and a marker are one commit, so a
   * repeat after a crash stores nothing more (`stored: 0`). Local only: dispatch is the publish lane's.
   */
  storeRerootLocks(args: { vaultId: string; rootFp: string; exclude: readonly string[] }): Promise<StoreRerootLocksResult>;
  /**
   * Whether the family's servers have taken every lock `storeRerootLocks` queued for these roots: the publish quorum of the relays there are now, the same that holds back what names a root (05 §5). True where
   * nothing is published (mode 1).
   */
  rerootLocksSent(roots: readonly { vaultId: string; rootFp: string }[]): Promise<boolean>;
  /**
   * The other half of `storeRerootLocks` (04 §6, M4 task 10): that call addresses no device root lock to a device a pending or in-effect removal names, and records
   * which devices it left out. Once nothing names such a device (the removal turned out void), this stores its lock for the vault's current root, with the same
   * proof and queue row; a device since removed or marked signer-only is dropped from the record. Local only; `stored` counts the wraps added. Cheap when nothing
   * was left out (no lock is taken).
   */
  restageWithheldRerootLocks(): Promise<StoreRerootLocksResult>;
  /**
   * Receives a confirmed device root lock (spec 04 §4, §5, 06 §6) addressed to this device: opened with the device key (no signer), it must cite this device's
   * current binding, come from a device bound, and not removed, to a root holder of the vault, and carry the vault's current root (the record's `root_fp` or the
   * successor the accepted `vault.config` names). The root is then stored in `KeyStore` and the keys reload. `not-current` is not final: the delivery can arrive
   * before the config or record that names its root, so the caller keeps it and tries again after the next change.
   */
  acceptDeviceRootEnvelope(wire: string): Promise<AcceptDeviceRootResult>;
  /**
   * Opens one gift wrap addressed to this person's identity through the session's identity signer (spec 05 §6, 06 §5): two NIP-44 decrypts (three for a root
   * lock), asked with no lock held, since a signer may take minutes. Nothing is stored or judged here. `opened` hands back an opaque token for
   * `acceptIdentityWrap` and what kind of wrap it was, so a wrap that must wait (a record before its predecessor, a root before the config naming it) is judged
   * again later without asking the signer again. `signer-unavailable`: the signer refused or did not answer; nothing was tried, so the caller keeps the wrap.
   * `invalid`: settled for good (not addressed to this person, malformed, junk the signer could not decrypt). `busy`: not the writer, closed, or no signer.
   */
  openIdentityWrap(wire: string): Promise<OpenIdentityWrapResult>;
  /**
   * Acts on an opened identity-addressed wrap (spec 05 §6), against the current accepted record:
   *  - a family record envelope goes through the same receiver as a device-addressed one (`acceptDeviceRecordEnvelope`'s results);
   *  - an identity root lock is installed like a device root delivery when it comes from a device bound, and not removed, to a root holder of the vault and carries
   *    the vault's current root (the record's `root_fp` or the config's successor); `not-current` is not final;
   *  - a root hello (06 §5 (c)) is judged for the managing guardian (`judgeRootHello`) and handed back: writing the record version is the app's flow;
   *  - any other hello (06 §5 (b), (d)) is handed back as its signed inner event for device setup (M4 task 6); other inner kinds are not handled yet (`none`).
   */
  acceptIdentityWrap(token: IdentityWrapToken, options: AcceptDeviceRecordEnvelopeOptions): Promise<AcceptIdentityWrapResult>;
  /** Whether this device's KeyStore holds the vault root with this fingerprint (no key material leaves): what a parked root hello waits on (spec 05 §6). */
  holdsRoot(vaultId: string, rootFp: string, toWrite?: true): Promise<boolean>;
  /** Whether this device can write under the vault's current root now: it holds it, not only to read with, and which one that is can be told (spec 04 §6). */
  writesUnderRoot(vaultId: string): boolean;
  /**
   * Re-rooting (spec 04 §6, 06 §5 (c)): stores a "root" hello to the managing guardian's identity, naming the vault's current root by its successor note (a fingerprint
   * and root count, never the root). Callable only by a session whose person owns the vault (an adult's own) or guards it (a child's), while the session holds the
   * vault's current root and that root is newer than the accepted record's. Local only: the wrap is stored as a kind-1059 row for the publish lane; dispatch is the
   * lane's. Each call stores one more hello; the caller keeps its own progress.
   */
  storeRootHello(args: { vaultId: string }): Promise<StoreRootHelloResult>;
  /**
   * `devices` hellos (spec 06 §5 (d), M4 task 11b): on an adult's device that is not the managing guardian's, in mode 2, stores one hello to the managing guardian's
   * identity for each device bound live to this person that the record does not list and whose `device` fact this device wrote (a self-binding one carries the
   * fact and its identity batch), with a queue row and a sealed local origin for the publish lane; at most once per device. Local only.
   */
  ensureDevicesHellos(options: { expectedRecord: string }): Promise<import('./sync/devices-hello').EnsureDevicesHellosResult>;
  /**
   * On the managing guardian's device, in mode 2: stores, once each, a copy of every accepted record version for the identity of each guardian the record lists
   * no device for (a guardian joining, M4 task 11c), so their first device can start its chain from the family's first version (sync/guardian-chain.ts); and the older versions
   * each listed device is still owed (sync/record-versions.ts). Local only.
   */
  ensureGuardianChains(options: { expectedRecord: string }): Promise<import('./sync/guardian-chain').EnsureGuardianChainsResult>;
  /**
   * The invitee retried (spec 01 §6; M4 task 11c): on the managing guardian's device, clears the chain-copy markers for `guardian` whose copy is no longer queued
   * here, so `ensureGuardianChains` wraps those versions to their identity again (sync/guardian-chain.ts `planGuardianChainRewrap`). Only while the record lists
   * no device for them. Local only.
   */
  rewrapGuardianChain(options: { expectedRecord: string; guardian: string }): Promise<import('./sync/guardian-chain').RewrapGuardianChainResult>;
  /**
   * Adding a guardian to a family with children (spec 01 §6 step 3, 04 §3; M4 task 11c part 3), on a device of the managing guardian once the accepted record
   * (`expectedRecord`) lists `guardian`: locks the current root of every child's vault (the record's `root_fp`, or the successor the accepted `vault.config` names)
   * to that guardian's identity and stores the wraps as kind-1059 rows, each queued for the publish lane with the sealed origin of a re-root's guardian lock (role
   * `guardian-identity`, 05 §5 "Gift-wrap publication"), which publishes it only while the record lists the guardian and the root is current. Never to this person,
   * a child or anyone the record does not list as a guardian; only from a bound, live device of a guardian. The roots are read from `KeyStore`, never passed in;
   * `missing` names the children whose current root this device does not hold (nothing is locked for them). Once per guardian, vault and root while that lock is
   * queued or sent (a local marker in the same commit names its wrap; a marker whose wrap the lane retired unsent counts for nothing), so a repeat stores nothing
   * more. Local only.
   */
  storeGuardianRootLocks(options: { expectedRecord: string; guardian: string }): Promise<StoreGuardianRootLocksResult>;
  /**
   * The child root lock sweep (spec 04 §3, 01 §6 step 3; M4 task 11c part 3), run by the publish lane after each accepted record, `vault.config` or key access
   * change on a guardian's device: `storeGuardianRootLocks` for every guardian the accepted record lists other than this person, so each has a queued or sent
   * lock of every child vault's current root this device holds (successor-aware). Repairs what a one-shot lock misses: a re-root that named its successor after
   * the guardian was added, a lock retired unsent (a lost tie, a removal then a re-adding), a device that was not bound live when the child or guardian was added.
   * At most `GUARDIAN_LOCKS_PER_PASS` locks a call (`remaining`: more to store). Nothing on a device that is not bound live or is signer-only. Local only.
   */
  ensureGuardianRootLocks(options: { expectedRecord: string }): Promise<EnsureGuardianRootLocksResult>;
  /**
   * The second guardian's join, step 3 (spec 01 §6, 04 §5; M4 task 11c): on the managing guardian's device, records another guardian's listed, self-bound device as
   * attested, from the self-binding `devices` hello's evidence (its own `device` fact and the identity batch covering it), so this device's `family`-tier epochs
   * are delivered to exactly that device until its binding folds here (sync/attested-devices.ts). Local only; judged again at every staging and publication.
   */
  attestGuardianDevice(args: { expectedRecord: string; member: string; deviceFact: VerifiedEvent; batch: VerifiedEvent }): Promise<{ ok: true; changed: boolean } | { ok: false; reason: 'not-writer' | 'no-family' | 'stale-record' | import('./sync/attested-devices').AttestRefusal }>;
  /**
   * A child's device set up by this guardian's camera over relays (spec 01 §7, 02 §3; M4 task 10): a set-up code for `child` (`fathom-child-device-setup`),
   * held in this session's memory only. Refused unless the family is in mode 2, this person is a guardian with a link from the child, this device is bound,
   * live, to them and holds the child's current root.
   */
  issueChildDeviceSetup(args: { child: string }): Promise<IssueChildDeviceSetupResult>;
  /** A wrap read from the relays during that ceremony: the hello (06 §5 (a)) shows the check words; a second distinct hello for the code holds it. */
  acceptChildDeviceSetupHello(ceremony: string, wire: string): Promise<AcceptChildDeviceSetupHelloResult>;
  /** The guardian confirmed the words: writes the child's `device` fact for the new key in the child's `own` tier (06 §4). */
  confirmChildDeviceSetup(ceremony: string): Promise<ConfirmChildDeviceSetupResult>;
  /** The setup data for the bound child device (02 §3): facts, the record chain and epoch keys as wraps to it, and the index. Never a root. The epochs it
   * carries are first committed as this device's hand-over records (delivery evidence, 04 §6, ruling F7); without them no packet is returned. */
  childDeviceSetupPacket(ceremony: string): Promise<ChildDeviceSetupPacketResult>;
  /** Ends the ceremony (the screen closed). */
  closeChildDeviceSetup(ceremony: string): void;
  /**
   * Ends the session (spec 15 §3 switching clears memory, §4 locking drops keys from memory): waits for the writes in flight,
   * zeroes the roots, epoch keys and device secret the session holds, drops the snapshot and the caches of opened content,
   * and releases the writer hold. Anything called afterwards is refused or empty. Calling it twice is harmless.
   */
  close(): Promise<void>;
  /** See `IMPORT_EXPORT_LINES`; for `restore` only. */
  [IMPORT_EXPORT_LINES](raws: readonly unknown[]): Promise<ReceiveResult>;
  /**
   * A commit through the session's own store view, for `restore`'s marker, blobs and barrier rows (spec 15 §3: a write that resumes after
   * a bounded close fails). Rejects once the session is closing or closed.
   */
  [SESSION_COMMIT](w: Write): Promise<void>;
}

/** The outcome of `storeChildRootLocks`. */
export type StoreChildLocksResult =
  | { ok: true; stored: number }
  | { ok: false; reason: 'not-writer' | 'no-family' | 'not-a-guardian' | 'not-a-child-vault' | 'no-root' };

/** The outcome of `storeRerootLocks`: how many wraps it stored (identity locks and device deliveries together). */
export type StoreRerootLocksResult = { ok: true; stored: number } | { ok: false; reason: 'not-writer' | 'no-family' | 'not-a-root-holder' | 'no-root' };
/** The outcome of `storeGuardianRootLocks`: the locks stored now, and the children whose current root this device does not hold. */
export type StoreGuardianRootLocksResult = { ok: true; stored: number; missing: string[] }
  | { ok: false; reason: 'not-writer' | 'no-family' | 'stale-record' | 'not-a-guardian' | 'not-a-root-holder' | 'not-mode2' };
/** The outcome of `ensureGuardianRootLocks`: the locks stored now, and whether more are owed (the next call stores them). */
export type EnsureGuardianRootLocksResult = { ok: true; stored: number; remaining: boolean }
  | { ok: false; reason: 'not-writer' | 'no-family' | 'stale-record' };
/** Child root locks to guardians stored by one `ensureGuardianRootLocks` call at most (16 guardians x 32 vaults could owe 512 after a long gap). */
export const GUARDIAN_LOCKS_PER_PASS = 32;

/** The outcome of `acceptDeviceRootEnvelope`. */
export type AcceptDeviceRootResult =
  | { ok: true; vaultId: string; rootFp: string }
  | { ok: false; reason: 'not-writer' | 'no-family' | 'invalid-envelope' | Exclude<DeviceRootVerdict, { ok: true }>['reason'] };

declare const identityWrapToken: unique symbol;
/** An opened identity-addressed wrap, held by the session that opened it; neither a string nor an object shape is the content. */
export interface IdentityWrapToken { readonly [identityWrapToken]: true }
/** The outcome of `openIdentityWrap`. */
export type OpenIdentityWrapResult =
  | { kind: 'opened'; token: IdentityWrapToken; what: 'record' | 'root-lock' | 'root-hello' | 'hello' | 'concern' | 'other' }
  | { kind: 'signer-unavailable' } | { kind: 'invalid' } | { kind: 'busy' };
/** The outcome of `acceptIdentityWrap`. */
export type AcceptIdentityWrapResult =
  | { kind: 'record'; result: AcceptDeviceRecordEnvelopeResult }
  | { kind: 'root'; result: AcceptDeviceRootResult; lock: { vaultId: string; rootFp: string; from: string } }
  | { kind: 'root-hello'; verdict: RootHelloVerdict; hello: { vaultId: string; rootFp: string; n: number; from: string } }
  | { kind: 'concern'; decision: 'settled' }
  | { kind: 'concern'; decision: 'await-binding'; device: string }
  | { kind: 'concern'; decision: 'await-entry'; child: string; entry: string }
  | { kind: 'setup'; inner: string; from: string }
  | { kind: 'none' } | { kind: 'busy' };

/** The outcome of `storeRootHello`. */
export type StoreRootHelloResult =
  | { ok: true; recipient: string; rootFp: string; n: number }
  | { ok: false; reason: 'not-writer' | 'no-family' | 'not-a-root-holder' | 'no-successor' };

/** What `receiveBlobs` did with each blob. */
export interface ReceiveBlobsResult {
  stored: string[];
  dropped: { sha256: string; reason: 'hash' | 'deleted' | 'not-writer' }[];
}

const KIND_GIFT_WRAP = 1059;

/** The raw object's claimed `id` when it is a string; never throws (outside input). */
function claimedId(raw: unknown): string | null {
  try {
    const id = typeof raw === 'object' && raw !== null ? (raw as { id?: unknown }).id : undefined;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

/** Rounds of "the folded vault.config facts changed, so the key ring changed, so rebuild" before the session settles for what it has. */
const MAX_CONFIG_ROUNDS = 4;



/**
 * The session facade (spec 05 §4, §6; M1c Task 9): holds the single-writer lock, the in-memory snapshot and the caches,
 * and runs every change as: read the stored rows, rebuild wholesale, reconcile and apply deletions in ONE commit, swap the
 * snapshot, tell subscribers. It never closes the store it is given.
 */
export type { AcceptChildDeviceSetupHelloResult, ChildDeviceSetupPacketResult, ConfirmChildDeviceSetupResult, IssueChildDeviceSetupResult };

export async function openFathom(deps: FathomDeps): Promise<Fathom> {
  const opening = new OpeningScope(deps.signal);
  let opened = false;
  opening.check();
  const { locks, clock } = deps;
  // A cancelled queued preflight/rebuild must not touch storage after a new session starts.
  const rawStore: Store = new Proxy(deps.store, {
    get(target, prop) {
      const method: unknown = Reflect.get(target, prop);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => opened
        ? (method as (...args: unknown[]) => unknown).apply(target, args)
        : opening.wait(() => (method as (...args: unknown[]) => unknown).apply(target, args));
    },
  });
  const keyStore: KeyStore = {
    get: (name) => opened ? deps.keyStore.get(name) : opening.acquire(() => deps.keyStore.get(name), (bytes) => { bytes?.fill(0); }),
    put: (name, value) => opened ? deps.keyStore.put(name, value) : opening.wait(() => deps.keyStore.put(name, value)),
    delete: (name) => opened ? deps.keyStore.delete(name) : opening.wait(() => deps.keyStore.delete(name)),
  };
  try {
  const observe = deps.observeOpeningRetirement; opening.check();
  if (observe) { observe(opening.retired()); opening.check(); }
  const db = dbName(deps.device.pubkey);
  const writeLock = 'fathom-write-' + db;

  // spec 05 §4 one writer: without the hold the session is read-only.
  const held: Held | null = await opening.acquire(async () => {
    const raw = await locks.tryHold('fathom-db-' + db);
    let released = false;
    return raw && { release() { if (!released) { released = true; raw.release(); } } };
  }, (value) => value?.release());
  let writable = held !== null;
  opening.defer(() => { writable = false; });
  // spec 05 §4 "Decrypt into memory": the family seed and the accepted record chain sit in `meta` sealed under the profile's `meta`
  // key (14 §3), which also has a meta lock to the identity (the re-key opens it). Only the writer makes that key, so two tabs cannot make two.
  // Everything below sees the plaintext through this view.
  let metaVault: MetaVault;
  try {
    // Schema and queue migration precede meta-key creation, so a failed upgrade changes no key material.
    await opening.wait(() => locks.withLock(writeLock, async () => {
      opening.check();
      const checkProfile = deps.checkProfileOpening; opening.check();
      if (checkProfile) { await checkProfile(); opening.check(); }
      // The actual writer owns this cold gate and every provider drain; opening.wait must
      // not hide physical namespace/provider settlement from this native callback.
      const prefix = deps.store.metaHasPrefix; opening.check();
      const reserved = await prefix.call(deps.store, DEVICE_SETUP_META_PREFIX); opening.check();
      if (typeof reserved !== 'boolean') throw new Error('Invalid device setup namespace admission');
      if (reserved) {
        const { assertDeviceSetupOrdinaryOpening } = await import('./sync/device-setup-open-gate'); opening.check();
        await assertDeviceSetupOrdinaryOpening({ rawStore: deps.store, keyStore: deps.keyStore, device: deps.device,
          person: deps.person, scope: opening, check: () => opening.check() }); opening.check();
      }
      const stored = await rawStore.meta(META.schema);
      readStoreSchema(stored);
      if (writable) {
        const migration = planOutboxV2(stored, await rawStore.outbox());
        if (!isEmptyWrite(migration)) await rawStore.commit(migration);
      }
    }));
    metaVault = await opening.acquire(() => openMetaVault({ keyStore, store: rawStore, rng: deps.rng, create: writable, device: deps.device, person: deps.person, pause: deps.pause, signal: opening.signal }), (value) => value.wipe());
  } catch (e) {
    opening.cancel();
    throw e;
  }
  // The one view of the store the session writes through. Once a bounded `close` has zeroed the session (`wiped`), a write that was
  // stuck and resumes can no longer commit: the hold is released by then and another tab may be the writer (spec 05 §4, 15 §3-§4).
  const sealedStore = sealedMetaStore(rawStore, metaVault);
  const store: Store = new Proxy(sealedStore, {
    get(target, key) {
      if (key === 'commit') return (w: Write) => (wiped ? Promise.reject(new Error('the session is closed')) : target.commit(w));
      const v: unknown = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  let closed = false;
  let closing: Promise<void> | null = null;
  let wiped = false; // true once `close` has dropped the session's memory
  // The session's own copy of the device secret, so `close` can zero it without touching the caller's array (spec 15 §4).
  const deviceKey: DeviceKey = { pubkey: deps.device.pubkey, secretKey: deps.device.secretKey.slice() };
  opening.defer(() => { deviceKey.secretKey.fill(0); });

  // One signature cache and one opened-fact cache per session (M1c decision 5).
  const verify: VerifyCache = new Set();
  const openCache = new Map<string, OpenResult>();
  // Verdicts of stored facts that no held key opens, by verified id (spec 05 §4). A `no-key` verdict is checked against the current keys
  // every time it is used, so keys that arrive by any path (a delivery, a root, a config) open the fact without any signal to this memo.
  const unreadable: UnreadableMemo | undefined = deps.unreadableMemo === null ? undefined : (deps.unreadableMemo ?? new UnreadableMemo());

  let family: { anchor: string; familyId: string; seed: VerifiedEvent[] } | null = null;
  // spec 05 §9 Contents: the raw 4464 events seen (seeds, and those embedded in opened `family` facts, already verified
  // by the rebuild), so the accepted chain can be kept byte for byte in `meta` `records` (M1c final review H3).
  const recordRaw = new Map<string, VerifiedEvent>();
  // The `meta` `records` value as stored, so it is rewritten only when the accepted chain changes.
  let storedRecords: string | null = null;
  let current: Snapshot | null = null;
  let outbox: SessionOutbox | null = null;
  let finiteReceiver: FiniteReceiver | null = null;
  const hellos: HelloKeys = { person: deps.person, byMember: new Map(), waiting: new Map() };
  let loadingFiniteReceiver = false;
  const recordFanoutScopes = new Set<OpeningScope>();
  const deviceEnvelopeScopes = new Set<OpeningScope>();
  const deviceSetupSourceScopes = new Set<OpeningScope>();
  let deviceSetupSourceOwner: DeviceSetupSourceOwner | null = null;
  const deviceRecordSlot = { busy: false }, deviceEpochSlot = { busy: false };
  /** Identity-addressed wraps opened through the signer (spec 05 §6), by their opaque token, until the token is dropped. */
  const identityWraps = new WeakMap<IdentityWrapToken, OpenedIdentityWrap>();
  // Child device set-up ceremonies (M4 task 10): in this session's memory only, so closing the session ends them.
  const childSetups = new Map<string, ChildSetupCeremony>();
  /**
   * Hand-over records (sync/epoch-handover.ts; 04 §6, rulings F7 and F8), for a caller that holds the writer lock: a child set-up packet's (`handOver` below)
   * and a hosted child profile's give (`recordEpochHandover`). Sealed first; then, immediately before the commit and with no await between, the session must
   * still be open and the writer and on the snapshot `built` the caller decided from. Committed through the raw store, as the fan-out's evidence is. The staging
   * generation is raised right after the commit resolves, with no await between; there is no outbox work, so no `notifyLocalCommit`. With `skipPresent` (F8,
   * read27 changes 3 and 4) a name already present whose value opens is not written again, and when none is missing nothing is committed or raised
   * (`unchanged`); a present name whose value does not open counts as absent and is written again (records are never deleted, so one bad value must not hide an
   * epoch for good). Without it (F7) every name is written again.
   */
  const commitHandover = async (built: Snapshot, recipient: string, carried: readonly EpochHandoverCarried[], skipPresent: boolean): Promise<'committed' | 'unchanged' | 'closed' | 'moved' | 'failed'> => {
    if (!writable || closed || wiped) return 'closed';
    let meta: Record<string, string>;
    try {
      const { epochHandoverRecords } = await import('./sync/epoch-handover');
      const records = epochHandoverRecords({ device: deviceKey, vault: metaVault });
      try {
        let missing = carried;
        if (skipPresent) {
          const absent: EpochHandoverCarried[] = [];
          for (const one of carried) {
            const name = records.name(recipient, one);
            const stored = await rawStore.meta(name);
            let present = false;
            if (stored !== null) try { records.open(name, stored); present = true; } catch { /* does not open: absent, written again */ }
            if (!present) absent.push(one);
          }
          if (absent.length === 0) return writable && !closed && !wiped ? 'unchanged' : 'closed';
          missing = absent;
        }
        meta = records.seal(recipient, missing);
      } finally { records.wipe(); }
    } catch { return 'failed'; }
    if (!writable || closed || wiped) return 'closed';
    if (current !== built) return 'moved';
    try { await rawStore.commit({ meta }); } catch { return 'failed'; }
    stagingGeneration += 1;
    return 'committed';
  };
  const childSetupDeps = (): ChildSetupDeps => ({
    ceremonies: childSetups, person: deps.person, device: deviceKey, clock, rng: deps.rng,
    open: () => writable && !closed && !wiped, snapshot: () => current, ring: () => ring, configs: () => vaultConfigs,
    chain: () => { const events = current ? rawChain(current) : null; return events && family ? { events, anchor: family.anchor, familyId: family.familyId } : null; },
    rows: () => readRows(), barriers: () => barrierRows(null), saveHeld: (reqs) => saveManyHeld(reqs),
    // The packet's hand-over records (sync/epoch-handover.ts; 04 §6, ruling F7), in the packet's writer-lock turn (`commitHandover` below). A name already
    // present is written again: never a reason to skip.
    handOver: async (built, recipient, carried) => {
      const result = await commitHandover(built, recipient, carried, false);
      return result === 'unchanged' ? 'failed' : result; // unreachable: only a call that skips present names reports `unchanged`
    },
    locked: (fn) => locks.withLock(writeLock, fn),
  });
  const childSetup = (): Promise<typeof import('./sync/child-device-setup-source')> => import('./sync/child-device-setup-source');
  // Once a commit is dispatched, its candidate belongs to the session until settlement.
  const committingReceiveRings = new Set<KeyRing>();
  let ring: KeyRing | null = null;
  const accessSession = newId(deps.rng);
  let accessGeneration = 0;
  /** `epochStagingGeneration` (04 §6): raised by the epoch fan-out's commit observer below and by the hand-over commits (`commitHandover` above) of a child
   * set-up packet (ruling F7) and of a hosted child profile's give (`recordEpochHandover`, ruling F8), and nowhere else. For a hosted profile's device that a
   * snapshot already names, the raise is the guarantee, not a backstop: such a record breaks "no hand-over record to a cut device can commit", and only the
   * raise makes a "not sent" cached before it be judged again (read27 change 5). */
  let stagingGeneration = 0;
  let vaultConfigs: Map<string, unknown> = new Map();
  /** The identity removals kept on this device (spec 02 §4 "Kept removals"), and the list as the KeyStore has it: they differ after a write that failed, and the next pass writes it again. */
  let removals: readonly KeptRemoval[] = [], storedRemovals = removals;
  /** `holdBack`: one set for every ledger of this session, so that it counts at once, before anything else is looked at. */
  const heldBack = new Set<string>();
  let heldNamed: readonly string[] = [], heldUnseen: { readonly makers: readonly string[]; readonly known: readonly string[] } | null = null;
  function markHeld(snap: Snapshot | null): void {
    heldBack.clear();
    for (const device of heldNamed) heldBack.add(device);
    if (heldUnseen === null || snap === null) return;
    const { makers, known } = heldUnseen, children = new Set(snap.ledger.record.children.map((c) => c.pubkey));
    for (const [device, b] of snap.ledger.devices) if (children.has(b.person) && !known.includes(device) && makers.includes(snap.ledger.facts.get(b.bindingFactId)?.author ?? '')) heldBack.add(device);
  }
  /** Which removal each of this device's stored notices holds. */
  const noticesMade = new Map<string, string | null>();
  /** Adds what `found` brings, within its room; true if the list changed. Callers hold the write lock (or are still opening). */
  async function keepFound(found: readonly KeptRemoval[], snap: Snapshot | null): Promise<boolean> {
    if (!snap || wiped) return false;
    const next = keepRemovals(removals, found, { records: snap.records, devices: snap.ledger.devices }), grew = next !== removals;
    removals = next;
    if (writable && removals !== storedRemovals) {
      const bytes = writeKeptRemovals(next);
      try { await keyStore.put(KEPT_REMOVALS_NAME, bytes); storedRemovals = next; } catch { /* What brought them is still here, or is read again: the next pass writes the list. */ } finally { bytes.fill(0); }
    }
    return grew;
  }
  /** Whether the KeyStore holds this vault root (its bytes are read, fingerprinted and zeroed; nothing leaves). */
  const heldRoot = async (vaultId: string, rootFp: string): Promise<boolean> => {
    const held = await keyStore.get(rootKeyName(vaultId, rootFp));
    const holds = held instanceof Uint8Array && held.length === 32 && rootFingerprint(toHex(held)) === rootFp;
    held?.fill(0);
    return holds;
  };
  /** The same for writing: one that is here only to be read with isn't (spec 04 §6). */
  const rootToWrite = async (vaultId: string, rootFp: string): Promise<boolean> => (current?.records.at(-1)?.vaults.find((v) => v.vaultId === vaultId)?.rootFp === rootFp || !(await rootsOnlyRead(keyStore, vaultId)).has(rootFp)) && heldRoot(vaultId, rootFp);
  // spec 06 §6 successor note: the vault's current root when the accepted folded config names a newer one than the record; null when the record's root is current.
  const parsedConfigOf = (vaultId: string) => {
    const entry = current?.records[current.records.length - 1]?.vaults.find((v) => v.vaultId === vaultId);
    if (!entry) return null;
    return { entry, cfg: parseVaultConfig(vaultConfigs.get(vaultId), vaultId, new Set(Object.values(entry.tiers)), { HEX64, isPlainObject, parseEpochId }) };
  };
  const successorOf = (vaultId: string): string | null => {
    const p = parsedConfigOf(vaultId);
    if (!p) return null;
    const fp = currentRootFp(p.entry, p.cfg);
    return fp === p.entry.rootFp ? null : fp;
  };
  const successorCount = (vaultId: string, fp: string): number | null => parsedConfigOf(vaultId)?.cfg?.currentRoots.find((r) => r.fp === fp)?.n ?? null;
  /** As `judgeDeviceRoot`; one that nothing current names is looked at once more, as it can be a root whose note was left out (spec 04 §6). */
  const judgeRoot = async (args: Omit<Parameters<typeof judgeDeviceRoot>[0], 'successorFp' | 'own'>): Promise<DeviceRootVerdict> => {
    const verdict = judgeDeviceRoot({ ...args, successorFp: successorOf(args.vaultId) });
    return !verdict.ok && verdict.reason === 'not-current' ? (await import('./keys/lost-root')).judgeLostRoot(args) : verdict;
  };
  const subscribers = new Set<(s: Snapshot | null) => void>();
  const erasedListeners = new Set<(erased: ErasedIds) => void>();
  opening.defer(() => {
    closed = true;
    wiped = true;
    deviceSetupSourceOwner?.revoke();
    for (const scope of deviceSetupSourceScopes) scope.cancel();
    deviceSetupSourceScopes.clear();
    ring?.close();
    ring = null;
    current = null;
    family = null;
    storedRecords = null;
    vaultConfigs.clear();
    recordRaw.clear();
    hellos.byMember.clear(); hellos.waiting.clear();
    for (const scope of deviceEnvelopeScopes) scope.cancel();
    deviceEnvelopeScopes.clear();
    for (const scope of recordFanoutScopes) scope.cancel();
    recordFanoutScopes.clear();
    verify.clear();
    openCache.clear();
    unreadable?.clear();
    subscribers.clear();
    erasedListeners.clear();
  });

  const notify = (): void => {
    if (closed || wiped) return;
    finiteReceiver?.revalidate();
    for (const fn of [...subscribers]) {
      try {
        fn(current);
      } catch {
        // A subscriber's failure never breaks the session or the others.
      }
    }
  };

  /** spec 05 §7: tells the erasure listeners (after the commit that erased, in the order they subscribed). */
  const announceErased = (erased: ErasedIds): void => {
    if (erased.events.length === 0 && erased.blobs.length === 0) return;
    const events = [...new Set(erased.events)].sort();
    const blobs = [...new Set(erased.blobs)].sort();
    for (const fn of [...erasedListeners]) {
      try {
        const r: unknown = fn({ events: [...events], blobs: [...blobs] });
        // An async listener's rejection is swallowed too: no unhandled rejection from a listener the session doesn't await.
        if (typeof r === 'object' && r !== null && typeof (r as { then?: unknown }).then === 'function') (r as PromiseLike<unknown>).then(undefined, () => {});
      } catch {
        // A listener's failure never breaks the session or the others.
      }
    }
  };

  async function checkedRead<T>(guard: SessionWorkGuard | undefined, start: () => Promise<T>): Promise<T> {
    guard?.assertCurrent();
    const result = guard ? await guard.scope.wait(() => guard.trackRead(start)) : await start();
    guard?.assertCurrent(); return result;
  }
  const readRows = (guard?: SessionWorkGuard): Promise<Rows> => checkedRead(guard, () => {
    const read = store.readAll; guard?.assertCurrent(); return read.call(store);
  });
  const deviceSetupSourceEntry = createDeviceSetupSourceEntry({
    scopes: deviceSetupSourceScopes, open: () => !closed && !wiped, writable: () => writable,
    snapshot: () => current, revision: () => `${accessSession}:${accessGeneration}`,
    run: (action, scope, check, hooks) => {
      const lock = locks.withLock; check();
      return lock.call(locks, writeLock, async () => {
        check(); const { createDeviceSetupSourceOwner } = await import('./sync/device-setup-source-owner'); check();
        deviceSetupSourceOwner ??= createDeviceSetupSourceOwner(() => !closed && !wiped && current
          ? { snapshot: current, session: accessSession, revision: `${accessSession}:${accessGeneration}` } : null);
        if (!current || !family || !storedRecords || !ring) return { kind: 'refused' as const, reason: 'no-family' as const };
        const chain = rawChain(current); check(); if (!chain) return { kind: 'refused' as const, reason: 'state-not-ready' as const };
        const source = { snapshot: current, person: deps.person, device: deviceKey, actual: ring, keyStore: deps.keyStore,
          keyPrimitives: acceptedKeyPrimitives, rawStore, seed: { anchor: family.anchor, familyId: family.familyId, records: storedRecords },
          chain: chain.map(wireJson), clock, rng: deps.rng, scope, check, ...(deps.outboxEndpoints ? { endpoints: deps.outboxEndpoints } : {}) };
        if (action.kind === 'packet') return deviceSetupSourceOwner.packet(source, action.fact);
        if (action.kind === 'check') return deviceSetupSourceOwner.check(source);
        if (action.kind === 'preparations') return deviceSetupSourceOwner.inspect(source);
        if (action.kind === 'confirm') return deviceSetupSourceOwner.confirm({ ...source, source: internals,
          candidate: async (extra, guard) => {
            const built = await buildSnapshot(await readRows(guard), extra, await barrierRows(null, guard), guard);
            try { guard.assertCurrent(); return built.snap; } finally { built.ring?.close(); built.release?.(); }
          }, known: hooks.known, adopted: hooks.adopted,
          refold: async guard => { await settle(await readRows(guard), null, guard); },
        }, action.candidate);
        if (action.kind === 'stage') return deviceSetupSourceOwner.stage({ ...source, known(result) {
          hooks.known(result); outbox?.notifyLocalCommit();
        } }, action.fact, action.maxWraps);
        return action.kind === 'issue' ? deviceSetupSourceOwner.issue(source) : action.kind === 'hello'
          ? deviceSetupSourceOwner.hello(source, action.wire) : deviceSetupSourceOwner.cancel(source, action.ceremony);
      }) as Promise<DeviceSetupSourceResult>;
    },
    expose: (result, check) => { check(); if (!deviceSetupSourceOwner) throw new Error('source owner missing'); deviceSetupSourceOwner.expose(result, check); },
    retire: result => deviceSetupSourceOwner?.retire(result),
    refusal: error => deviceSetupSourceOwner?.refusal(error) ?? 'storage-error',
  });
  type EnvelopeEntryRefusal = { kind: 'refused'; reason: 'busy' | 'closed' | 'invalid-envelope' | 'invalid-options' | 'stale-record' | 'storage-error' };
  async function deviceEnvelopeEntry<T>(wire: string, input: AcceptDeviceRecordEnvelopeOptions, maximum: number, slot: { busy: boolean }, run: (options: AcceptDeviceRecordEnvelopeOptions, scope: OpeningScope) => Promise<T>): Promise<T | EnvelopeEntryRefusal> {
    if (slot.busy) return { kind: 'refused', reason: 'busy' };
    slot.busy = true;
    const scope = new OpeningScope(); deviceEnvelopeScopes.add(scope);
    let captured = false;
    try {
      if (closed || wiped) return { kind: 'refused', reason: 'closed' };
      if (typeof wire !== 'string' || wire.length > maximum) return { kind: 'refused', reason: 'invalid-envelope' };
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'expectedRecord' && key !== 'signal')) return { kind: 'refused', reason: 'invalid-options' };
      const options = { expectedRecord: input.expectedRecord, signal: input.signal };
      if (typeof options.expectedRecord !== 'string' || options.expectedRecord.length !== 64 || !HEX64.test(options.expectedRecord)) return { kind: 'refused', reason: 'invalid-options' };
      captured = true;
      if (closed || wiped) return { kind: 'refused', reason: 'closed' };
      if (scope.signal.aborted) return { kind: 'refused', reason: 'stale-record' };
      // Actual module/queued-lock/read/write ownership survives logical cancellation.
      return await run(options, scope);
    } catch { return { kind: 'refused', reason: closed || wiped ? 'closed' : scope.signal.aborted ? 'stale-record' : captured ? 'storage-error' : 'invalid-options' }; }
    finally { scope.cancel(); deviceEnvelopeScopes.delete(scope); slot.busy = false; }
  }
  function deviceEnvelopeDeps(scope: OpeningScope) {
    return {
      scope, device: deviceKey, person: deps.person, open: () => !closed && !wiped, writable: () => writable,
      snapshot: () => current, keyAccessRevision: () => `${accessSession}:${accessGeneration}`, nowSeconds: () => clock.nowSeconds(),
      locked: <T>(fn: () => Promise<T>, guard: SessionWorkGuard): Promise<T> => {
        const lock = locks.withLock; guard.assertCurrent(); return lock.call(locks, writeLock, fn) as Promise<T>;
      },
      rows: readRows, barriers: (guard: SessionWorkGuard) => barrierRows(null, guard),
      retain: (outer: EventRow, guard: SessionWorkGuard) => commitGuarded({ events: { put: [outer] } }, guard),
    };
  }
  function acceptDeviceRecordEnvelope(wire: string, input: AcceptDeviceRecordEnvelopeOptions): Promise<AcceptDeviceRecordEnvelopeResult> {
    return deviceEnvelopeEntry(wire, input, 2097152, deviceRecordSlot, async (options, scope) => {
      const { receiveDeviceRecord } = await import('./sync/device-record-receive');
      return receiveDeviceRecord(wire, options, {
        ...deviceEnvelopeDeps(scope),
        apply: (rows, outer, guard) => settle(rows, { ...(rows.events.some(row => row.id === outer.id) ? {} : { events: { put: [outer] } }),
          ...(rows.parked.some(row => row.id === outer.id) ? { parked: { del: [outer.id] } } : {}) }, guard),
      });
    });
  }
  function acceptDeviceEpochEnvelope(wire: string, input: AcceptDeviceEpochEnvelopeOptions): Promise<AcceptDeviceEpochEnvelopeResult> {
    return deviceEnvelopeEntry(wire, input, 262144, deviceEpochSlot, async (options, scope) => {
      const { receiveDeviceEpoch } = await import('./sync/device-epoch-receive'), shown: KeptRemoval[] = [];
      const result = await receiveDeviceEpoch(wire, options, {
        removals: (found) => { for (const removal of found) if (!removals.some((held) => held.event.id === removal.event.id)) shown.push(removal); },
        ...deviceEnvelopeDeps(scope), keyStore: deps.keyStore, keyPrimitives: acceptedKeyPrimitives,
        ring: () => ring, configs: () => vaultConfigs,
        accepted: (follow, replaced) => {
          // Whatever a replaced key opened is opened again with the one that took its place (04 §5).
          for (const [id, opened] of openCache) if (opened.ok && opened.fact.tierId === replaced.tier && replaced.epochs.has(opened.fact.epochId)) openCache.delete(id);
          deviceSetupSourceOwner?.revoke();
          for (const operation of deviceSetupSourceScopes) operation.cancel();
          accessGeneration++; follow(`${accessSession}:${accessGeneration}`);
          for (const other of [...deviceEnvelopeScopes]) if (other !== scope) other.cancel();
          for (const other of [...recordFanoutScopes]) other.cancel();
          finiteReceiver?.refresh(); outbox?.invalidate();
        },
        refold: async guard => { await settle(await readRows(guard), null, guard); },
      });
      // A removal the tried keys opened is kept also when the delivery wasn't taken in (02 §4).
      if (shown.length > 0) await addRemovals(shown).catch(() => {});
      return result;
    });
  }
  /** The managing guardian's attested devices (M4 task 11c, sync/attested-devices.ts), from their sealed `meta` list; none on any other device's. */
  async function attestedDevices(): Promise<import('./sync/attested-devices').AttestedDevice[]> {
    const { GUARDIAN_ATTEST_META_NAME, readAttested } = await import('./sync/attested-devices');
    const raw = await rawStore.meta(GUARDIAN_ATTEST_META_NAME);
    return raw === null ? [] : readAttested(metaVault.open(GUARDIAN_ATTEST_META_NAME, raw));
  }
  const epochFanoutEntry = (shape: 'family' | 'children') => createEpochFanoutEntry({
    scopes: recordFanoutScopes, open: () => !closed && !wiped, writable: () => writable,
    snapshot: () => current, keyAccessRevision: () => `${accessSession}:${accessGeneration}`,
    run: async (options, scope, check) => {
      const { stageEpochFanout } = await import('./sync/epoch-fanout'); check();
      return stageEpochFanout({
        scope, device: deviceKey, person: deps.person, keyStore: deps.keyStore, keyPrimitives: acceptedKeyPrimitives,
        rawStore, metaVault, clock, rng: deps.rng, open: () => !closed && !wiped, writable: () => writable,
        snapshot: () => current, ring: () => ring, configs: () => vaultConfigs,
        keyAccessRevision: () => `${accessSession}:${accessGeneration}`,
        locked: <T>(fn: () => Promise<T>): Promise<T> => {
          const lock = locks.withLock; check();
          return lock.call(locks, writeLock, async () => { check(); return fn(); }) as Promise<T>;
        },
        // Called by the fan-out right after its store commit resolved, with no await between, and on no other path (epoch-fanout.ts, after `commit.call`).
        // The staging generation is raised first, so an outbox failure cannot skip it.
        notifyOutbox: () => { stagingGeneration += 1; sessionOutbox().notifyLocalCommit(); },
        attested: attestedDevices,
      }, options, shape);
    },
  });
  const ensureFamilyEpochFanout = epochFanoutEntry('family'), ensureChildEpochFanout = epochFanoutEntry('children');
  async function openFiniteFactReceive(input: OpenFiniteFactReceiveOptions): Promise<OpenFiniteFactReceiveResult> {
    if (finiteReceiver) return finiteReceiver.open(input);
    if (loadingFiniteReceiver) return { kind: 'refused', reason: 'busy' };
    loadingFiniteReceiver = true;
    let captured = false;
    try {
      const options = captureFiniteFactOptions(input);
      captured = true;
      const before = current, access = accessGeneration;
      const { createFiniteReceiver } = await import('./sync/finite-receive');
      if (closed || wiped) return { kind: 'refused', reason: 'closed' };
      if (!writable) return { kind: 'refused', reason: 'not-writer' };
      if (current !== before || accessGeneration !== access) return { kind: 'refused', reason: 'stale-scope' };
      finiteReceiver ??= createFiniteReceiver({
        person: deps.person, device: deviceKey.pubkey, hellos, open: () => !closed && !wiped, writable: () => writable,
        snapshot: () => current, configsKey: () => configsKey(vaultConfigs), keyAccessRevision: () => `${accessSession}:${accessGeneration}`,
        // Actual child audience authority is explicit delivery, never a root accidentally held in this profile.
        hasAnyReadableEpoch: (tier) => ring !== null && (current?.ledger.record.children.some(child => child.pubkey === deps.person)
          ? ring.hasAnyDeliveredEpoch(tier) : ring.hasAnyReadableEpoch(tier)),
        canReadEpoch: (tier, epoch) => !closed && !wiped && ring !== null && (current?.ledger.record.children.some(child => child.pubkey === deps.person)
          ? ring.hasDeliveredEpoch(tier, epoch) : canRead(ring.keyFor, tier, epoch)),
        ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}), ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}), locked: (fn) => locks.withLock(writeLock, fn),
        factMetadataPage: (options, guard) => {
          const read = store.factMetadataPage; guard.assertCurrent();
          return read.call(store, options);
        },
        factMetadataRevision: async (guard) => {
          const read = store.factIdsHeld; guard.assertCurrent();
          return (await read.call(store, [])).revision;
        },
        receive: async (raw, guard) => {
          const caches = { verify: new Set(verify), open: new Map(openCache), ...(unreadable ? { unreadable } : {}) };
          guard.caches = caches;
          guard.scope.defer(() => { caches.verify.clear(); caches.open.clear(); });
          const result = await receiveUnderLock([raw], false, guard);
          return { admitted: result.stored.length ? 1 : 0, dropped: result.stored.length ? 0 : 1 };
        },
      });
      return finiteReceiver.open(options);
    } catch { return { kind: 'refused', reason: captured ? 'storage-error' : 'invalid-options' }; }
    finally { loadingFiniteReceiver = false; }
  }

  let removalQueue: RemovalQueue | null = null;
  const sessionOutbox = (): SessionOutbox => (outbox ??= createSessionOutbox({
    store, snapshot: () => current, open: () => !closed, writable: () => writable,
    recordPublication: { rawStore, vault: metaVault, device: deviceKey, person: deps.person, scopes: recordFanoutScopes,
      keyAccessRevision: () => `${accessSession}:${accessGeneration}`, configurationKey: () => configsKey(vaultConfigs),
      chain: snapshot => rawChain(snapshot),
      epoch: { keyStore: deps.keyStore, keyPrimitives: acceptedKeyPrimitives, ring: () => ring, configs: () => vaultConfigs }, attested: attestedDevices },
    nowSec: () => clock.nowSeconds(), locked: (fn) => locks.withLock(writeLock, fn),
    subscribe: (fn) => { const listener = (): void => fn(); subscribers.add(listener); return () => { subscribers.delete(listener); }; },
    uploadAuth: { person: deps.person, device: deviceKey },
    ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}),
    ...(deps.outboxMediaPolicy ? { mediaPolicy: deps.outboxMediaPolicy } : {}),
    ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}),
  }));

  /**
   * The child root locks owed to `guardians` (spec 04 §3, 01 §6 step 3): for each, the current root (successor-aware, `successorOf`) of every child vault this
   * person holds roots of, unless a lock of it to them is queued or sent from here (the marker per guardian, vault and root names its wrap; a wrap the lane
   * retired unsent has no queue row, and then the marker counts for nothing). At most `limit` locks; `remaining` when more are owed. `missing` names the
   * children whose current root this device does not hold. The caller holds the writer lock and has checked the guardians and this device's binding.
   */
  async function planGuardianLocks(rec: FamilyRecord, binding: string, guardians: readonly string[], limit: number) {
    // Markers first: the queue is read only once a marker needs checking against it, and the whole store only by the caller, once there is a lock to store
    // (the sweep runs on every staging pass of every adult device, under the write lock).
    const queued = new Set<string>();
    let queueRead = false;
    const now = clock.nowSeconds(), puts: EventRow[] = [], queue: OutboxRow[] = [], meta: Record<string, string> = {}, missing: string[] = [];
    let remaining = false;
    for (const entry of rec.vaults) {
      if (!rec.children.some((c) => c.pubkey === entry.pubkey) || !holdsRootOf(rec, entry, deps.person)) continue;
      const rootFp = successorOf(entry.vaultId) ?? entry.rootFp;
      const owed: string[] = [];
      for (const guardian of guardians) {
        const marked = await store.meta(guardianLocksMarkerName(guardian, entry.vaultId, rootFp));
        if (marked !== null && !queueRead) { queueRead = true; for (const q of await store.outbox()) queued.add(q.id); }
        if (marked === null || !queued.has(outboxKeyOf({ type: 'event', ref: marked }))) owed.push(guardian);
      }
      if (owed.length === 0) continue;
      if (puts.length >= limit) { remaining = true; break; }
      const bytes = await keyStore.get(rootKeyName(entry.vaultId, rootFp));
      try {
        // One that is here only to be read with is none to give (04 §6).
        if (!bytes || bytes.length !== 32 || toHex(sha256(bytes)) !== rootFp || rootFp !== entry.rootFp && (await rootsOnlyRead(keyStore, entry.vaultId)).has(rootFp)) { missing.push(entry.pubkey); continue; }
        for (const guardian of owed) {
          if (puts.length >= limit) { remaining = true; break; }
          const ev = buildRootLock({ device: deviceKey, recipient: guardian, vaultId: entry.vaultId, root: toHex(bytes), rng: deps.rng, clock });
          const wire = wireJson(ev);
          const publish = rerootPublication(rec.familyId, entry.vaultId, rootFp, binding, now);
          publish.add(ev.id, wire, 'guardian-identity', guardian, null);
          puts.push({ id: ev.id, wire, kind: ev.kind, author: ev.pubkey, v: null, c: null, authored: false, storedAt: now });
          queue.push(...publish.queue);
          Object.assign(meta, publish.meta, { [guardianLocksMarkerName(guardian, entry.vaultId, rootFp)]: ev.id });
        }
      } finally { bytes?.fill(0); }
    }
    return { puts, queue, meta, missing, remaining };
  }

  /** A re-root's wraps for the publish lane (M4 task 5): a queue row and a sealed local origin per wrap, committed with the wrap (sync/reroot-publication-evidence.ts). */
  function rerootPublication(familyId: string, vaultId: string, rootFp: string, senderBinding: string | null, now: number) {
    const queue: OutboxRow[] = [], meta: Record<string, string> = {};
    return {
      queue, meta,
      add(wrapId: string, wire: string, role: RerootRole, recipient: string, recipientBinding: string | null): void {
        // Only a root hello may be stored before this device is bound live (spec 06 §5 (c)); locks and deliveries always name the sender's binding.
        if (senderBinding === null && role !== 'root-hello') return;
        const key = rerootNamingKey(deviceKey.secretKey);
        try {
          const proof: RerootProof = { v: 1, tuple: ['re-root', 1, familyId, vaultId, rootFp, deps.person, deviceKey.pubkey, role, recipient], wrapId, wireDigest: wireDigest(wire), senderBinding, recipientBinding };
          meta[rerootProofName(key, wrapId)] = JSON.stringify(proof);
        } finally { key.fill(0); }
        queue.push({ id: outboxKeyOf({ type: 'event', ref: wrapId }), type: 'event', ref: wrapId, relays: {}, createdAt: now });
      },
    };
  }

  const authenticateRelay = createDeviceAuth({
    device: deviceKey, person: deps.person, open: () => !closed, writable: () => writable,
    snapshot: () => current, nowSec: () => clock.nowSeconds(), restoring: () => deps.restoring?.() === true, locked: (fn) => locks.withLock(writeLock, fn),
    before: () => { const storage = syncBefore(current?.records ?? []); return storage && deps.outboxEndpoints ? deps.outboxEndpoints.normalize({ mode: 2, relays: [...storage.relays], media: [] }).relays.filter((target) => target.id === target.url).map((target) => target.id) : []; },
    configuration: () => sessionOutboxConfiguration(current, {
      ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}),
      ...(deps.outboxMediaPolicy ? { mediaPolicy: deps.outboxMediaPolicy } : {}),
      ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}),
    }),
  });

  /** Every 4460 held, stored or parked (spec 05 §6: parked facts are rebuilt too), plus `extra`. A row that does not read back is skipped. */
  function factEvents(rows: Rows, extra: readonly VerifiedEvent[]): VerifiedEvent[] {
    const out = new Map<string, VerifiedEvent>();
    for (const r of [...rows.events, ...rows.parked]) {
      const ev = trustStored(parseWire(r.wire));
      if (ev && ev.id === r.id && ev.kind === KIND_FACT) out.set(ev.id, ev);
    }
    for (const ev of extra) out.set(ev.id, ev);
    return [...out.values()];
  }

  type Built = { snap: Snapshot | null; ring: KeyRing | null; configs: Map<string, unknown>; release?: () => void };

  /**
   * Rebuild over `rows` plus `extra`, with the barrier rows `barrier` as erased predecessors (spec 05 §7), adopting nothing.
   * spec 05 §9 Restore: an erased fact counts as a predecessor only when its cause is accepted. Acceptance comes from the
   * rebuild itself, so this is circular: the phantoms are chosen by the previous snapshot's acceptance, and if the new
   * snapshot accepts a different set of causes the rebuild runs once more with the phantoms it gives. Should that round
   * move the set again, the next settle starts from this snapshot and goes on from there.
   */
  async function buildSnapshot(rows: Rows, extra: readonly VerifiedEvent[], barrier: readonly DeletedRow[], guard?: SessionWorkGuard): Promise<Built> {
    const events = factEvents(rows, extra);
    const first = erasedOf(barrier, current);
    const built = await checkedRead(guard, () => buildOver(events, first, vaultConfigs, guard));
    if (!built.snap) return built;
    const next = erasedOf(barrier, built.snap);
    if (erasedKey(next) === erasedKey(first)) return built;
    built.ring?.close(); built.release?.(); // superseded by the second build's ring
    return checkedRead(guard, () => buildOver(events, next, built.configs, guard)); // a throw here has nothing left to zero: the first ring is already closed
  }

  // A rebuild judges every fact again, so the same fault comes back each time: it is told once.
  const toldFaults = new Set<string>();
  function shapeFault(error: Error): void {
    if (toldFaults.has(error.message)) return;
    toldFaults.add(error.message);
    deps.onError?.(error);
  }

  /**
   * One rebuild over `events` with the key ring built from the folded vault.config facts `configs0` (the previous
   * snapshot's), and again while those facts change (a config can add roots and epochs that unlock more facts).
   */
  async function buildOver(events: readonly VerifiedEvent[], erased: readonly ErasedFact[], configs0: Map<string, unknown>, guard?: SessionWorkGuard): Promise<Built> {
    let configs = configs0; const lostRoots = new Map<string, Set<string>>(); // spec 04 §6: read with until their note is back
    for (let round = 0; ; round++) {
      guard?.assertCurrent();
      if (!family) return { snap: null, ring: null, configs };
      let used: KeyRing | null = null;
      // Every ring this rebuild loaded; all but the one it settles on are zeroed (spec 15 §3: no key outlives its use).
      const loaded: KeyRing[] = [];
      const releases = new Map<KeyRing, () => void>();
      const drop = (value: KeyRing): void => { value.close(); releases.get(value)?.(); releases.delete(value); };
      let snap: Snapshot | null = null;
      try {
        snap = await rebuild({
          events,
          seedRecords: family.seed,
          ...(guard?.recordCandidates ? { candidateRecords: guard.recordCandidates } : {}),
          anchor: family.anchor,
          familyId: family.familyId,
          removals,
          heldBack,
          self: deps.device.pubkey,
          // spec 04 §2, 06 §6: keys come from the KeyStore and the folded vault.config facts. The last call is for the settled chain.
          keys: async (record, chain) => {
            guard?.assertCurrent();
            const guardedKeys: KeyStore = guard ? {
              get: (name) => (guard.trackKeyRead ?? guard.trackRead).call(guard, () => { const target = deps.keyStore, get = target.get; guard.assertCurrent(); return get.call(target, name); }),
              put: (name, bytes) => { guard.assertCurrent(); return keyStore.put(name, bytes); },
              delete: (name) => { guard.assertCurrent(); return keyStore.delete(name); },
            } : keyStore;
            const load = () => loadKeyRing({ keyStore: guardedKeys, record, vaultConfigs: configs, lostRoots, recipientPerson: deps.person, records: chain,
              ...(guard ? { signal: guard.scope.signal } : !opened ? { signal: opening.signal } : {}) });
            const r = guard ? await guard.scope.wait(load, (value) => value.close()) : opened ? await load() : await opening.acquire(load, (value) => value.close());
            if (guard) releases.set(r, guard.scope.defer(() => r.close()));
            loaded.push(r); guard?.assertCurrent(); opening.check();
            return (used = r);
          },
          caches: guard?.caches ?? { verify, open: openCache, ...(unreadable ? { unreadable } : {}) },
          erased,
          onError: shapeFault,
        });
      } catch (e) {
        for (const r of loaded) drop(r);
        throw e;
      }
      // spec 15 §3: a throw between the rebuild and the return still zeroes every ring this rebuild loaded.
      try {
        const next = snap ? foldedConfigs(snap) : null;
        const more = snap !== null && rootsLeftOut(snap, next!) && (await import('./keys/lost-root')).addLostRoots(snap, lostRoots); guard?.assertCurrent();
        const done = !snap || !more && configsKey(next!) === configsKey(configs) || round >= MAX_CONFIG_ROUNDS - 1;
        for (const r of loaded) if (!(done && snap && r === used)) drop(r);
        if (!snap) return { snap: null, ring: null, configs };
        if (done) return { snap, ring: used, configs, ...(used && releases.has(used) ? { release: releases.get(used)! } : {}) };
        configs = next!;
      } catch (e) {
        for (const r of loaded) drop(r);
        throw e;
      }
    }
  }

  /** The barrier rows as they stand after `pre`. */
  async function barrierRows(pre: Write | null, guard?: SessionWorkGuard): Promise<DeletedRow[]> {
    // spec 05 §7: event and blob rows are separate key spaces, so a row is keyed by type and id.
    const m = new Map((await checkedRead(guard, () => {
      const read = store.deletedRows; guard?.assertCurrent(); return read.call(store);
    })).map((r) => [barrierKeyOf(r), r] as const));
    for (const k of pre?.deleted?.del ?? []) m.delete(barrierKeyOf(k));
    for (const r of pre?.deleted?.put ?? []) m.set(barrierKeyOf(r), r);
    return [...m.values()];
  }

  /**
   * spec 05 §7: the erased events that record an author, counter and `l` stay predecessors in their device's sequence;
   * spec 05 §9 Restore: only those whose cause `snap` accepts, so a forged barrier row can't move any verdict.
   */
  const erasedOf = (rows: readonly DeletedRow[], snap: Snapshot | null): ErasedFact[] =>
    rows.flatMap((r) =>
      r.type === 'event' && r.author !== null && r.c !== null && r.l != null && r.cause != null && snap?.ledger.status.get(r.cause)?.kind === 'accepted'
        ? [{ id: r.id, author: r.author, c: r.c, l: r.l }]
        : [],
    );
  const erasedKey = (e: readonly ErasedFact[]): string => e.map((x) => x.id).sort().join(',');

  // Retire metadata before dispatch, including a write whose acknowledgement
  // later fails. This does not cancel the ingress learning the erasure itself.
  function retireInventoryFor(write: Write): void {
    if (write.deleted?.put?.some(row => row.type === 'event')) finiteReceiver?.retireInventory();
  }

  /** Final authority belongs after metadata sealing AND actual raw method lookup. */
  async function commitGuarded(write: Write, guard: SessionWorkGuard, built?: Built): Promise<void> {
    const sink = new Proxy(rawStore, {
      get(target, prop) {
        const method: unknown = Reflect.get(target, prop);
        if (prop === 'commit') return (owned: Write): Promise<void> => {
          retireInventoryFor(owned);
          guard.assertCurrent();
          if (built?.ring) { built.release?.(); committingReceiveRings.add(built.ring); }
          return (method as Store['commit']).call(target, owned);
        };
        return typeof method === 'function' ? method.bind(target) : method;
      },
    });
    await sealedMetaStore(sink, metaVault).commit(write);
    guard.afterCommit?.();
  }

  /** The raw events of the snapshot's accepted record chain, in chain order; null if one is somehow not at hand. */
  function rawChain(snap: Snapshot, guard?: SessionWorkGuard): VerifiedEvent[] | null {
    const rawRecords = guard ? new Map(recordRaw) : recordRaw;
    for (const ev of family?.seed ?? []) rawRecords.set(ev.id, ev);
    for (const ev of guard?.recordCandidates ?? []) rawRecords.set(ev.id, ev);
    if (snap.records.some((r) => !rawRecords.has(r.eventId))) {
      // The rebuild found the rest inside `family` facts it opened, and every opened fact is in the open cache.
      for (const r of (guard?.caches?.open ?? openCache).values()) {
        if (!r.ok || r.fact.content.type !== 'family') continue;
        const rec = verifySignedEvent(r.fact.content.set?.record, guard?.caches?.verify ?? verify);
        if (rec && rec.kind === KIND_FAMILY_RECORD) rawRecords.set(rec.id, rec);
      }
    }
    const out: VerifiedEvent[] = [];
    for (const r of snap.records) {
      const ev = rawRecords.get(r.eventId);
      if (!ev) return null;
      out.push(ev);
    }
    return out;
  }

  /** `deliveredEpochs` (sync/epoch-delivered.ts): local reads only, outside the writer lock (the caller re-checks its snapshot after the read). */
  async function deliveredEpochs(): Promise<DeliveredEpochsRead | null> {
    // Observed before the read begins (no await before this line), and handed out with it.
    const generation = stagingGeneration;
    if (closed || wiped || !writable) return null;
    // Cancelled with the other fan-out work when key access changes.
    const scope = new OpeningScope(); recordFanoutScopes.add(scope);
    const check = (): void => { if (closed || wiped || !writable) throw new Error('closed'); scope.check(); };
    try {
      const { readDeliveredEpochs } = await scope.wait(() => import('./sync/epoch-delivered')); check();
      const read = await readDeliveredEpochs({ store: rawStore, vault: metaVault, device: deviceKey, scope, check });
      return Object.defineProperty(read, 'stagingGeneration', { value: generation, enumerable: false, writable: false }) as DeliveredEpochsRead;
    } catch {
      return null;
    } finally {
      scope.cancel(); recordFanoutScopes.delete(scope);
      try { await scope.retired(); } catch { /* Reads only. */ }
    }
  }

  /** `wrapPublication().retireSuperseded` (sync/wrap-retirement.ts), under the writer lock against the accepted record the caller names. */
  async function retireSupersededWraps(options: RetireSupersededOptions): Promise<RetireSupersededResult> {
    if (!options || typeof options !== 'object' || typeof options.expectedRecord !== 'string' || !HEX64.test(options.expectedRecord)) return { kind: 'refused', reason: 'invalid-options' };
    const expected = options.expectedRecord;
    if (closed || wiped || !writable) return { kind: 'refused', reason: 'not-writer' };
    return locks.withLock(writeLock, async (): Promise<RetireSupersededResult> => {
      if (closed || wiped || !writable) return { kind: 'refused', reason: 'not-writer' };
      const snap = current;
      if (snap?.ledger.record.eventId !== expected) return { kind: 'refused', reason: 'stale-record' };
      // Cancelled with the other fan-out work when key access changes.
      const scope = new OpeningScope(); recordFanoutScopes.add(scope);
      const check = (): void => { if (closed || wiped || !writable || current !== snap) throw new Error('stale'); scope.check(); };
      try {
        const { retireSupersededWraps: retire } = await scope.wait(() => import('./sync/wrap-retirement')); check();
        const count = await retire({ rawStore, vault: metaVault, device: deviceKey, person: deps.person, snapshot: () => current, configs: () => vaultConfigs, scope, check,
          configuration: () => sessionOutboxConfiguration(current, { ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}), ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}) }) });
        if (count) sessionOutbox().notifyLocalCommit();
        return { kind: 'retired', count };
      } catch {
        return { kind: 'refused', reason: closed || wiped || !writable ? 'not-writer' : current !== snap || scope.signal.aborted ? 'stale-record' : 'storage-error' };
      } finally {
        scope.cancel(); recordFanoutScopes.delete(scope);
        try { await scope.retired(); } catch { /* Retirement cannot rewrite a known commit. */ }
      }
    });
  }

  const ensureRecordFanout = createRecordFanoutEntry({
    scopes: recordFanoutScopes, open: () => !closed && !wiped, writable: () => writable,
    snapshot: () => current, keyAccessRevision: () => accessSession + ':' + accessGeneration,
    run: async (options, scope, check) => {
      const refuse = (reason: RecordFanoutRefusal): RecordFanoutResult => ({ kind: 'refused', reason });
      const state = (): RecordFanoutResult | null => {
        check();
        const record = current?.records.at(-1);
        if (!record) return refuse('no-family');
        if (record.eventId !== options.expectedRecord) return refuse('stale-record');
        // spec 05 §1 (2 -> 1, M4 task 11b): the version that switches back to mode 1 is staged once more, for the farewell.
        if (record.storage.mode !== 2 && !farewellRecord(current!.records)) return refuse('not-mode2');
        if (record.managing !== deps.person) return refuse('not-managing');
        return null;
      };
      const before = state(); if (before) return before;
      const lock = locks.withLock; check();
      return lock.call(locks, writeLock, async () => {
        try {
          const beforeImport = state(); if (beforeImport) return beforeImport;
          const { stageRecordFanout } = await scope.wait(() => import('./sync/record-fanout')); check();
          const afterImport = state(); if (afterImport) return afterImport;
          return await stageRecordFanout({ store, snapshot: () => current, source: (snap) => rawChain(snap)?.at(-1) ?? null,
            person: deps.person, device: deviceKey, clock, rng: deps.rng, open: () => !closed, writable: () => writable,
            scope, sealMeta: (name, plain) => { if (!isSealedMetaName(name)) throw Error('unsealed record fanout metadata'); return metaVault.seal(name, plain); },
            commitSealed: (write) => rawStore.commit(write), notifyOutbox: () => sessionOutbox().notifyLocalCommit(),
          }, options);
        } finally {
          scope.cancel();
          try { await scope.retired(); } catch { /* Retirement cannot rewrite a known commit. */ }
        }
      }) as Promise<RecordFanoutResult>;
    },
  });

  const ensureRecordHistory = createRecordFanoutEntry({
    scopes: recordFanoutScopes, open: () => !closed && !wiped, writable: () => writable,
    snapshot: () => current, keyAccessRevision: () => accessSession + ':' + accessGeneration,
    run: async (options, scope, check) => {
      const refuse = (reason: RecordFanoutRefusal): RecordFanoutResult => ({ kind: 'refused', reason });
      const state = (): RecordFanoutResult | null => {
        check();
        const record = current?.records.at(-1);
        if (!record) return refuse('no-family');
        if (record.eventId !== options.expectedRecord) return refuse('stale-record');
        // Only the current sync-off transition can authorize accepted predecessor proof copies.
        if (record.storage.mode !== 1 || !farewellRecord(current!.records)) return refuse('not-mode2');
        if (record.managing !== deps.person) return refuse('not-managing');
        return null;
      };
      const before = state(); if (before) return before;
      const lock = locks.withLock; check();
      return lock.call(locks, writeLock, async () => {
        try {
          const beforeImport = state(); if (beforeImport) return beforeImport;
          const { stageRecordHistory } = await scope.wait(() => import('./sync/record-history')); check();
          const afterImport = state(); if (afterImport) return afterImport;
          return await stageRecordHistory({ store, snapshot: () => current, chain: rawChain,
            configuration: () => sessionOutboxConfiguration(current, {
              ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}),
              ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}),
            }),
            person: deps.person, device: deviceKey, clock, rng: deps.rng, open: () => !closed, writable: () => writable,
            scope, sealMeta: (name, plain) => { if (!isSealedMetaName(name)) throw Error('unsealed record history metadata'); return metaVault.seal(name, plain); },
            commitSealed: (write) => rawStore.commit(write), notifyOutbox: () => sessionOutbox().notifyLocalCommit(),
          }, options);
        } finally {
          scope.cancel();
          try { await scope.retired(); } catch { /* Retirement cannot rewrite a known commit. */ }
        }
      }) as Promise<RecordFanoutResult>;
    },
  });

  /**
   * Apply `pre` (rows the caller adds), rebuild, then reconcile, apply deletions and lift barrier rows whose cause no
   * longer counts (spec 05 §7 "The barrier follows its cause") with `pre` as ONE commit, and only then swap the snapshot
   * (a failed commit leaves the in-memory state matching the store). When the commit erased rows or lifted barrier rows,
   * the stored set has changed (erased facts now stand only as predecessors, lifted ones no longer do) while the adopted
   * snapshot was built before it, so rebuild once more over what was committed: no reader, and no later save, sees an
   * erased fact as held. Read-only sessions rebuild but never commit, erase or lift. Callers hold the write lock (or are
   * still opening; the opening settle goes through the same loop).
   */
  async function settle(rows: Rows, pre: Write | null, guard?: SessionWorkGuard): Promise<void> {
    // spec 05 §7: ids and hashes erased by the commits of this settle, collected across its passes.
    const erased: ErasedIds = { events: [], blobs: [] };
    const before = current; let notified = false;
    try {
      let changed = await settleOnce(rows, pre, erased, guard);
      // A pass that erased rows is followed by one built from the store without them; that pass erases nothing new (what it
      // would erase was gone already) and only lifts what has since lost its cause. Each lifting pass has fewer barrier rows
      // than the one before, and each erasing pass fewer stored rows, so this ends.
      while (changed > 0 && !guard?.scope.signal.aborted) changed = await settleOnce(await readRows(guard), null, erased, guard);
      notified = true; notify();
    } finally {
      // A later pass can fail after adopting a durable prefix; open observers must still hear that change once.
      if (guard && !notified && !closed && !wiped && current !== before) notify();
      // Whatever a pass committed is gone from the store even if a later pass failed, so listeners hear of it either way.
      announceErased(erased);
    }
  }

  /**
   * One pass of `settle` (no notification); returns how many rows its commit erased plus how many barrier rows it lifted
   * (0 when it committed nothing), and adds what its commit erased to `erased`.
   */
  async function settleOnce(rows: Rows, pre: Write | null, erased: ErasedIds, guard?: SessionWorkGuard): Promise<number> {
    const eff = pre ? applyToRows(rows, pre) : rows;
    const barrier = await barrierRows(pre, guard);
    const built = await checkedRead(guard, () => buildSnapshot(eff, [], barrier, guard));
    // spec 15 §3: the ring `built` holds is zeroed unless this pass adopts it, whatever throws before then.
    let adopted = false;
    try {
      guard?.checkCandidate?.(built.snap, barrier);
      // spec 02 §4: whatever removal an opened fact carries is kept from here on, before this pass is adopted. The ledger just built counted it already, so nothing is built again for it.
      if (built.snap) await keepFound(built.snap.ledger.removals, built.snap);
      let w: Write = pre ?? {};
      let candidateFamily = family;
      let candidateChain: VerifiedEvent[] | null = null;
      let lifted = 0;
      let erasedNow = 0;
      if (built.snap) {
        const now = clock.nowSeconds();
        // spec 05 §6 step 7: move rows between events and parked to match the new statuses.
        const rec = reconcile({ snapshot: built.snap, rows: { events: eff.events, parked: eff.parked }, self: deps.device.pubkey, hellos, now });
        // spec 05 §7: physically remove what the model deleted, judged over the rows as they stand after the moves.
        const after = applyToRows(eff, rec);
        // spec 05 §7, §9: nothing is erased while a restore or a re-key's import is under way. Not every key is in, so which facts still name a blob isn't known, and the restore would store again what this took away. The hold goes on counting (it is judged from `storedAt`), so the erasure comes with the first settle after the marker has gone.
        const restoring = (await checkedRead(guard, () => store.meta(RESTORE_MARKER))) !== null;
        // spec 02 §3 (decided 2026-11-10): nor while a confirmed device set-up awaits its packet (`setup-erasure-hold:`). A barrier written between the binding and the packet would leave the new device bound and never sent its data (the packet holds on any barrier). The hold ends when the device has what was sent, in this commit; the tombstones' own hold keeps counting.
        const heldNames = await checkedRead(guard, () => store.metaNames(SETUP_ERASURE_HOLD_PREFIX, SETUP_ERASURE_HOLD_LIMIT));
        const heldValues = await Promise.all(heldNames.names.map(name => checkedRead(guard, () => store.meta(name))));
        const setupHolds = setupErasureHolds({ ...heldNames, values: heldValues }, built.snap, now, heldNames.names.length > 0 ? await checkedRead(guard, () => latestRelaySec(store)) : null);
        const del: Write = restoring || setupHolds.holding ? {} : applyDeletions({ snapshot: built.snap, rows: after.events, parked: after.parked, blobHashes: after.blobHashes, outbox: after.outbox, now });
        w = mergeWrites(mergeWrites(w, rec), del);
        if (writable && setupHolds.release.length > 0) w = mergeWrites(w, { meta: Object.fromEntries(setupHolds.release.map(name => [name, null])) });
        // spec 05 §7: removing them from relays and media servers. The deletions this device owes (events it authored, blobs it uploaded) are queued with the erasure.
        if (writable && del.deleted?.put?.length) {
          const owed = removalRequests({ erased: del.deleted.put, outbox: after.outbox, device: deviceKey, now });
          if (Object.keys(owed).length > 0) w = mergeWrites(w, { meta: owed });
        }
        // spec 05 §7: a barrier row whose cause no longer counts goes in the same commit, so its id can be received again.
        if (writable) {
          const lift = liftBarrier(built.snap, barrier);
          if (lift.length > 0) {
            w = mergeWrites(w, { deleted: { del: lift } });
            lifted = lift.length;
          }
        }
        // spec 02 §4 "Notices": whatever this pass learnt of, from a fact, a delivery, a notice or this device's own signer, goes out to the family once.
        const notices = writable ? await checkedRead(guard, () => noticesToWrite(built.snap!, after.events, now)) : null;
        if (notices) w = mergeWrites(w, notices);
        // spec 05 §9 Contents (M1c final review H3, L7): `meta` `records` holds the accepted chain, raw, once there is one,
        // so the export carries every version the device trusts, not only the ones it was given at setup.
        const chain = rawChain(built.snap, guard);
        candidateChain = chain;
        const wires = chain ? JSON.stringify(chain.map(wireJson)) : null;
        const before = pre?.meta && META.records in pre.meta ? pre.meta[META.records] : storedRecords;
        // spec 01 §3 "The accepted chain only grows": what is persisted is never shorter than the chain this session already accepted, and what the
        // device holds joins its seed, so no later rebuild of this session starts from below it.
        if (wires !== null && wires !== before && (current?.records.length ?? 0) <= chain!.length) w = mergeWrites(w, { meta: { [META.records]: wires } });
        if (family && chain) {
          const have = new Set(family.seed.map((e) => e.id));
          const extra = chain.filter((e) => !have.has(e.id));
          if (extra.length > 0) candidateFamily = { ...family, seed: [...family.seed, ...extra] };
        }
      }
      // A pass that outlived a bounded `close` stores nothing (and does not pretend it did).
      if (wiped) throw new Error('the session is closed');
      if (writable && !isEmptyWrite(w)) {
        guard?.assertCurrent();
        if (guard) await commitGuarded(w, guard, built);
        else {
          retireInventoryFor(w);
          // Metadata-signal abort listeners may synchronously close the session.
          if (closed || wiped || !writable) throw new Error('the session is closed or read-only');
          await store.commit(w);
        }
        // A dispatched transaction is observed through settlement; cancellation cannot roll it back.
        if (!wiped && w.meta && META.records in w.meta) storedRecords = w.meta[META.records] ?? null;
        // spec 05 §7: the barrier rows `applyDeletions` put are exactly the events and blobs this commit erased (restore's
        // imported barrier rows are not put through a settle).
        for (const r of w.deleted?.put ?? []) (r.type === 'event' ? erased.events : erased.blobs).push(r.id);
        erasedNow = w.deleted?.put?.length ?? 0;
      }
      // A pass that outlived a bounded `close` (it zeroed the session's memory meanwhile) adopts nothing.
      if (wiped || guard && closed) return 0;
      // Keep already durable signed-chain knowledge even if retirement callbacks cancel
      // this adoption: a queued refresh must not rebuild below the committed record floor.
      family = candidateFamily;
      if (candidateChain) for (const record of candidateChain) recordRaw.set(record.id, record);
      const liveGuardBeforeRetirement = guard && !guard.scope.signal.aborted;
      deviceSetupSourceOwner?.revoke();
      // Idle abort listeners are caller callbacks: retirement can close/refresh the session.
      // Preserve already-known commits, but do not adopt a candidate after that reentry.
      if (wiped || closed) return 0;
      if (liveGuardBeforeRetirement) guard.assertCurrent();
      if (guard?.caches) { for (const entry of guard.caches.verify) verify.add(entry); for (const [id, value] of guard.caches.open) openCache.set(id, value); }
      // Verdicts are about verified ids and are re-checked against the keys on use, so the guard shares the session's memo (nothing to merge back).
      markHeld(built.snap); // before anything looks at it
      current = built.snap;
      if (ring && ring !== built.ring) ring.close();
      ring = built.ring;
      adopted = true; built.release?.();
      vaultConfigs = built.configs;
      guard?.afterAdopt?.();
      finiteReceiver?.revalidate();
      // The deleted facts are gone from the store; their opened copies go too.
      for (const id of built.snap?.model.deleted ?? []) openCache.delete(id);
      return erasedNow + lifted;
    } finally {
      if (built.ring) committingReceiveRings.delete(built.ring);
      if (!adopted) { built.ring?.close(); built.release?.(); }
    }
  }

  const internals: SessionInternals = {
    store,
    // The session's copy; once it is zeroed (close) nothing may sign with it.
    get device() {
      if (wiped) throw new Error('the session is closed');
      return deviceKey;
    },
    clock,
    rng: deps.rng,
    mode: () => current?.records[current.records.length - 1]?.storage.mode ?? 1,
    snapshot: () => current,
    writeTier: (vaultOwner: string, tierName: TierName, tierId?: string) => {
      const entry = current?.ledger.record.vaults.find((v) => v.pubkey === vaultOwner);
      return current && entry && rootUndecided(current, entry) ? null : ring?.writeTier(vaultOwner, tierName, tierId, current?.ledger) ?? null;
    },
    epochKey: (tierId: string, epochId: string) => (ring && oneKey(ring.keyFor, tierId, epochId, current && firstRoot(current.ledger, tierId, epochId))) ?? null, // what readers of the older epoch hold
    // spec 05 §6: the fact is judged by the device's own model before it is stored.
    candidate: async (extra: readonly VerifiedEvent[]) => {
      const built = await buildSnapshot(await readRows(), extra, await store.deletedRows());
      built.ring?.close(); // a candidate adopts nothing, and its keys are not kept
      return built.snap;
    },
    // spec 05 §3: a deleted fact keeps its counter, so the next counter and a batch's range still count it.
    ownDeletedCounters: async () => (await store.deletedRows(deps.device.pubkey)).flatMap((r) => (r.c === null ? [] : [r.c])),
    get writable() {
      return writable;
    },
  };

  try {
    const anchor = await store.meta(META.anchor);
    const familyId = await store.meta(META.familyId);
    const recordsText = await store.meta(META.records);
    if (anchor !== null && familyId !== null && recordsText !== null) {
      let wires: unknown;
      try {
        wires = JSON.parse(recordsText);
      } catch {
        wires = null;
      }
      if (!Array.isArray(wires) || !wires.every((w): w is string => typeof w === 'string')) throw new Error('openFathom: corrupt family records in the database');
      const seed = wires.flatMap((w) => {
        const ev = trustStored(parseWire(w));
        return ev ? [ev] : [];
      });
      family = { anchor, familyId, seed };
      storedRecords = recordsText;
    }
    const kept = await keyStore.get(KEPT_REMOVALS_NAME);
    storedRemovals = removals = readKeptRemovals(kept); kept?.fill(0);
    await settle(await readRows(), null);
  } catch (e) {
    opening.cancel();
    throw e;
  }

  /**
   * Save under the write lock the caller already holds, then reconcile + deletions in one commit (spec 05 §6 step 7, §7).
   * `meta` goes into the save's own commit (M1c final review L2: what belongs with the facts lands with them or not at
   * all), by handing `saveMany` a store whose one commit carries it.
   */
  async function saveManyHeld(reqs: readonly SaveRequest[], sealed?: readonly SealedFact[], meta?: Record<string, string | null>, related?: Write): Promise<SaveManyResult> {
    if (!writable || closed || wiped) return { ok: false, reason: 'not-writer' };
    let r: SaveManyResult;
    try {
      // The actual import remains inside the native writer reservation through settlement.
      const { saveMany } = await import('./pipeline/save');
      if (!writable || closed || wiped) return { ok: false, reason: 'not-writer' };
      let s: SessionInternals = internals;
      if (meta || related) {
        const withMeta = new Proxy(store, {
          get(target, key) {
            if (key === 'commit') return (w: Write) => target.commit(mergeWrites(w, related ?? { meta }));
            const v: unknown = Reflect.get(target, key);
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        });
        // Every other member (and the live `writable` getter) comes from `internals`.
        s = Object.create(internals, { store: { value: withMeta } }) as SessionInternals;
      }
      r = await saveMany(reqs, s, sealed ? { sealed } : {});
    } catch (e) {
      // A bounded `close` zeroed the keys while this write was stuck: it has no key to go on with (spec 15 §3-§4).
      if (wiped) return { ok: false, reason: 'no-key' };
      throw e;
    }
    if (!r.ok) return r;
    await settle(await readRows(), null);
    return { ...r, snapshot: current ?? r.snapshot };
  }

  function saveManyLocked(reqs: readonly SaveRequest[], opts: SaveManyOptions = {}): Promise<SaveManyResult> {
    /** Spec 15 §1: on a removed device that is the reason a save is refused for, whatever else stands in its way: it would lie past the cut. Any other one would send the person after something that can't help. */
    const removed = (): SaveManyResult | null => current && removedHere(current.ledger, deviceKey.pubkey) ? { ok: false, reason: 'refused', detail: 'beyond-cut' } : null;
    if (!writable || closed) return Promise.resolve(removed() ?? { ok: false, reason: 'not-writer' });
    const expectedRecord = opts.expectedRecord;
    const concern = opts.concern && { ...opts.concern };
    const expectedItems = opts.expectedItems?.map((item) => ({ ...item, factIds: item.factIds === null ? null : [...item.factIds].sort() }));
    const orderRelated = (a: { item: string }, b: { item: string }) => a.item < b.item ? -1 : a.item > b.item ? 1 : 0;
    const expectedRelatedItems = opts.expectedRelatedItems?.map((relation) => ({ ...relation,
      items: relation.items.map((item) => ({ item: item.item, factIds: [...item.factIds].sort() })).sort(orderRelated),
    }));
    return locks.withLock(writeLock, async () => {
      const gone = removed();
      if (gone) return gone;
      for (const expected of expectedItems ?? []) {
        const actual = current?.model.items.get(itemKey(expected.vaultOwner, expected.item, expected.type))?.result.state?.factIds ?? null;
        if (JSON.stringify(actual === null ? null : [...actual].sort()) !== JSON.stringify(expected.factIds)) return Promise.resolve({ ok: false as const, reason: 'refused' as const, detail: 'stale-item' });
      }
      for (const expected of expectedRelatedItems ?? []) {
        const actual = [...(current?.model.items.values() ?? [])].flatMap((item) => {
          const state = item.result.state;
          return item.vaultOwner === expected.vaultOwner && item.type === expected.type && state?.fields[expected.field] === expected.value
            ? [{ item: item.item, factIds: [...state.factIds].sort() }] : [];
        }).sort(orderRelated);
        if (JSON.stringify(actual) !== JSON.stringify(expected.items)) return Promise.resolve({ ok: false as const, reason: 'refused' as const, detail: 'stale-item' });
      }
      if (opts.still?.() === false) return { ok: false as const, reason: 'refused' as const, detail: 'stale-item' };
      if (expectedRecord !== undefined && current?.records.at(-1)?.eventId !== expectedRecord) return Promise.resolve({ ok: false as const, reason: 'refused' as const, detail: 'stale-family-record' });
      if (concern) {
        const { concernWrite } = await import('./sync/concern-send');
        if (!current || !writable || closed || wiped) return { ok: false, reason: 'not-writer' } as const;
        const related = concernWrite(current, deps.person, deviceKey, reqs, concern, clock, metaVault);
        if (!related) return { ok: false, reason: 'refused', detail: 'invalid-concern' } as const;
        return saveManyHeld(reqs, undefined, undefined, related);
      }
      return saveManyHeld(reqs);
    });
  }

  // The sign queue lives in the store's meta, so a pending batch and its template survive a restart (spec 03 §3).
  // Its writes stop once the session is read-only or closed (M1c final review L5): a drain can outlive `close()` while
  // the signer answers, and by then another tab may hold the store. The check sits right at the commit.
  const queueStore = new Proxy(store, {
    get(target, key) {
      if (key === 'commit') return (w: Write) => (writable && !closed ? target.commit(w) : Promise.resolve());
      const v: unknown = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  const queueKv = storeKV(queueStore, META.signQueue);
  const queueOpen = (): boolean => writable && !closed;
  const signQueueOf = (signer: IdentitySigner): SignQueue => createSignQueue({ kv: queueKv, signer, clock, locks, device: deps.device.pubkey, writable: queueOpen });
  const signQueue: SignQueue | null = deps.signer ? signQueueOf(deps.signer) : null;

  /** The batch fact's request for a signed batch, in the person's widest tier (spec 06 §4 batch row). */
  function batchFactRequest(item: QueueItem, snap: Snapshot): SaveRequest | null {
    const signed = item.signed ? verifySignedEvent(item.signed) : null;
    const batch = signed ? parseBatch(signed) : null;
    const record = snap.records[snap.records.length - 1];
    if (!signed || !batch || !record) return null;
    return {
      vaultOwner: deps.person,
      tierName: familyViewOf(record).children.has(deps.person) ? 'own' : 'family',
      content: { type: 'batch', item: batch.eventId.slice(0, 32), op: 'create', set: { batch: JSON.parse(wireJson(signed)) as unknown } },
    };
  }

  /** Queue ids whose batch fact could not be saved in this session (in memory only): `batchDueNow`'s shortcut for a signed item skips them, so an item that can never save (a signer-only device has no keys to seal it with) is not asked for every tick. A hold is not a failure. A new session starts empty, so its first round tries the item again. */
  const saveFailed = new Set<string>();

  async function requestBatch(): Promise<BatchAnswer | null> {
    if (!writable || closed || !signQueue || !deps.signer) return null;
    const queue = signQueue;
    const me = deps.device.pubkey;
    // spec 03 §3 (decided in M1b): the signer must be one of the person's allowed signers, or its batch would never be valid.
    const rec0 = current?.records[current.records.length - 1];
    if (!rec0 || !allowedSigners(rec0, deps.person).has(deps.signer.pubkey)) return null;

    // 1. Find or build the item for the next position, under the write lock (it reads the store). The same read says whether the item is already signed (Plan-1).
    const found = await locks.withLock(writeLock, async (): Promise<{ id: string; signed: boolean } | null> => {
      const snap = current;
      if (!writable || !snap) return null;
      const n = snap.ledger.chainFor(me, deps.person).length + 1;
      const qid = batchQueueId(me, n);
      // spec 03 §3: the first template for a position is the one that is ever sent; an existing item is never rebuilt.
      const existing = await queue.get(qid);
      if (existing === null) {
        const { events } = await store.readAll();
        const t = nextBatchTemplate(snap, events, me, deps.person, deps.rng, clock.nowSeconds(), { deleted: await store.deletedRows(me), latestRelaySec: await latestRelaySec(store) });
        if (!t) return null;
        await queue.enqueue(qid, 'Confirm your recent changes', t);
      }
      return { id: qid, signed: existing?.state === 'signed' };
    });
    if (found === null) return null;
    const { id } = found;

    // 2. Ask the signer, with no lock held: it may take minutes, and a refusal or silence just leaves the item (spec 03 §3).
    // A drain asks every due item of the shared sign queue (a recovery's or a removal's closing batch has a task of its own, and its own mark), not only this one. So an item that is already
    // signed needs no ask: it goes straight to step 3, which saves it or says `held`, and the other items are left to their own tasks (Plan-1, spec 03 §3 "no answer, no ask until something outside").
    // Only the item's own state decides, never the hold: a batch that is held but not yet signed is still asked. `retryBatch` ends here too.
    if (!found.signed) await queue.drain();

    // 3. A signed item becomes a `batch` fact.
    return locks.withLock(writeLock, async (): Promise<BatchAnswer | null> => {
      if (closed) return null;
      const item = await queue.get(id);
      const snap = current;
      if (!item || item.state !== 'signed' || !writable || !snap) return item;
      // Stale if the chain moved on while the signer was answering (another save got this position).
      if (batchQueueId(me, snap.ledger.chainFor(me, deps.person).length + 1) !== id) return item;
      // Asked inside the lock: `writeQueuePassed` fences what got past here before a hold began. The same item at the same position is saved by the next call, so nothing is signed twice (03 §3).
      if (deps.batchSaveHeld?.()) return { ...item, state: 'held' };
      const req = batchFactRequest(item, snap);
      if (!req) { saveFailed.add(id); return item; }
      // `lastBatchAt` lands in the batch fact's own commit (M1c final review L2).
      const saved = await saveManyHeld([req], undefined, { [META.lastBatchAt]: String(clock.nowSeconds()) });
      if (!saved.ok) saveFailed.add(id);
      if (saved.ok) {
        // The batch is in the chain now (n has moved on), so its queue item has done its job. (A separate commit: a
        // leftover item only makes the next call find the position moved on.)
        await queue.forget(id);
      }
      return item;
    });
  }

  async function retryBatch(n?: number): Promise<BatchAnswer | null> {
    if (!writable || closed || !signQueue || !deps.signer) return null;
    const queue = signQueue;
    const me = deps.device.pubkey;
    const stale = await locks.withLock(writeLock, async (): Promise<{ item: QueueItem | null } | null> => {
      const snap = current;
      if (!writable || !snap) return { item: null };
      const at = snap.ledger.chainFor(me, deps.person).length + 1;
      const qid = batchQueueId(me, n ?? at);
      if ((n ?? at) !== at) return { item: await queue.get(qid) };
      // spec 03 §3: only on the person's request is a refused template dropped, so `requestBatch` builds a new one.
      if ((await queue.get(qid))?.state === 'rejected') await queue.forget(qid);
      return null;
    });
    return stale ? stale.item : requestBatch();
  }

  function recoveryContext(): import('./pipeline/recovery-port').RecoveryPortDeps {
    return { device: deps.device.pubkey, person: deps.person, rng: deps.rng, clock, locks, writeLock,
      store, queueKv, queueOpen, snapshot: () => current, ring: () => ring, internals, holdsRoot: rootToWrite, save: saveManyHeld };
  }

  /**
   * spec 05 §6 steps 1-2 over `raws`, then one settle. With `allWraps` (restore only, spec 05 §9) a verified gift wrap is
   * kept whoever it is addressed to; everything else goes through `admit` unchanged.
   */
  async function receiveHeld(raws: readonly unknown[], allWraps: boolean): Promise<ReceiveResult> {
    if (!writable || closed) return notWriter(raws);
    return locks.withLock(writeLock, () => receiveUnderLock(raws, allWraps));
  }

  async function receiveUnderLock(raws: readonly unknown[], allWraps: boolean, guard?: FiniteReceiveGuard): Promise<ReceiveResult> {
      guard?.assertCurrent();
      if (!writable) return notWriter(raws);
      const rows = await readRows(guard);
      const known = new Set<string>([...rows.events.map((r) => r.id), ...rows.parked.map((r) => r.id)]);
      const deleted = await checkedRead(guard, () => store.deletedIds(claimedIds(raws)));
      const kept: VerifiedEvent[] = [];
      const own: ReceiveResult = { stored: [], dropped: [] };
      let rest: readonly unknown[] = raws;
      if (allWraps && Array.isArray(raws)) {
        const others: unknown[] = [];
        const seen = new Set<string>();
        for (const raw of raws) {
          // spec 05 §6 step 1: the barrier comes first; then full verification (step 2).
          const claimed = claimedId(raw);
          const ev = claimed !== null && deleted.has(claimed) ? null : verifySignedEvent(raw, verify);
          if (!ev || ev.kind !== KIND_GIFT_WRAP || deleted.has(ev.id)) {
            others.push(raw); // admit drops it with its reason, or takes it (a fact)
            continue;
          }
          if (known.has(ev.id) || seen.has(ev.id)) {
            own.dropped.push({ id: ev.id, reason: 'duplicate' });
            continue;
          }
          seen.add(ev.id);
          kept.push(ev);
          own.stored.push(ev.id);
        }
        rest = others;
      }
      // spec 05 §6 steps 1-2.
      const { admitted, result } = admit(rest, { deleted, known, addressees: new Set([deps.device.pubkey, deps.person]), verify: guard?.caches?.verify ?? verify });
      const allowed = guard ? admitted.filter((event) => guard.accepts(event)) : admitted;
      const all = [...kept, ...allowed];
      const merged: ReceiveResult = { stored: [...own.stored, ...(guard ? allowed.map((event) => event.id) : result.stored)], dropped: [...own.dropped, ...result.dropped] };
      if (all.length === 0) return merged;
      const now = clock.nowSeconds();
      const parkedNew: ParkedRow[] = [];
      const wraps: EventRow[] = [];
      // spec 05 §6 step 3: events imported from an export are never capped or aged out; the mark stays with the row.
      const mark = allWraps ? { imported: true } : {};
      for (const ev of all) {
        // Facts enter `parked` as 'new'; the reconcile in settle() moves the accepted ones to `events` (spec 05 §6 step 7).
        if (ev.kind === KIND_FACT) parkedNew.push({ id: ev.id, wire: wireJson(ev), author: ev.pubkey, reason: 'new', since: now, nextRetry: null, ...mark });
        // Gift wraps are stored as they came, unopened (M4 opens them); they are not facts, so reconcile leaves them in `events`.
        else wraps.push({ id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: null, c: null, authored: false, storedAt: now, ...mark });
      }
      const pre: Write = {};
      if (parkedNew.length > 0) pre.parked = { put: parkedNew };
      if (wraps.length > 0) pre.events = { put: wraps };
      try {
        await settle(rows, pre, guard);
      } catch (e) {
        if (wiped) return notWriter(raws); // a bounded `close` zeroed the session while this was stuck: nothing was stored
        throw e;
      }
      return merged;
  }

  async function batchDueNow(): Promise<boolean> {
    const snap = current;
    if (!snap || closed) return false;
    // A batch signed for the next position only needs saving, whatever the cadence says: one that stood aside for a device set-up, or was answered as the session closed, lands on the next round (03 §3). Once in a session: an id whose save has failed goes back to the cadence's own rule.
    const next = batchQueueId(deps.device.pubkey, snap.ledger.chainFor(deps.device.pubkey, deps.person).length + 1);
    if (signQueue && !saveFailed.has(next) && (await signQueue.get(next))?.state === 'signed') return true;
    const raw = await store.meta(META.lastBatchAt);
    const last = raw !== null && /^\d{1,16}$/.test(raw) ? Number(raw) : null;
    return batchDue(snap, deps.device.pubkey, deps.person, clock.nowSeconds(), last);
  }

  /** The notices this device owes (spec 02 §4 "Notices"), for the write of the pass that found the removal. */
  async function noticesToWrite(snapshot: Snapshot, rows: readonly EventRow[], now: number): Promise<Write | null> {
    if (removals.length === 0) return null;
    const { owedNotices } = await import('./sync/removal-notice'), at = clampCreatedAt(now, await latestRelaySec(store)); // Its date as a fact's (05 §3).
    return wiped ? null : owedNotices({ snapshot, person: deps.person, device: deviceKey, kept: removals, rows, made: noticesMade, now: at, rng: deps.rng, verify });
  }

  /** Keeps removals that came from outside the stored facts, and judges the family again if any is new (spec 02 §4). */
  async function addRemovals(found: readonly KeptRemoval[]): Promise<boolean> {
    return locks.withLock(writeLock, () => takeRemovals(found));
  }
  /** The same for a caller that holds the write lock. */
  async function takeRemovals(found: readonly KeptRemoval[]): Promise<boolean> {
    if (closed || wiped || !writable || !current || !(await keepFound(found, current))) return false;
    await settle(await readRows(), null);
    return true;
  }

  /** The key messages kept here unused (spec 04 §5) that may be taken in now: beside a different key, or laid by for a sender whose removal doesn't stand here any more, or never could be told. */
  async function heldKeys(): Promise<{ id: string; device: string; beside: boolean }[]> {
    const snap = current; if (!snap || closed) return [];
    const [{ epochBringersName, readBringers, rootsHeldName }, { listedDevice, provedRemoved }] = await Promise.all([import('./keys/epoch-bringers'), import('./bindings/signer-only')]);
    const { record } = snap.ledger, out: { id: string; device: string; beside: boolean }[] = [];
    for (const name of new Set(record.vaults.flatMap((entry) => [rootsHeldName(entry.vaultId), ...Object.values(entry.tiers).map(epochBringersName)]))) {
      const raw = await deps.keyStore.get(name);
      for (const held of readBringers(raw).held) if (!provedRemoved(snap.ledger, held.device) && Object.keys(record.devices).some((person) => listedDevice(record, person, held.device))) out.push(held);
      raw?.fill(0);
    }
    return out;
  }
  const session: Fathom = {
    inspectDeviceSetupSourcePreparations: deviceSetupSourceEntry.inspect,
    readDeviceSetupSourcePacket: deviceSetupSourceEntry.packet,
    checkDeviceSetupSource: deviceSetupSourceEntry.check,
    issueDeviceSetupSource: deviceSetupSourceEntry.issue,
    acceptDeviceSetupSourceHello: deviceSetupSourceEntry.hello,
    cancelDeviceSetupSource: deviceSetupSourceEntry.cancel,
    confirmDeviceSetupSource: deviceSetupSourceEntry.confirm,
    stageDeviceSetupSource: deviceSetupSourceEntry.stage,
    openFiniteFactReceive,
    acceptDeviceRecordEnvelope,
    acceptDeviceEpochEnvelope,
    outbox: sessionOutbox,
    removals: () => (removalQueue ??= createRemovalQueue({ store, device: deviceKey, open: () => !closed && !wiped, writable: () => writable, nowSec: () => clock.nowSeconds(),
      locked: (fn) => locks.withLock(writeLock, fn), ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}),
      configuration: () => sessionOutboxConfiguration(current, {
        ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}),
        ...(deps.outboxMediaPolicy ? { mediaPolicy: deps.outboxMediaPolicy } : {}),
        ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}),
      }) })),
    seedOutboxHistory: (options) => sessionOutbox().seedHistory(options),
    wrapPublication: () => {
      const port = sessionOutbox();
      return Object.freeze({
        prepareRecordPublication: port.prepareRecordPublication, beginRecordPublication: port.beginRecordPublication, releaseRecordPublication: port.releaseRecordPublication,
        prepareEpochPublication: port.prepareEpochPublication, beginEpochPublication: port.beginEpochPublication, releaseEpochPublication: port.releaseEpochPublication,
        prepareRerootPublication: port.prepareRerootPublication, beginRerootPublication: port.beginRerootPublication, releaseRerootPublication: port.releaseRerootPublication,
        prepareRootLockRepair: port.prepareRootLockRepair, identityRootLocks: port.identityRootLocks,
        prepareHelloPublication: port.prepareHelloPublication, beginHelloPublication: port.beginHelloPublication, releaseHelloPublication: port.releaseHelloPublication,
        prepareHistoryPublication: port.prepareHistoryPublication, beginHistoryPublication: port.beginHistoryPublication, releaseHistoryPublication: port.releaseHistoryPublication,
        retireSuperseded: retireSupersededWraps,
      });
    },
    prepareFactRepair: (options) => sessionOutbox().prepareFactRepair(options),
    prepareMediaRepair: (options) => sessionOutbox().prepareMediaRepair(options),
    offerNoticesAgain: (endpoint, held) => sessionOutbox().offerNoticesAgain(endpoint, held),
    ensureRecordFanout,
    ensureRecordHistory,
    ensureFamilyEpochFanout,
    ensureChildEpochFanout,
    deliveredEpochs,
    epochStagingGeneration: () => stagingGeneration,
    async recordEpochHandover(built, recipient, carried) {
      if (!writable || closed || wiped) return 'closed';
      try { return await locks.withLock(writeLock, () => commitHandover(built, recipient, carried, true)); } catch { return 'failed'; }
    },
    authenticateBlobUpload: (token, signal) => sessionOutbox().authenticateBlobUpload(token, signal),
    beginBlobUploadAuthentication: (token, signal) => sessionOutbox().beginBlobUploadAuthentication(token, signal),
    authenticateRelay,
    farewellOwed: () => sessionOutboxConfiguration(current, {
      ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}),
      ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}),
    }).farewell === true,
    farewellRelays: () => {
      const configuration = sessionOutboxConfiguration(current, {
        ...(deps.outboxEndpoints ? { codec: deps.outboxEndpoints } : {}),
        ...(deps.outboxRepairRelays ? { repairRelays: deps.outboxRepairRelays } : {}),
      });
      return configuration.farewell === true ? (configuration.previous ?? []).map((target) => target.id) : [];
    },
    get person() { return deps.person; },
    reminderIdKey() { if (closed || wiped) throw new Error('the session is closed'); return reminderIdKey(deviceKey.secretKey); },
    get keyAccessRevision() { return `${accessSession}:${accessGeneration}`; },
    canReadEpoch(tierId, epoch) {
      return !closed && !wiped && ring !== null && canRead(ring.keyFor, tierId, epoch);
    },
    async refreshKeys() {
      deviceSetupSourceOwner?.revoke();
      for (const scope of deviceSetupSourceScopes) scope.cancel();
      for (const scope of recordFanoutScopes) scope.cancel();
      for (const scope of deviceEnvelopeScopes) scope.cancel();
      finiteReceiver?.refresh();
      if (closed || !writable) throw new Error('refreshKeys: session is closed or read-only');
      await locks.withLock(writeLock, async () => {
        if (closed || !writable) throw new Error('refreshKeys: session is closed or read-only');
        await settle(await readRows(), null);
        if (!closed && !wiped) accessGeneration++;
      });
    },
    get writable() {
      return writable;
    },
    snapshot: () => current,
    subscribe(fn) {
      if (closed) return () => {}; // spec 15 §4: a closed session tells nobody anything
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },

    async setFamily({ anchor, familyId, records }) {
      if (closed) throw new Error('setFamily: the session is closed');
      if (!writable) throw new Error('setFamily: this session is read-only (another tab holds the writer lock)');
      if (!HEX64.test(anchor) || !HEX32.test(familyId)) throw new Error('setFamily: anchor must be 64 and familyId 32 lowercase hex');
      await locks.withLock(writeLock, async () => {
        if (!writable) throw new Error('setFamily: the session is closed');
        const prev = { family, vaultConfigs };
        family = { anchor, familyId, seed: [...records] };
        vaultConfigs = new Map();
        try {
          // spec 05 §4 meta: the anchor, family id and the record events the device was given, in one commit with the rebuild's
          // moves; once a chain resolves, settle() keeps only the accepted chain there (05 §9).
          await settle(await readRows(), { meta: { [META.anchor]: anchor, [META.familyId]: familyId, [META.records]: JSON.stringify(records.map(wireJson)) } });
        } catch (e) {
          family = prev.family;
          vaultConfigs = prev.vaultConfigs;
          throw e;
        }
      });
    },

    receive(raws) {
      return receiveHeld(raws, false);
    },

    followHello(hello) {
      if (!writable || closed || !current || !noteHelloKey(current, hellos, hello)) return false;
      finiteReceiver?.revalidate();
      return true;
    },
    endHello(device) {
      for (const [member, hello] of hellos.byMember) if (hello.device === device) hellos.byMember.delete(member);
      hellos.waiting.delete(device);
      if (!closed) finiteReceiver?.revalidate();
    },
    followedKeys() {
      const snap = current;
      return snap ? helloKeysNow(snap, hellos, { size: 0 }).map(({ member, device }) => ({ member, device })) : [];
    },

    async heldKeyDevices() { return [...new Set((await heldKeys()).flatMap(({ device, beside }) => beside ? [device] : []))].sort(); },
    keepRemovals: (found) => addRemovals(found.flatMap(({ event, from }) => { const kept = signedRemoval(event, from, verify); return kept ? [kept] : []; })),
    async receiveNotices(raws) {
      if (!current || raws.length === 0) return false;
      const { openRemovalNotice } = await import('./sync/removal-notice'), snap = current;
      if (!snap || closed) return false;
      const authors = new Set(session.noticeAuthors()), { familyId } = snap.ledger.record;
      const found = raws.flatMap((raw) => { const kept = openRemovalNotice(raw, familyId, verify); return kept && authors.has(kept.from[0]!) ? [kept] : []; });
      return found.length > 0 && addRemovals(found);
    },
    noticeAuthors(turn) {
      const snap = current;
      return snap ? [...new Set([deps.device.pubkey, ...familyDevices(snap.records, new Map()), ...helloKeysNow(snap, hellos, { size: 0 }).map(({ device }) => device), ...waitingKeys(snap, hellos, turn)])].sort() : [];
    },
    keptRemovals: () => removals,
    async heldKeyMessages() {
      const ids = new Set((await heldKeys()).map(({ id }) => id));
      return ids.size === 0 ? [] : (await store.events()).filter(row => row.kind === 1059 && ids.has(row.id)).map(({ id, wire }) => ({ id, wire }));
    },

    async storedKeyMessages() {
      const { STORED_KEYS_OFFERED, storedKeyMessages } = await import('./sync/stored-keys');
      if (!current || closed || !writable || await store.meta(STORED_KEYS_OFFERED) !== null) return null;
      return storedKeyMessages(await store.events(), deviceKey, current.ledger, () => !closed && !wiped, async () => { await deps.pause?.(0); });
    },
    async storedKeysOffered() {
      const { STORED_KEYS_OFFERED } = await import('./sync/stored-keys');
      if (!closed && writable) await store.commit({ meta: { [STORED_KEYS_OFFERED]: '1' } });
    },

    async heldWraps(ids) {
      const wanted = new Set(ids);
      return (await store.events()).filter(row => row.kind === 1059 && wanted.has(row.id)).map(({ id, wire }) => ({ id, wire }));
    },

    async storeChildRootLocks({ vaultId, child }) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return locks.withLock(writeLock, async (): Promise<StoreChildLocksResult> => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' };
        const rec = current?.records[current.records.length - 1];
        if (!rec) return { ok: false, reason: 'no-family' };
        // spec 04 §3: only a guardian of the family keeps the child's locks, and only for a child the accepted record lists.
        if (!rec.guardians.some((g) => g.pubkey === deps.person)) return { ok: false, reason: 'not-a-guardian' };
        const entry = rec.vaults.find((v) => v.vaultId === vaultId && v.pubkey === child);
        if (!entry || !rec.children.some((c) => c.pubkey === child)) return { ok: false, reason: 'not-a-child-vault' };
        const bytes = await keyStore.get(rootKeyName(vaultId, entry.rootFp));
        if (!bytes || bytes.length !== 32) {
          bytes?.fill(0);
          return { ok: false, reason: 'no-root' };
        }
        const root = toHex(bytes);
        bytes.fill(0);
        if (rootFingerprint(root) !== entry.rootFp) return { ok: false, reason: 'no-root' };
        // Once per child: a lock to the child's identity already in the database means this was done (a repeat after a crash adds nothing).
        const rows = await readRows();
        const tagged = (wire: string): boolean => (parseWire(wire) as { tags?: string[][] } | null)?.tags?.some((t) => t[0] === 'p' && t[1] === child) === true;
        if (rows.events.some((r) => r.kind === KIND_GIFT_WRAP && tagged(r.wire))) return { ok: true, stored: 0 };
        const now = clock.nowSeconds();
        const recipients = [...new Set([...rec.guardians.map((g) => g.pubkey), child])];
        const puts: EventRow[] = recipients.map((recipient) => {
          const ev = buildRootLock({ device: deviceKey, recipient, vaultId, root, rng: deps.rng, clock });
          return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: null, c: null, authored: false, storedAt: now };
        });
        try {
          await settle(await readRows(), { events: { put: puts } });
        } catch (e) {
          if (wiped) return { ok: false, reason: 'not-writer' };
          throw e;
        }
        return { ok: true, stored: puts.length };
      });
    },

    async storeRerootLocks({ vaultId, rootFp, exclude }) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return locks.withLock(writeLock, async (): Promise<StoreRerootLocksResult> => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' };
        const snap = current, rec = snap?.records[snap.records.length - 1];
        if (!snap || !rec) return { ok: false, reason: 'no-family' };
        const entry = rec.vaults.find((v) => v.vaultId === vaultId);
        if (!entry || !holdsRootOf(rec, entry, deps.person) || !liveBinding(snap, deviceKey.pubkey, deps.person)) return { ok: false, reason: 'not-a-root-holder' };
        if (typeof rootFp !== 'string' || !HEX64.test(rootFp) || !Array.isArray(exclude)) return { ok: false, reason: 'no-root' };
        // Once per vault and root: the marker is committed with the rows, so a crash leaves both or neither. Its name is a hash, so the database names no root.
        const marker = rerootLocksMarkerName(vaultId, rootFp);
        if ((await store.meta(marker)) !== null) return { ok: true, stored: 0 };
        const bytes = await keyStore.get(rootKeyName(vaultId, rootFp));
        const scope = new OpeningScope();
        try {
          if (!bytes || bytes.length !== 32 || toHex(sha256(bytes)) !== rootFp) return { ok: false, reason: 'no-root' };
          const now = clock.nowSeconds();
          const row = (ev: VerifiedEvent, wire: string): EventRow => ({ id: ev.id, wire, kind: ev.kind, author: ev.pubkey, v: null, c: null, authored: false, storedAt: now });
          const root = toHex(bytes);
          const publish = rerootPublication(rec.familyId, vaultId, rootFp, liveBinding(snap, deviceKey.pubkey, deps.person)!.binding, now);
          // spec 04 §3: an adult's vault is locked to its owner; a child's to every guardian and to the child. A guardian still joining (listed, no vault yet,
          // 01 §6) is left out: the lane would hold their lock until their vault is listed (`recipientCurrent`), and with it every fact naming this root. The
          // managing guardian's child root lock sweep (`ensureGuardianRootLocks`) locks the then-current root to them instead.
          const joined = (g: string): boolean => rec.vaults.some((v) => v.pubkey === g);
          const identities = entry.pubkey === deps.person ? [deps.person] : [...new Set([...rec.guardians.map((g) => g.pubkey).filter(joined), entry.pubkey])];
          const guardianMarkers: Record<string, string> = {};
          const puts: EventRow[] = identities.map((recipient) => {
            const ev = buildRootLock({ device: deviceKey, recipient, vaultId, root, rng: deps.rng, clock });
            const wire = wireJson(ev);
            // spec 05 §5: the lock to a child's own identity is kept locally (and in the export) and never published.
            if (!rec.children.some((c) => c.pubkey === recipient)) publish.add(ev.id, wire, entry.pubkey === deps.person ? 'owner-identity' : 'guardian-identity', recipient, null);
            // The sweep's marker (per guardian, vault and root) names this lock, so the sweep makes no second one.
            if (entry.pubkey !== deps.person && recipient !== deps.person && !rec.children.some((c) => c.pubkey === recipient)) guardianMarkers[guardianLocksMarkerName(recipient, vaultId, rootFp)] = ev.id;
            return row(ev, wire);
          });
          // spec 04 §4, §6: and a confirmed device root lock to each of this person's other bound, live devices, so they need no signer to follow the re-root.
          const check = (): void => { if (closed || wiped) throw new Error('the session is closed'); };
          for (const r of deviceRootRecipients(snap, deps.person, deviceKey.pubkey, exclude)) {
            const built = buildDeviceSetupRoot({ device: deviceKey, recipient: r.device, rng: deps.rng, clock, scope, check, vault: vaultId, root: bytes, recipientBinding: r.binding });
            publish.add(built.event.id, built.wire, 'device', r.device, r.binding);
            puts.push(row(built.event, built.wire));
          }
          try {
            // The marker lists the queued wraps: a fact naming this root is not published before they reach quorum (spec 05 §5 "Gift-wrap publication").
            // Devices not listed yet, or named by a removal, are left out of the deliveries and recorded, so they are restaged once listed, or if the removal turns void (`restageWithheldRerootLocks`).
            const withheld = withheldRootDevices(snap, deps.person, deviceKey.pubkey, exclude);
            const withheldMeta = withheld.length > 0 ? { [rerootWithheldMarkerName(vaultId, rootFp)]: encodeRerootWithheld(withheld) } : {};
            await settle(await readRows(), { events: { put: puts }, outbox: { put: publish.queue }, meta: { [marker]: encodeRerootLocksMarker(publish.queue.map((q) => q.ref)), ...withheldMeta, ...guardianMarkers, ...publish.meta } });
            outbox?.rerootMarkerWritten();
          } catch (e) {
            if (wiped) return { ok: false, reason: 'not-writer' };
            throw e;
          }
          return { ok: true, stored: puts.length };
        } finally {
          bytes?.fill(0);
          scope.cancel();
        }
      });
    },

    async rerootLocksSent(roots) {
      const rec = current?.records.at(-1);
      if (closed || !rec || rec.storage.mode !== 2) return !closed;
      const { outboxQuorum } = await import('./sync/outbox'), relays = [...rec.storage.relays];
      const relayIds = deps.outboxEndpoints ? deps.outboxEndpoints.normalize({ mode: 2, relays, media: [] }).relays.map((target) => target.id) : relays;
      const queued = new Map((await readRows()).outbox.map((row) => [row.id, row]));
      for (const { vaultId, rootFp } of roots) {
        const marker = await store.meta(rerootLocksMarkerName(vaultId, rootFp));
        if (marker === null || !decodeRerootLocksMarker(marker).every((ref) => { const row = queued.get(outboxKeyOf({ type: 'event', ref })); return row === undefined || outboxQuorum(row.relays ?? {}, relayIds).sent; })) return false;
      }
      return true;
    },

    async restageWithheldRerootLocks() {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      // Most sessions never left a device out, and then no lock is needed.
      if (!(await store.metaNames(REROOT_WITHHELD_META_PREFIX, 1)).names.length) return { ok: true, stored: 0 };
      return locks.withLock(writeLock, async (): Promise<StoreRerootLocksResult> => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' };
        const snap = current, rec = snap?.records[snap.records.length - 1];
        if (!snap || !rec) return { ok: false, reason: 'no-family' };
        const me = liveBinding(snap, deviceKey.pubkey, deps.person);
        if (!me) return { ok: true, stored: 0 };
        const recipients = deviceRootRecipients(snap, deps.person, deviceKey.pubkey, []), named = withheldRootDevices(snap, deps.person, deviceKey.pubkey, []);
        let stored = 0;
        for (const entry of rec.vaults) {
          if (!holdsRootOf(rec, entry, deps.person)) continue;
          for (const rootFp of new Set([entry.rootFp, successorOf(entry.vaultId)])) {
            if (rootFp === null) continue;
            const name = rerootWithheldMarkerName(entry.vaultId, rootFp), value = await store.meta(name);
            if (value === null) continue;
            const withheld = decodeRerootWithheld(value);
            // Out of the record once restaged, or once the device is removed, contested or signer-only for good; kept while it isn't listed or a removal still names it.
            const ready = recipients.filter((r) => withheld.includes(r.device)), left = withheld.filter((d) => named.includes(d));
            if (ready.length === 0 && left.length === withheld.length) continue;
            const bytes = await keyStore.get(rootKeyName(entry.vaultId, rootFp));
            const scope = new OpeningScope();
            try {
              if (!bytes || bytes.length !== 32 || toHex(sha256(bytes)) !== rootFp) continue;
              const now = clock.nowSeconds();
              const publish = rerootPublication(rec.familyId, entry.vaultId, rootFp, me.binding, now);
              const check = (): void => { if (closed || wiped) throw new Error('the session is closed'); };
              const puts: EventRow[] = [];
              for (const r of ready) {
                const built = buildDeviceSetupRoot({ device: deviceKey, recipient: r.device, rng: deps.rng, clock, scope, check, vault: entry.vaultId, root: bytes, recipientBinding: r.binding });
                publish.add(built.event.id, built.wire, 'device', r.device, r.binding);
                puts.push({ id: built.event.id, wire: built.wire, kind: built.event.kind, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: now });
              }
              try {
                await settle(await readRows(), { events: { put: puts }, outbox: { put: publish.queue }, meta: { [name]: left.length > 0 ? encodeRerootWithheld(left) : null, ...publish.meta } });
              } catch (e) {
                if (wiped) return { ok: false, reason: 'not-writer' };
                throw e;
              }
              stored += puts.length;
            } finally {
              bytes?.fill(0);
              scope.cancel();
            }
          }
        }
        return { ok: true, stored };
      });
    },

    async acceptDeviceRootEnvelope(wire) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      if (typeof wire !== 'string' || wire.length > DEVICE_SETUP_ENVELOPE_MAX_BYTES) return { ok: false, reason: 'invalid-envelope' };
      return locks.withLock(writeLock, async (): Promise<AcceptDeviceRootResult> => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' };
        const snap = current;
        if (!snap || snap.records.length === 0) return { ok: false, reason: 'no-family' };
        const scope = new OpeningScope();
        let opened: { vault: string; root: string; sender: string; binding: string };
        try {
          const o = openDeviceSetupMessage(wire, deviceKey, scope, () => { if (closed || wiped) throw new Error('the session is closed'); });
          if (o.kind !== 'root') return { ok: false, reason: 'invalid-envelope' };
          opened = { vault: o.vault, root: toHex(o.root), sender: o.sender, binding: o.recipientBinding };
        } catch {
          return { ok: false, reason: closed || wiped ? 'not-writer' : 'invalid-envelope' };
        } finally {
          scope.cancel(); // zeroes the opened root bytes
        }
        const rootFp = rootFingerprint(opened.root);
        const verdict = await judgeRoot({ snapshot: snap, device: deviceKey.pubkey, person: deps.person, sender: opened.sender, recipientBinding: opened.binding, vaultId: opened.vault, rootFp });
        const wrapId = (parseWire(wire) as { id?: unknown } | null)?.id;
        if (typeof wrapId === 'string') {
          const { nameRoot, rootMayCount } = await import('./sync/roots-held');
          await nameRoot(deps.keyStore, snap.ledger, opened.vault, { id: wrapId, device: opened.sender }, !verdict.ok && verdict.reason === 'sender-not-a-root-holder' && rootMayCount(snap.ledger, opened.vault, opened.sender)).catch(() => {});
        }
        if (!verdict.ok) return verdict;
        const freed = await markRootRead(keyStore, opened.vault, rootFp, false); // its sender counts
        // Already held (the same delivery offered again, or an identity root lock came first): nothing to change, and no key-access change for the live lane to restart on and be offered it again.
        // Held means the keys in memory have it too: a root stored by an earlier call whose reload then failed is still to be taken up.
        if (!freed && await heldRoot(opened.vault, rootFp) && ring?.hasCurrentRoot(opened.vault)) return { ok: true, vaultId: opened.vault, rootFp };
        await storeRoot(keyStore, opened.vault, opened.root);
        if (closed || wiped) return { ok: false, reason: 'not-writer' };
        // The keys reload with the new root as the vault's current one (its fingerprint is the record's or the config's), as `refreshKeys` does.
        await settle(await readRows(), null);
        if (!closed && !wiped) accessGeneration++;
        return { ok: true, vaultId: opened.vault, rootFp };
      });
    },

    async prepareJournalConcern(value, feature) {
      const { prepareConcern } = await import('./sync/concern-send');
      const profiles = current?.ledger.record.storage.mode === 1 ? await deps.localProfiles?.() : [];
      return current && writable && !closed && !wiped
        ? prepareConcern(current, deps.person, deviceKey, value, deps.rng, clock, metaVault, profiles, feature)
        : null;
    },
    async privateCalendarKeys(followId) {
      const name = PCAL_FOLLOW_META_PREFIX + followId;
      isSealedMetaName(name);
      if (closed || wiped) return null;
      return store.meta(name);
    },
    async privateCalendarRecord(shareItem) {
      const name = PCAL_PUB_META_PREFIX + shareItem;
      isSealedMetaName(name);
      if (closed || wiped) return null;
      return store.meta(name);
    },
    async setPrivateCalendarRecord(shareItem, value) {
      const name = PCAL_PUB_META_PREFIX + shareItem;
      isSealedMetaName(name);
      if (value !== null && typeof value !== 'string') throw new TypeError('private calendar record: expected text');
      if (!writable || closed || wiped) return false;
      return locks.withLock(writeLock, async () => {
        if (!writable || closed || wiped) return false;
        await store.commit({ meta: { [name]: value } });
        return true;
      });
    },
    async setPrivateCalendarKeys(followId, value) {
      const name = PCAL_FOLLOW_META_PREFIX + followId;
      isSealedMetaName(name);
      if (value !== null && typeof value !== 'string') throw new TypeError('private calendar keys: expected text');
      if (!writable || closed || wiped) return false;
      return locks.withLock(writeLock, async () => {
        if (!writable || closed || wiped) return false;
        await store.commit({ meta: { [name]: value } });
        return true;
      });
    },
    async localConcernCopies(factId) {
      const { localEntry, localConcernName } = await import('./sync/local-concern');
      const { liveBinding } = await import('./keys/device-root');
      const snap = current;
      if (!writable || closed || wiped || !snap) return null;
      const entry = localEntry(snap, deviceKey, deps.person, factId);
      if (!entry) return null;
      const name = localConcernName(deviceKey, entry);
      const stored = await store.meta(name);
      if (!stored || current !== snap || closed || wiped || !writable) return null;
      const copies: import('./sync/local-concern').LocalCopy[] = JSON.parse(stored);
      return {
        copies: copies.filter(copy => snap.ledger.record.guardians.some(g => g.pubkey === copy.person) &&
          liveBinding(snap, copy.device, copy.person)?.binding === copy.binding),
        async published() {
          await locks.withLock(writeLock, async () => {
            if (closed || wiped || !writable || await store.meta(name) !== stored || closed || wiped) return;
            await store.commit({ meta: { [name]: null } });
          });
        },
      };
    },
    async acceptLocalConcern(id, wire, signal) {
      const { judgeLocalConcern } = await import('./sync/local-concern');
      return locks.withLock(writeLock, async () => {
        if (!writable || closed || wiped || !current || signal?.aborted) return 'busy' as const;
        const decision = judgeLocalConcern(current, deps.person, deviceKey, id, wire);
        if (decision.kind === 'await-binding' || decision.kind === 'await-entry') return 'pending' as const;
        if (decision.kind === 'discard') return 'discard' as const;
        if (decision.kind === 'file' && !(await saveManyHeld([decision.request])).ok) return 'busy' as const;
        return 'settled' as const;
      });
    },
    async openIdentityWrap(wire) {
      const signer = deps.signer;
      if (!writable || closed || !signer) return { kind: 'busy' };
      if (typeof wire !== 'string' || wire.length > EVENT_PUBLISH_MAX_BYTES) return { kind: 'invalid' };
      const wrap = verifySignedEvent(parseWire(wire));
      if (!wrap) return { kind: 'invalid' };
      const { openIdentityWrap: open } = await import('./sync/identity-wrap');
      const opened = await open({ wrap, signer });
      if (closed || wiped) return { kind: 'busy' };
      if (!opened.ok) return 'signerError' in opened ? { kind: 'signer-unavailable' } : { kind: 'invalid' };
      const token = Object.freeze({}) as IdentityWrapToken;
      identityWraps.set(token, opened);
      return { kind: 'opened', token, what: opened.kind };
    },

    async issueChildDeviceSetup({ child }) {
      return (await childSetup()).issueChildDeviceSetup(childSetupDeps(), child);
    },
    async acceptChildDeviceSetupHello(ceremony, wire) {
      return (await childSetup()).acceptChildDeviceSetupHello(childSetupDeps(), ceremony, wire);
    },
    async confirmChildDeviceSetup(ceremony) {
      return (await childSetup()).confirmChildDeviceSetup(childSetupDeps(), ceremony);
    },
    async childDeviceSetupPacket(ceremony) {
      return (await childSetup()).childDeviceSetupPacket(childSetupDeps(), ceremony);
    },
    closeChildDeviceSetup(ceremony) {
      childSetups.delete(ceremony);
    },

    async holdsRoot(vaultId, rootFp, toWrite) {
      if (closed || wiped || typeof vaultId !== 'string' || typeof rootFp !== 'string') return false;
      return toWrite ? rootToWrite(vaultId, rootFp) : heldRoot(vaultId, rootFp);
    },
    writesUnderRoot(vaultId) {
      const entry = current?.records.at(-1)?.vaults.find((v) => v.vaultId === vaultId);
      return !closed && !wiped && current !== null && entry !== undefined && ring?.hasCurrentRoot(vaultId) === true && !rootUndecided(current, entry);
    },

    async acceptIdentityWrap(token, input) {
      const opened = identityWraps.get(token);
      if (!opened?.ok) return { kind: 'none' };
      if (!writable || closed) return { kind: 'busy' };
      switch (opened.kind) {
        case 'record': {
          const { openedRecordEnvelope } = await import('./sync/device-record-envelope');
          let envelope: ReturnType<typeof openedRecordEnvelope>;
          try { envelope = openedRecordEnvelope(opened.outer, opened.record); } catch { return { kind: 'none' }; }
          return { kind: 'record', result: await deviceEnvelopeEntry(envelope.wire, input, 2097152, deviceRecordSlot, async (options, scope) => {
            const { receiveDeviceRecord } = await import('./sync/device-record-receive');
            return receiveDeviceRecord(envelope, options, {
              ...deviceEnvelopeDeps(scope),
              apply: (rows, outer, guard) => settle(rows, { ...(rows.events.some(row => row.id === outer.id) ? {} : { events: { put: [outer] } }),
                ...(rows.parked.some(row => row.id === outer.id) ? { parked: { del: [outer.id] } } : {}) }, guard),
            });
          }) };
        }
        case 'root-lock': {
          const lockFp = rootFingerprint(opened.root);
          return { kind: 'root', lock: { vaultId: opened.vaultId, rootFp: lockFp, from: opened.from }, result: await locks.withLock(writeLock, async (): Promise<AcceptDeviceRootResult> => {
            if (!writable || closed) return { ok: false, reason: 'not-writer' };
            const snap = current;
            if (!snap || snap.records.length === 0) return { ok: false, reason: 'no-family' };
            const rootFp = lockFp;
            // 04 §3: an identity root lock cites no binding; the sender and the root are judged as for a device delivery.
            const args = { snapshot: snap, device: deviceKey.pubkey, person: deps.person, sender: opened.from, recipientBinding: null, vaultId: opened.vaultId, rootFp, restoring: deps.restoring?.() === true };
            let verdict = await judgeRoot(args);
            // spec 04 §6: its maker is removed since. Then it can still be read with.
            const own = !verdict.ok && verdict.reason === 'sender-not-a-root-holder';
            if (own) verdict = (await import('./keys/lost-root')).judgeRemovedRoot(args);
            if (!verdict.ok) return verdict;
            const by = snap.ledger.devices.get(opened.from), held = await heldRoot(opened.vaultId, rootFp);
            // One that was here before stays as it was; a device in use that sends it takes the mark away.
            const changed = own ? !held && await markRootRead(keyStore, opened.vaultId, rootFp, true) : by !== undefined && liveBinding(snap, opened.from, by.person) !== null && await markRootRead(keyStore, opened.vaultId, rootFp, false);
            // Already held (a device delivery came first): nothing to change, and the keys need no reload.
            if (held && !changed) return { ok: true, vaultId: opened.vaultId, rootFp };
            await storeRoot(keyStore, opened.vaultId, opened.root);
            if (closed || wiped) return { ok: false, reason: 'not-writer' };
            await settle(await readRows(), null);
            if (!closed && !wiped) accessGeneration++;
            return { ok: true, vaultId: opened.vaultId, rootFp };
          }) };
        }
        case 'root-hello': {
          const snap = current;
          if (!snap || snap.records.length === 0) return { kind: 'busy' };
          // 06 §5 (c): for a vault this person holds roots of, the hello must name the config's successor root, and this device must hold that root.
          const successorFp = successorOf(opened.vaultId), successorN = successorFp === null ? null : successorCount(opened.vaultId, successorFp);
          const holdsRoot = successorFp === opened.rootFp && await heldRoot(opened.vaultId, opened.rootFp);
          if (closed || current !== snap) return { kind: 'busy' };
          return { kind: 'root-hello', verdict: judgeRootHello(snap, deps.person, opened, { successorFp, successorN, holdsRoot }),
            hello: { vaultId: opened.vaultId, rootFp: opened.rootFp, n: opened.n, from: opened.from } };
        }
        case 'concern': {
          const { judgeConcern } = await import('./sync/concern');
          return locks.withLock(writeLock, async (): Promise<AcceptIdentityWrapResult> => {
            if (!writable || closed || wiped || input.signal?.aborted || !current || current.ledger.record.eventId !== input.expectedRecord)
              return { kind: 'busy' };
            const decision = judgeConcern(current, deps.person, deviceKey.pubkey, opened.from, opened.value);
            if (decision.kind === 'await-binding') return { kind: 'concern', decision: 'await-binding', device: decision.device };
            if (decision.kind === 'await-entry') return { kind: 'concern', decision: 'await-entry', child: decision.child, entry: decision.entry };
            if (decision.kind === 'file') {
              const saved = await saveManyHeld([decision.request]);
              if (!saved.ok) return { kind: 'busy' };
            }
            return { kind: 'concern', decision: 'settled' };
          });
        }
        case 'hello': return { kind: 'setup', inner: wireJson(opened.inner), from: opened.from };
        case 'other': return { kind: 'none' };
      }
    },

    async storeRootHello({ vaultId }) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return locks.withLock(writeLock, async (): Promise<StoreRootHelloResult> => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' };
        const rec = current?.records[current.records.length - 1];
        if (!rec) return { ok: false, reason: 'no-family' };
        const entry = rec.vaults.find((v) => v.vaultId === vaultId);
        // spec 06 §5 (c): from a root holder of the vault: its adult owner, or a guardian for a child's vault (04 §4).
        const holder = entry !== undefined && (entry.pubkey === deps.person || (rec.children.some((c) => c.pubkey === entry.pubkey) && rec.guardians.some((g) => g.pubkey === deps.person)));
        if (!entry || !holder || ring?.hasCurrentRoot(vaultId) !== true) return { ok: false, reason: 'not-a-root-holder' };
        const fp = successorOf(vaultId), n = fp === null ? null : successorCount(vaultId, fp);
        if (fp === null || n === null || n <= entry.rootN) return { ok: false, reason: 'no-successor' };
        const recipient = rec.handoverTo ?? rec.managing;
        const ev = buildRootHello({ device: deviceKey, recipient, vaultId, rootFp: fp, n, rng: deps.rng, clock });
        const put: EventRow = { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: null, c: null, authored: false, storedAt: clock.nowSeconds() };
        // Always queued for the publish lane (to the managing guardian's identity, on an unauthenticated connection; sent only in mode 2). The origin names this
        // device's binding when it has one; a hello stored before this device is bound live is proved against its current binding when it is sent.
        const sender = current ? liveBinding(current, deviceKey.pubkey, deps.person) : null;
        const publish = rerootPublication(rec.familyId, vaultId, fp, sender?.binding ?? null, put.storedAt);
        publish.add(ev.id, put.wire, 'root-hello', recipient, null);
        try {
          await settle(await readRows(), { events: { put: [put] }, outbox: { put: publish.queue }, meta: publish.meta });
        } catch (e) {
          if (wiped) return { ok: false, reason: 'not-writer' };
          throw e;
        }
        return { ok: true, recipient, rootFp: fp, n };
      });
    },

    async attestGuardianDevice({ expectedRecord, member, deviceFact, batch }) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      const { ATTESTED_MAX, GUARDIAN_ATTEST_META_NAME, attestedRecipient, judgeAttestation } = await import('./sync/attested-devices');
      const { removalNamedDevices, signerOnlyDevices } = await import('./bindings/signer-only');
      const { liveEpochBinding } = await import('./sync/epoch-trial');
      return locks.withLock(writeLock, async () => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' } as const;
        const snap = current, rec = snap?.records.at(-1);
        if (!snap || !rec) return { ok: false, reason: 'no-family' } as const;
        if (rec.eventId !== expectedRecord) return { ok: false, reason: 'stale-record' } as const;
        const judged = judgeAttestation(snap, deps.person, member, deviceFact, batch);
        if (!judged.ok) return judged;
        const held = await attestedDevices();
        // Kept: entries still standing whose binding has not folded here (then the ordinary fan-out has them); the new one replaces any for the same device.
        const removing = removalNamedDevices(snap.ledger), signerOnly = signerOnlyDevices(snap.ledger);
        const keep = held.filter(value => value.device !== judged.value.device && attestedRecipient(snap.ledger, deps.person, value, removing, signerOnly)
          && liveEpochBinding(snap.ledger, value.device, value.person) === null);
        const same = held.some(value => JSON.stringify(value) === JSON.stringify(judged.value));
        if (same && keep.length === held.length - 1) return { ok: true, changed: false } as const;
        if (keep.length >= ATTESTED_MAX) return { ok: false, reason: 'full' } as const;
        await settle(await readRows(), { meta: { [GUARDIAN_ATTEST_META_NAME]: JSON.stringify([...keep, judged.value]) } });
        // Who gets this device's keys changed: the key access revision moves, so the publish lane stages again and every in-flight proof is redone.
        if (!closed && !wiped) accessGeneration++;
        sessionOutbox().notifyLocalCommit();
        return { ok: true, changed: true } as const;
      });
    },

    async ensureGuardianChains({ expectedRecord }) {
      if (!writable || closed) return { kind: 'refused', reason: 'not-writer' };
      const [{ planGuardianChains, GUARDIAN_CHAIN_PER_CALL }, { planOwedRecordVersions }] = await Promise.all([import('./sync/guardian-chain'), import('./sync/record-versions')]);
      return locks.withLock(writeLock, async () => {
        if (!writable || closed) return { kind: 'refused', reason: 'not-writer' } as const;
        const snap = current, rec = snap?.records.at(-1), chain = snap ? rawChain(snap) : null;
        if (!snap || !rec || !chain) return { kind: 'refused', reason: 'no-family' } as const;
        if (rec.eventId !== expectedRecord) return { kind: 'refused', reason: 'stale-record' } as const;
        const marker = (name: string) => store.meta(name), joining = await planGuardianChains({ snapshot: snap, chain, device: deviceKey, person: deps.person, rng: deps.rng, clock, marker });
        if ('kind' in joining) return joining;
        const owed = await planOwedRecordVersions({ snapshot: snap, chain, device: deviceKey, person: deps.person, rng: deps.rng, clock, marker, max: GUARDIAN_CHAIN_PER_CALL - joining.events.length });
        const planned = { events: [...joining.events, ...owed.events], queue: [...joining.queue, ...owed.queue], meta: { ...joining.meta, ...owed.meta } };
        if (planned.events.length === 0) return { kind: 'stored', count: 0 } as const;
        try {
          await settle(await readRows(), { events: { put: planned.events }, outbox: { put: planned.queue }, meta: planned.meta });
        } catch (e) {
          if (wiped) return { kind: 'refused', reason: 'not-writer' } as const;
          throw e;
        }
        sessionOutbox().notifyLocalCommit();
        return { kind: 'stored', count: planned.events.length } as const;
      });
    },

    async rewrapGuardianChain({ expectedRecord, guardian }) {
      if (!writable || closed) return { kind: 'refused', reason: 'not-writer' };
      const { planGuardianChainRewrap, planGuardianChains } = await import('./sync/guardian-chain');
      return locks.withLock(writeLock, async () => {
        if (!writable || closed) return { kind: 'refused', reason: 'not-writer' } as const;
        const snap = current, rec = snap?.records.at(-1), chain = snap ? rawChain(snap) : null;
        if (!snap || !rec || !chain) return { kind: 'refused', reason: 'no-family' } as const;
        if (rec.eventId !== expectedRecord) return { kind: 'refused', reason: 'stale-record' } as const;
        // A copy is still waiting while its queue row has not reached the publish quorum on the family's relays (a published row stays until it is retired).
        const { outboxQuorum } = await import('./sync/outbox');
        const relays = rec.storage.mode === 2 ? rec.storage.relays : [];
        const relayIds = deps.outboxEndpoints ? deps.outboxEndpoints.normalize({ mode: 2, relays: [...relays], media: [] }).relays.map(target => target.id) : [...relays];
        const rows = await readRows(), queued = new Map(rows.outbox.map(row => [row.id, row]));
        const planned = await planGuardianChainRewrap({ snapshot: snap, chain, device: deviceKey, person: deps.person, guardian, marker: name => store.meta(name),
          queued: wrapId => { const row = queued.get(outboxKeyOf({ type: 'event', ref: wrapId })); return row !== undefined && !outboxQuorum(row.relays ?? {}, relayIds).sent; } });
        if ('kind' in planned) return planned;
        const count = Object.keys(planned.meta).length;
        if (count === 0) return { kind: 'cleared', count: 0 } as const;
        // The fresh copies are stored in the same write (the first batch; `ensureGuardianChains` stores the rest before the next staging rounds).
        const copies = await planGuardianChains({ snapshot: snap, chain, device: deviceKey, person: deps.person, rng: deps.rng, clock,
          marker: name => (Object.hasOwn(planned.meta, name) ? Promise.resolve(null) : store.meta(name)) });
        const write: Write = 'kind' in copies ? { meta: planned.meta } : { events: { put: copies.events }, outbox: { put: copies.queue }, meta: { ...planned.meta, ...copies.meta } };
        try { await settle(rows, write); }
        catch (e) { if (wiped) return { kind: 'refused', reason: 'not-writer' } as const; throw e; }
        sessionOutbox().notifyLocalCommit();
        return { kind: 'cleared', count } as const;
      });
    },

    async storeGuardianRootLocks({ expectedRecord, guardian }) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return locks.withLock(writeLock, async (): Promise<StoreGuardianRootLocksResult> => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' };
        const snap = current, rec = snap?.records[snap.records.length - 1];
        if (!snap || !rec) return { ok: false, reason: 'no-family' };
        if (rec.eventId !== expectedRecord) return { ok: false, reason: 'stale-record' };
        // spec 01 §6 step 3, 04 §3: a child's root goes to the identity of a guardian the accepted record lists, never to a child or anyone else.
        if (typeof guardian !== 'string' || !HEX64.test(guardian) || guardian === deps.person || !rec.guardians.some((g) => g.pubkey === guardian)
          || rec.children.some((c) => c.pubkey === guardian)) return { ok: false, reason: 'not-a-guardian' };
        const me = liveBinding(snap, deviceKey.pubkey, deps.person);
        if (!me || !rec.guardians.some((g) => g.pubkey === deps.person)) return { ok: false, reason: 'not-a-root-holder' };
        if (rec.storage.mode !== 2) return { ok: false, reason: 'not-mode2' };
        const planned = await planGuardianLocks(rec, me.binding, [guardian], Number.MAX_SAFE_INTEGER);
        if (planned.puts.length === 0) return { ok: true, stored: 0, missing: planned.missing };
        try {
          await settle(await readRows(), { events: { put: planned.puts }, outbox: { put: planned.queue }, meta: planned.meta });
        } catch (e) {
          if (wiped) return { ok: false, reason: 'not-writer' };
          throw e;
        }
        sessionOutbox().notifyLocalCommit();
        return { ok: true, stored: planned.puts.length, missing: planned.missing };
      });
    },

    async ensureGuardianRootLocks({ expectedRecord }) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return locks.withLock(writeLock, async (): Promise<EnsureGuardianRootLocksResult> => {
        if (!writable || closed) return { ok: false, reason: 'not-writer' };
        const snap = current, rec = snap?.records[snap.records.length - 1];
        if (!snap || !rec) return { ok: false, reason: 'no-family' };
        if (rec.eventId !== expectedRecord) return { ok: false, reason: 'stale-record' };
        const me = liveBinding(snap, deviceKey.pubkey, deps.person);
        const nothing = { ok: true, stored: 0, remaining: false } as const;
        // A root-holding device of a guardian, bound live, not signer-only (02 §3: it holds no roots), in a family that syncs.
        if (!me || rec.storage.mode !== 2 || !rec.guardians.some((g) => g.pubkey === deps.person) || !rec.children.length) return nothing;
        const { signerOnlyDevices } = await import('./bindings/signer-only');
        if (signerOnlyDevices(snap.ledger).has(deviceKey.pubkey)) return nothing;
        // Not to the managing guardian (or one a hand-over names) from a guardian who does not manage: they hold every child's root already.
        const planned = await planGuardianLocks(rec, me.binding, childRootLockTargets(rec, deps.person), GUARDIAN_LOCKS_PER_PASS);
        if (planned.puts.length === 0) return nothing;
        try {
          await settle(await readRows(), { events: { put: planned.puts }, outbox: { put: planned.queue }, meta: planned.meta });
        } catch (e) {
          if (wiped) return { ok: false, reason: 'not-writer' };
          throw e;
        }
        sessionOutbox().notifyLocalCommit();
        return { ok: true, stored: planned.puts.length, remaining: planned.remaining };
      });
    },

    async ensureDevicesHellos({ expectedRecord }) {
      if (!writable || closed) return { kind: 'refused', reason: 'not-writer' };
      const { planDevicesHellos } = await import('./sync/devices-hello');
      return locks.withLock(writeLock, async () => {
        if (!writable || closed) return { kind: 'refused', reason: 'not-writer' } as const;
        const snap = current, rec = snap?.records.at(-1);
        if (!snap || !rec) return { kind: 'refused', reason: 'no-family' } as const;
        if (rec.eventId !== expectedRecord) return { kind: 'refused', reason: 'stale-record' } as const;
        const planned = await planDevicesHellos({ snapshot: snap, device: deviceKey, person: deps.person, rng: deps.rng, clock,
          marker: name => store.meta(name), wire: async id => (await store.events()).find(row => row.id === id)?.wire ?? null });
        if ('kind' in planned) return planned;
        if (planned.events.length === 0) return { kind: 'stored', count: 0 } as const;
        try {
          await settle(await readRows(), { events: { put: planned.events }, outbox: { put: planned.queue }, meta: planned.meta });
        } catch (e) {
          if (wiped) return { kind: 'refused', reason: 'not-writer' } as const;
          throw e;
        }
        sessionOutbox().notifyLocalCommit();
        return { kind: 'stored', count: planned.events.length } as const;
      });
    },

    [IMPORT_EXPORT_LINES](raws) {
      return receiveHeld(raws, true);
    },

    [SESSION_COMMIT](w) {
      return locks.withLock(writeLock, async () => {
        if (closed || wiped || !writable) throw new Error('the session is closed or read-only');
        retireInventoryFor(w);
        if (closed || wiped || !writable) throw new Error('the session is closed or read-only');
        await store.commit(w);
      });
    },

    async save(req) {
      const r = await saveManyLocked([req]);
      return r.ok ? { ok: true, event: r.events[0]!, snapshot: r.snapshot } : r;
    },

    saveMany: saveManyLocked,
    batchDue: batchDueNow,
    requestBatch,
    writeQueuePassed: () => locks.withLock(writeLock, async () => {}),
    retryBatch,

    async confirmRemovals(wanted, again = true, o = {}) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      const signer = deps.signer ?? o.signer, queue = signQueue ?? (signer ? signQueueOf(signer) : null);
      if (!queue || !signer) return { ok: false, reason: 'not-allowed' };
      const { confirmRemovals } = await import('./pipeline/readable-removal');
      return confirmRemovals({ store, locks, writeLock, queue, signer, open: queueOpen, snapshot: () => current, nowSeconds: () => clock.nowSeconds(), save: (reqs) => saveManyHeld(reqs),
        keep: async (events) => { await takeRemovals(events.map((event) => signedRemoval(event, deviceKey.pubkey, verify)!)); } }, wanted, again, o.together);
    },
    holdBack(devices) {
      heldNamed = [...devices]; markHeld(current);
    },
    holdUnseen(seen) {
      const before = [...heldBack].join(); heldUnseen = seen; markHeld(current);
      if (current !== null && [...heldBack].join() !== before) notify(); // what waited for the person's answer is sent now
    },
    async removalReadable(device, person) {
      const { removalReadable } = await import('./pipeline/readable-removal');
      return current !== null && !closed && removalReadable(current, store, device, person);
    },

    async recover(signer, opts) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      const { runRecovery, createRecoveryPort } = await import('./pipeline/recover');
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return runRecovery(createRecoveryPort(recoveryContext(), signer), signer, opts);
    },

    async closeChildDevice(signer, device, opts) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      const { runCloseChildDevice, createRecoveryPort } = await import('./pipeline/recover');
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return runCloseChildDevice(createRecoveryPort(recoveryContext(), signer), signer, device, opts);
    },

    async forgetClosing(signer, device, what) {
      const { recoveryQueueIds, createRecoveryPort } = await import('./pipeline/recover');
      if (!writable || closed) return;
      const port = createRecoveryPort(recoveryContext(), signer), ids = [recoveryQueueIds.remove(device)];
      await port.locked(async () => {
        if (what === 'all') for (let k = 0; (await port.queue.get(recoveryQueueIds.close(device, k))) !== null; k++) ids.push(recoveryQueueIds.close(device, k));
        await port.forget(ids);
      });
    },

    async retryRefusedSigning(signer, finishing) {
      const s = signer ?? deps.signer;
      if (!writable || closed || !s) return;
      const { retryRefusedRecovery, createRecoveryPort } = await import('./pipeline/recover');
      if (!writable || closed) return;
      await retryRefusedRecovery(createRecoveryPort(recoveryContext(), s), finishing);
    },

    async selfBind(args) {
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      const signer = deps.signer;
      if (!signer) return { ok: false, reason: 'no-signer' };
      const { runSelfBind, createRecoveryPort } = await import('./pipeline/recover');
      if (!writable || closed) return { ok: false, reason: 'not-writer' };
      return runSelfBind(createRecoveryPort(recoveryContext(), signer), signer, args);
    },

    async proofBundle(selection) {
      const snap = current;
      const held = ring;
      if (closed || !snap || !held) return { ok: false, reason: 'closed' };
      const { collectProof } = await import('./proof/collect');
      const { events } = await store.readAll();
      if (closed || ring !== held) return { ok: false, reason: 'closed' };
      const head = snap.records.at(-1);
      return collectProof({
        snapshot: snap, rows: events, keyFor: held.keyFor, recordRaw: head ? (recordRaw.get(head.eventId) ?? null) : null, nowSec: clock.nowSeconds(),
        blob: async (sha) => (closed ? null : ((await store.blob(sha))?.bytes ?? null)),
      }, selection);
    },

    async blob(sha) {
      if (!HEX64.test(sha) || closed) return null;
      const row = await store.blob(sha);
      return row ? row.bytes : null;
    },

    async receiveBlobs(blobs) {
      const notWriterAll = (): ReceiveBlobsResult => ({ stored: [], dropped: blobs.map((b) => ({ sha256: b.sha256, reason: 'not-writer' as const })) });
      if (!writable || closed) return notWriterAll();
      return locks.withLock(writeLock, async () => {
        if (!writable) return notWriterAll();
        const result: ReceiveBlobsResult = { stored: [], dropped: [] };
        // Inside the lock, so a settle that erases and bars a hash can't slip in between this check and the commit.
        const claimed = blobs.map((b) => b.sha256).filter((h) => HEX64.test(h));
        // spec 05 §7: a blob is checked only against blob rows, never against an event id of the same value.
        const barred = await store.deletedBlobHashes(claimed);
        // Key-only check (no bytes read) of which are held already.
        const heldAlready = await store.blobsHeld(claimed);
        const seen = new Set<string>();
        const put: BlobRow[] = [];
        for (const b of blobs) {
          // spec 05 §6 step 1 / §7: the barrier comes first; then the hash is checked, never trusted from the caller.
          if (barred.has(b.sha256)) {
            result.dropped.push({ sha256: b.sha256, reason: 'deleted' });
            continue;
          }
          if (!HEX64.test(b.sha256) || toHex(sha256(b.bytes)) !== b.sha256) {
            result.dropped.push({ sha256: b.sha256, reason: 'hash' });
            continue;
          }
          if (seen.has(b.sha256)) continue;
          seen.add(b.sha256);
          result.stored.push(b.sha256);
          if (!heldAlready.has(b.sha256)) put.push({ sha256: b.sha256, bytes: b.bytes.slice(), servers: b.server === undefined ? {} : { [b.server]: 'ok' } });
        }
        if (put.length > 0) {
          try {
            // spec 05 §5: a photo fetched from one server still has to reach the family's others, so its queue row comes with it, that server's part done.
            const queued = (current?.ledger.record.storage.mode ?? 1) >= 2 && put.some((row) => Object.keys(row.servers).length > 0) ? new Set((await store.outbox()).map((row) => row.id)) : null;
            const rows = queued === null ? [] : put.flatMap((row): OutboxRow[] => { const id = outboxKeyOf({ type: 'blob', ref: row.sha256 });
              return Object.keys(row.servers).length === 0 || queued.has(id) ? [] : [{ id, type: 'blob', ref: row.sha256, relays: blobMetadataReceipts([{ sha256: row.sha256, size: row.bytes.length, servers: row.servers }], [row.sha256]).get(row.sha256) ?? {}, createdAt: clock.nowSeconds() }]; });
            await store.commit({ blobs: { put }, ...(rows.length > 0 ? { outbox: { put: rows } } : {}) });
            // An entry may have waited for a server to have one of these.
            if (put.some((row) => Object.keys(row.servers).length > 0)) outbox?.notifyLocalCommit();
          } catch (e) {
            if (wiped) return notWriterAll(); // a bounded `close` zeroed the session while this was stuck: nothing was stored
            throw e;
          }
        }
        return result;
      });
    },

    onErased(fn) {
      if (closed) return () => {};
      erasedListeners.add(fn);
      return () => {
        erasedListeners.delete(fn);
      };
    },

    /**
     * spec 15 §3 (switching clears memory) and §4 (locking drops keys from memory): lets every write in flight finish, then,
     * under the write lock so nothing is mid-use, zeroes the key material the session holds (the key ring's roots, delivered
     * and derived epoch keys, the session's copy of the device secret), drops the snapshot and every cache of opened content,
     * and releases the hold. A save, receive or other write that arrives after `close` is called is refused. Idempotent: a
     * second call returns the same completion.
     */
    close() {
      if (closing) return closing;
      // Publish the one completion before idle abort listeners can synchronously reenter.
      let resolveClose!: () => void, rejectClose!: (error: unknown) => void;
      closing = new Promise<void>((resolve, reject) => { resolveClose = resolve; rejectClose = reject; });
      void (async () => {
        closed = true;
        childSetups.clear();
        deviceSetupSourceOwner?.revoke();
        for (const scope of deviceSetupSourceScopes) scope.cancel();
        deviceSetupSourceScopes.clear();
        finiteReceiver?.close();
        for (const candidate of committingReceiveRings) candidate.close();
        for (const scope of recordFanoutScopes) scope.cancel();
        recordFanoutScopes.clear();
        for (const scope of deviceEnvelopeScopes) scope.cancel();
        deviceEnvelopeScopes.clear();
        outbox?.invalidate();
        // spec 15 §3-§4: zeroes what the session holds. Idempotent, so the bounded path and the lock path may both run it.
        const wipe = (): void => {
          writable = false;
          deviceSetupSourceOwner?.revoke();
          ring?.close();
          ring = null;
          current = null;
          vaultConfigs = new Map();
          family = null;
          storedRecords = null;
          recordRaw.clear();
          openCache.clear();
          unreadable?.clear();
          verify.clear();
          deviceKey.secretKey.fill(0);
          metaVault.wipe();
          wiped = true;
        };
        // Under the write lock nothing is mid-use. A write that never lets go is waited for only `closeWaitMs` (core has no
        // timer; `pause` is the app's), then the keys are zeroed regardless and that write fails with `no-key` if it resumes.
        // A write lock that rejects still zeroes and lets go of the hold (spec 15 §3 "zeroing everything anyway"); the close reports the rejection.
        try {
          const locked = locks.withLock(writeLock, async () => wipe());
          if (deps.pause) {
            const timedOut = await Promise.race([locked.then(() => false), deps.pause(deps.closeWaitMs ?? CLOSE_WAIT_MS).then(() => true)]);
            if (timedOut) {
              locked.catch(() => {}); // the queued wipe may still run later, or fail; nothing waits on it
              wipe();
            }
          } else {
            await locked;
          }
        } finally {
          // A wipe that throws still lets go of the hold; the close reports the throw.
          try {
            if (!wiped) wipe();
          } finally {
            held?.release();
            subscribers.clear();
            erasedListeners.clear();
          }
        }
      })().then(resolveClose, rejectClose);
      return closing;
    },
  };
  opening.finish();
  opened = true;
  return session;
  } catch (error) {
    opening.cancel();
    throw error;
  }
}
