export type { PrepareMediaRepairOptions, PrepareMediaRepairResult, MediaRepairRefusal } from './sync/media-repair-types';
export type { AcceptDeviceEpochEnvelopeOptions, AcceptDeviceEpochEnvelopeResult, DeviceEpochEnvelopeRefusal } from './sync/device-epoch-envelope-types';
export type { PrepareFactRepairOptions, PrepareFactRepairResult, FactRepairRefusal } from './sync/fact-repair-types';
export type { DeviceSetupSourcePacket, ReadDeviceSetupSourcePacketResult, DeviceSetupSourcePreparation, InspectDeviceSetupSourcePreparationsResult, AcceptDeviceSetupSourceHelloOptions, AcceptDeviceSetupSourceHelloResult, CancelDeviceSetupSourceOptions, CancelDeviceSetupSourceResult, ConfirmDeviceSetupSourceOptions, ConfirmDeviceSetupSourceResult, KnownDeviceSetupSourceBound, DeviceSetupSourceCandidateView, DeviceSetupCeremonyHandle, DeviceSetupCandidateHandle, IssueDeviceSetupSourceOptions, IssuedDeviceSetupSource, IssueDeviceSetupSourceResult, DeviceSetupSourceRefusal, StageDeviceSetupSourceOptions, StageDeviceSetupSourceResult, KnownDeviceSetupSourceStaged } from './sync/device-setup-source-types';
export type { AcceptDeviceRecordEnvelopeOptions, AcceptDeviceRecordEnvelopeResult, DeviceRecordEnvelopeRefusal } from './sync/device-record-envelope-types';
export type { FactCandidateSelectionResult, FactCandidateSelectionOperation, FactReconciliationOptions, FactReconciliationResult, FactReconciliationOperation, FactReconciliationStep, FactReconciliationRefusal, FactInventoryOptions, FactInventoryPoint, FactInventoryResult, FactInventorySnapshot, FiniteFactScope, OpenFiniteFactReceiveOptions, OpenFiniteFactReceiveResult, FiniteFactReceive, FiniteFactQuery, FiniteFactReceiveProgress, FiniteFactIngressResult, FiniteFactReceiveRefusal } from './sync/finite-receive-types';
// The core's public API (M1b final review M4): what the app layer calls to build, seal, store and read facts.
// Left out on purpose: rule-6 internals (trustMeet, TrustView, KeptCut), the resolver and chain machinery only the
// ledger uses, test-only utilities (insecureSeededRng, fixedClock) and module-internal helpers. Tests import those
// from their module paths. Also left out (M1c final review L8): the internals that write without the session's lock or
// candidate check (saveMany, sealMany, admit, reconcile, applyDeletions, SessionInternals); the session is the way in.
export { concat, equalBytes, fromBase64, fromHex, fromUtf8, HEX32, HEX64, toBase64, toHex, utf8 } from './bytes';
export { type SeedOutboxHistoryOptions, type SeedOutboxHistoryResult, type WrapPublicationPort } from './sync/outbox-session';
export type { EnsureRecordFanoutOptions, RecordFanoutResult, RecordFanoutRefusal } from './sync/record-fanout-types';
export type { EnsureFamilyEpochFanoutOptions, FamilyEpochFanoutResult, FamilyEpochFanoutRefusal } from './sync/epoch-fanout-types';
export type { BlobUploadAuthResult, BlobUploadAuthUnavailable, BlobUploadAuthOperation } from './sync/blob-upload-auth-types';
export {
  type Clock,
  cryptoRng,
  type EventTemplate,
  type IdentitySigner,
  type Held,
  inProcessLocks,
  type KeyStore,
  type KV,
  type Locks,
  memoryKeyStore,
  memoryKV,
  type Rng,
  type SignedEvent,
  systemClock,
} from './ports';
export { epochId, newId, newRoot, newRootApart, parseEpochId, rootFingerprint, tierKey } from './keys/vault';
export { createVault, ensureRoot, epochIndexName, epochKeyName, type KeyRing, loadKeyRing, readRootsIndex, RootsIndexMalformed, rootKeyName, rootsIndexName, storeEpochKey, storeRoot } from './keys/keyring';
export { acceptRoot, buildRootHello, buildRootLock, openRootHello, openRootLock, type RootHelloResult } from './keys/root-lock';
export { MetaSealError, metaKeyName, readSealedMeta, SEALED_META } from './keys/meta-seal';
export {
  decryptFactContent,
  decryptWithFactKey,
  deriveFactKey,
  encryptFactContent,
  type FactCipherContext,
  FactDecryptError,
  FactFormatError,
  readFactHeader,
} from './crypto/fact-cipher';
export { decryptMedia, type EncryptedMedia, encryptMedia } from './crypto/media';
export { type VerifiedEvent, type VerifyCache, verifySignedEvent } from './events/event';
export { parseWire, wireJson } from './events/wire';
export { clampCreatedAt, type ClientKey, clientKeyFromSecret, type DeviceKey, KIND_FACT, newClientKey, newDeviceKey, readFactTags, signFactEvent } from './events/fact-event';
export { type KeyLookup, type OpenedFact, type OpenFailure, type OpenResult, openFact, sealFact } from './events/seal';
export { FACT_TYPES, type FactType, isFactType, type Op, opsFor } from './facts/types';
export { type FactContent, L_RE, MAX_CONTENT_CHARS, MAX_SET_DEPTH, parseFactContent, peekFactVersion, serializeFactContent } from './facts/content';
export { compareFacts, isCanonicalL, MAX_JUMP, maxL, nextL, sortFacts } from './facts/order';
export { type Authorise, type Decision, type EffectiveOp, type FoldInput, type FoldResult, type ItemState } from './facts/fold';
export { type AuthorityContext, authorisePurge, authorityFor, type FamilyView, type TierName, tombstoneCreatorFree } from './facts/authority';
export { CUT_RE, cutPosition, deviceItemId, EXACT_SHAPE_TYPES, validateFactFields } from './facts/fields';
export {
  allowedSigners,
  type ChildMember,
  type FamilyMember,
  type FamilyRecord,
  familyViewOf,
  type GuardianLink,
  KIND_FAMILY_RECORD,
  KIND_GUARDIAN_LINK,
  farewellRecord,
  syncAgain,
  syncBefore,
  linkedGuardians,
  PALETTE,
  parseFamilyRecord,
  parseGuardianLink,
  resolveFamilyRecord,
  type Storage,
  type VaultEntry,
} from './family/record';
export { type Batch, buildBatchTemplate, KIND_BATCH, MAX_BATCH_IDS, parseBatch } from './batches/batch';
export { createSignQueue, type QueueItem, type QueueState, type SignQueue } from './batches/sign-queue';
export { type DeviceBinding, KIND_DEVICE_REMOVAL } from './bindings/bindings';
export { buildLedger, type FactStatus, type HeldFact, type Ledger, type LedgerFact, type LedgerInput, type LedgerOptions } from './model/ledger';
export { buildModel, type FamilyModel, itemKey, type ModelItem } from './model/model';
export { type BarrierKey, type BarrierType, type BlobRow, dbName, type DeletedRow, type DraftRow, type EventRow, META, type OutboxRow, type ParkedRow, SCHEMA_VERSION, type Store, type StoreTestHooks, type Write } from './store/store';
export { memoryStore } from './store/memory';
export { rebuild, type RebuildInput, type Snapshot } from './pipeline/rebuild';
export { type ReceiveResult, STORED_KINDS } from './pipeline/receive';
export { save } from './pipeline/save-entry';
export type { SaveFailure, SaveManyResult, SaveRequest, SaveResult, SealedFact } from './pipeline/save';
export { type FactTooLarge, isFactTooLarge } from './pipeline/save-errors';
export { type CloseChildResult, recover, type RecoverOptions, type RecoverResult, type SelfBindResult, type WillCut } from './pipeline/recover';
export { COVERAGE } from './export/coverage';
export { type BlobEntries, blobMatches, bytesSource, EXPORT_FORMAT, contentsFingerprint, contentsFromStore, contentsFromStoreLazily, newerExport, type ExportContents, type ExportedDeleted, type ExportSignerError, type ExportSink, type ExportSource, type ExportWritten, type LazyBlobs, type LocalContents, type Manifest, openExport, openExportSource, type OpenedExport, readExportHeader, readExportHeaderFrom, writeExport, writeExportTo } from './export/export';
export { settleRestoredBlob, restore, restoreIncomplete, type RestoreResult, type RestoreWarning } from './export/restore';
export { mediaRefs, mediaRefSizes } from './facts/media';
export { BATCH_AFTER_FACTS, BATCH_EVERY_SEC, batchCadence, batchDue, batchQueueId, bookkeepingContent, countedContent, heldPastChain, nextBatchTemplate, notWaiting, unconfirmedCount } from './pipeline/batching';
export { type ErasedIds, type Fathom, type FathomDeps, openFathom, type ReceiveBlobsResult, type StoreChildLocksResult, type StoreRerootLocksResult, type StoreGuardianRootLocksResult, type EnsureGuardianRootLocksResult, type AcceptDeviceRootResult, type StoreRootHelloResult,
  type IssueChildDeviceSetupResult, type AcceptChildDeviceSetupHelloResult, type ConfirmChildDeviceSetupResult, type ChildDeviceSetupPacketResult, type BatchAnswer } from './session';

export type { RelayAuthResult } from './sync/device-auth';
