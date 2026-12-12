import { equalBytes, HEX32, HEX64 } from '../core/bytes';
import type { DeviceKey } from '../core/events/fact-event';
import { isPlainObject } from '../core/facts/content';
import { createMetaVault, metaKeyName } from '../core/keys/meta-seal';
import { OpeningScope } from '../core/opening';
import type { IdentitySigner, KeyStore, Locks, Rng } from '../core/ports';
import { dbName, META, outboxKeyOf, type Store } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged } from '../core/sync/device-setup-source-held';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from '../core/sync/device-setup-store';
import { deriveDeviceSetupTargetBasis } from '../core/sync/device-setup-target-basis';
import { captureDeviceSetupTargetBootstrap } from '../core/sync/device-setup-target-bootstrap';
import { captureDeviceSetupTargetInstalling, checkDeviceSetupTargetInstallingIndex } from '../core/sync/device-setup-target-installing';
import { prepareDeviceSetupTargetCompleted } from '../core/sync/device-setup-target-completed';
import { deriveDeviceSetupTargetOrdinaryBasis } from '../core/sync/device-setup-target-ordinary';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import type { DeviceDb } from './device-db';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { readDeviceKey, writerLockName } from './key-names';
import { createDeviceSetupPhaseSigner, withDeviceSetupPhaseSigner, type DeviceSetupPhaseSignerConnection } from './device-setup-phase-signer';

type ReadView = Pick<Store, 'readAll' | 'deletedRows' | 'meta' | 'metaNames'> & { readonly nativeVersion: number };
type KeyScope = (work: (scope: KeyStore) => Promise<void>, check: () => void) => Promise<void>;
type CompletionView = ReadView & { commitSetupCompletion(meta: Readonly<Record<string, string>>, committed: () => void): Promise<void> };
export interface DeviceSetupTargetCompletePorts {
  db: DeviceDb; locks: Locks; signer: IdentitySigner; rng: Rng;
  keyStoreFor(profile: string): { withExistingDeviceSetupReadKey: KeyScope };
  withStore(device: string, work: (view: CompletionView) => Promise<void>, check: () => void): Promise<void>;
}
export class DeviceSetupTargetCompleteHeld extends Error {
  constructor(readonly cause: unknown, readonly knownCompleted: boolean) { super('Target completion is held'); }
}
export type DeviceSetupTargetCompleteConnectedPorts = Omit<DeviceSetupTargetCompletePorts, 'signer'> & { connectSigner: DeviceSetupPhaseSignerConnection };
class InvalidTargetCompletion extends Error { constructor() { super('Invalid target completion state'); } }
function invalid(): never { throw new InvalidTargetCompletion(); }

/** Private installing-to-completed continuation. Full source/rooted proof and an independent
 * ordinary trial precede sealing, then repeat after the actual first read-key port retires.
 * Only the final native transaction writes ordinary floors plus completed proof/journal.
 * This owner leaves the reservation and ordinary-opening journal gates in place. */
export async function completeDeviceSetupTarget(ports: DeviceSetupTargetCompletePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return completeTarget(ports, profile, reservation, control, false);
}
export function completeDeviceSetupTargetWithSigner(ports: DeviceSetupTargetCompleteConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return completeTarget(ports, profile, reservation, control, true);
}
async function completeTarget(ports: DeviceSetupTargetCompletePorts | DeviceSetupTargetCompleteConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, connect: boolean) {
  let knownCompleted = false;
  try {
    const result = await completeOwned(ports, profile, reservation, control, () => { knownCompleted = true; }, connect);
    control.scope.check(); control.check(); control.scope.check(); return result;
  } catch (error) { throw new DeviceSetupTargetCompleteHeld(error, knownCompleted); }
}
async function completeOwned(ports: DeviceSetupTargetCompletePorts | DeviceSetupTargetCompleteConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, committed: () => void, connect = false) {
  const current = (): void => { control.scope.check(); control.check(); control.scope.check(); };
  let hold: Awaited<ReturnType<Locks['tryHold']>> = null;
  const outcome: { result: { frontierDigest: string; ordinary: { configsDigest: string; highWater: string; floorsDigest: string } } | null } = { result: null };
  let failed = false, failure: unknown;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  try {
    current(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) invalid();
    const db = ports.db; current();
    const registry = async () => {
      current(); const read = db.profile; current(); const row = captureEpochConfig(await read.call(db, profile), current); current();
      if (!isPlainObject(row) || row.id !== profile || row.deviceSetup !== reservation || typeof row.person !== 'string' || !HEX64.test(row.person)
        || typeof row.device !== 'string' || !HEX64.test(row.device) || row.device === row.person || row.role !== 'adult' || row.setup !== null
        || row.lock !== 'none' || row.lockRequired !== false || Object.hasOwn(row, 'familyId') || Object.hasOwn(row, 'anchor')) invalid();
      return { person: row.person, device: row.device };
    };
    const initial = await registry(), locks = ports.locks; current();
    const acquire = locks.tryHold; current(); hold = await acquire.call(locks, writerLockName(initial.device)); current(); if (!hold) invalid();
    const locked = locks.withLock; current(); await locked.call(locks, 'fathom-write-' + dbName(initial.device), async () => {
      const ownedSigner = connect ? createDeviceSetupPhaseSigner({ person: initial.person, device: initial.device,
        connect: (ports as DeviceSetupTargetCompleteConnectedPorts).connectSigner, scope: control.scope, check: current }) : null; current();
      return await withDeviceSetupPhaseSigner(ownedSigner, async () => {
      const resources = new OpeningScope(), readers: DeviceSetupProtectedRead[] = [];
      let view: ReadView | null = null;
      const reads = new DeviceSetupReads({ meta(name) { if (!view) invalid(); return view.meta(name); }, metaNames(prefix, limit) { if (!view) invalid(); return view.metaNames(prefix, limit); } }, control.scope, current);
      const own = (bytes: Uint8Array): Uint8Array => { resources.defer(() => { bytes.fill(0); }); return bytes; };
      const reader = (scope: KeyStore, check: () => void) => { const value = new DeviceSetupProtectedRead({ source: scope, reads, scope: resources, check }); readers.push(value); return value; };
      try {
        const registryCurrent = async (): Promise<void> => { const actual = await registry(); if (actual.person !== initial.person || actual.device !== initial.device) invalid(); };
        await registryCurrent(); let signer: IdentitySigner | null = ownedSigner ? null : (ports as DeviceSetupTargetCompletePorts).signer; current();
        const signerCurrent = (): void => { current(); if (!signer) invalid(); const pubkey = signer.pubkey; current(); if (pubkey !== initial.person) invalid(); };
        if (!ownedSigner) signerCurrent(); const keyStoreFor = ports.keyStoreFor; current(); const keys = keyStoreFor.call(ports, profile); current();
        const readKey = keys.withExistingDeviceSetupReadKey; current(); if (typeof readKey !== 'function') invalid();
        const provider = ports.rng; current(); const rng: Rng = { bytes(size) {
          current(); const draw = provider.bytes; current(); const raw = draw.call(provider, size);
          try {
            if (!(raw instanceof Uint8Array) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(raw) !== size) invalid();
            const bytes = own(new Uint8Array(size)); Uint8Array.prototype.set.call(bytes, raw); current(); return bytes;
          } finally { if (raw instanceof Uint8Array) { try { Uint8Array.prototype.fill.call(raw, 0); } catch { /* detached nonce */ } } }
        } };
        const withStore = ports.withStore; current(); await withStore.call(ports, initial.device, async actual => {
          view = actual; current(); if (actual.nativeVersion !== 3) invalid();
          const commit = actual.commitSetupCompletion; current(); if (typeof commit !== 'function') invalid();
          const owned: { device: DeviceKey | null; bootstrap: Uint8Array | null; meta: Uint8Array | null; codec: ReturnType<typeof createDeviceSetupMetadata> | null;
            intent: ReturnType<typeof captureDeviceSetupTargetInstalling> | null; stored: DeviceSetupStoredMetadata | null; proposal: ReturnType<typeof prepareDeviceSetupTargetCompleted> | null;
            rows: ReturnType<typeof captureDeviceSetupSourceHeld> | null; barriers: ReturnType<typeof captureDeviceSetupSourceBarriers> | null } = {
            device: null, bootstrap: null, meta: null, codec: null, intent: null, stored: null, proposal: null, rows: null, barriers: null,
          };
          const load = async (): Promise<DeviceSetupStoredMetadata> => {
            current(); const stored = await loadDeviceSetupMetadata(reads, owned.codec!);
            resources.defer(() => { for (const journal of stored.journals) for (const bytes of journal.proofs.values()) bytes.fill(0); }); current(); return stored;
          };
          const audit = (stored: DeviceSetupStoredMetadata) => {
            current(); if (stored.journals.length !== 1) invalid();
            const intent = captureDeviceSetupTargetInstalling({ stored: stored.journals[0]!, expected: { profile, reservation }, codec: owned.codec!, check: current });
            checkDeviceSetupTargetInstallingIndex(stored.index, intent, owned.codec!, current); return intent;
          };
          const floor = async (): Promise<void> => { for (const name of Object.values(META)) if (name !== META.schema) { current(); const value = await reads.read(() => actual.meta(name)); current(); if (value !== null) invalid(); } };
          const parity = async (): Promise<void> => {
            signerCurrent(); await registryCurrent(); const after = await load(), intent = audit(after);
            if (JSON.stringify(after.index) !== JSON.stringify(owned.stored!.index) || JSON.stringify(intent) !== JSON.stringify(owned.intent)) invalid();
            await floor(); const rows = captureDeviceSetupSourceHeld(await reads.read(() => actual.readAll()), current, reads.charge), barriers = captureDeviceSetupSourceBarriers(await reads.read(() => actual.deletedRows()), current);
            if (!deviceSetupSourceHeldUnchanged(owned.rows!, rows, owned.barriers!, barriers, current)) invalid();
          };
          const context = async (protectedRead: DeviceSetupProtectedRead): Promise<void> => {
            const device = await readDeviceKey(protectedRead); if (device) own(device.secretKey); current();
            if (!device || device.pubkey !== owned.device!.pubkey || !equalBytes(device.secretKey, owned.device!.secretKey)) invalid();
            const bootstrap = await protectedRead.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); current(); if (!bootstrap || !equalBytes(bootstrap, owned.bootstrap!)) invalid();
            const meta = await protectedRead.get(metaKeyName); current(); if (!meta || !equalBytes(meta, owned.meta!)) invalid();
          };
          const prove = async (protectedRead: DeviceSetupProtectedRead): Promise<void> => {
            current(); const intent = owned.intent!, qr = intent.pending.qr, head = intent.chain.events.findIndex(event => event.id === qr.head); if (head < 0) invalid();
            const basis = await deriveDeviceSetupTargetBasis({ qr: intent.pending.state.qr, originalChain: intent.chain.wires.slice(0, head + 1), durableChain: intent.chain.wires,
              device: owned.device!, person: initial.person, rawStore: actual, reads, negativeKeyFor: () => null, protectedReader: protectedRead, scope: control.scope, check: current }); current();
            if (basis.chain.pin.head !== intent.basis.head || basis.chain.pin.chainDigest !== intent.basis.chainDigest || basis.sourceBinding !== intent.basis.sourceBinding
              || basis.recipientBinding !== intent.basis.recipientBinding || basis.digest !== intent.basis.frontierDigest || JSON.stringify(basis.frontier) !== JSON.stringify(intent.frontier)) invalid();
          };
          await readKey.call(keys, async scope => {
            const protectedRead = reader(scope, current), device = await readDeviceKey(protectedRead); if (device) own(device.secretKey); current(); if (!device || device.pubkey !== initial.device) invalid(); owned.device = device;
            const empty = createMetaVault(null, null); resources.defer(() => empty.wipe());
            const bootstrapCodec = createDeviceSetupMetadata({ device, person: initial.person, vault: empty, scope: resources, check: current });
            const bootstrapBytes = await protectedRead.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); current(); if (!bootstrapBytes) invalid(); owned.bootstrap = bootstrapBytes;
            const bootstrap = captureDeviceSetupTargetBootstrap({ raw: bootstrapBytes, expected: { profile, reservation, ...initial }, codec: bootstrapCodec, check: current });
            if (ownedSigner) { signer = await ownedSigner.open(protectedRead, device); signerCurrent(); }
            const meta = await protectedRead.get(metaKeyName); current(); if (!meta) invalid(); owned.meta = meta;
            const vault = createMetaVault(own(new Uint8Array(meta)), rng); resources.defer(() => vault.wipe());
            owned.codec = createDeviceSetupMetadata({ device, person: initial.person, vault, scope: resources, check: current });
            await floor(); owned.stored = await load(); const intent = owned.intent = audit(owned.stored);
            if (JSON.stringify(intent.pending.journal) !== JSON.stringify(bootstrap.journal) || intent.pending.hello.wire !== bootstrap.hello.wire || intent.pending.hello.innerWire !== bootstrap.hello.innerWire) invalid();
            const rows = owned.rows = captureDeviceSetupSourceHeld(await reads.read(() => actual.readAll()), current, reads.charge), barriers = owned.barriers = captureDeviceSetupSourceBarriers(await reads.read(() => actual.deletedRows()), current);
            const outer = bootstrap.hello.outer, row = rows.events.find(row => row.id === outer.id), queue = rows.outbox.find(row => row.id === outboxKeyOf({ type: 'event', ref: outer.id }));
            if (!row || row.wire !== bootstrap.hello.wire || row.kind !== 1059 || row.author !== outer.pubkey || row.authored !== false || row.imported !== undefined && row.imported !== false
              || row.v !== null || row.c !== null || !Number.isSafeInteger(row.storedAt) || row.storedAt < 0 || rows.parked.some(row => row.id === outer.id)
              || barriers.some(row => row.type === 'event' && row.id === outer.id) || rows.outbox.length !== 1 || !queue || queue.type !== 'event' || queue.ref !== outer.id || queue.createdAt !== row.storedAt
              || Object.keys(queue).some(name => !['id', 'type', 'ref', 'relays', 'createdAt'].includes(name)) || Object.keys(queue.relays).length !== 0) invalid();
            await prove(protectedRead);
            const ordinary = await deriveDeviceSetupTargetOrdinaryBasis({ chain: intent.chain, person: initial.person, device: initial.device,
              recipientBinding: intent.basis.recipientBinding, frontier: intent.frontier, rawStore: actual, reader: protectedRead, reads, scope: control.scope, check: current }); current();
            owned.proposal = prepareDeviceSetupTargetCompleted({ loaded: owned.stored, reads, expected: { profile, reservation }, ordinary,
              device, metaKey: meta, rng, codec: owned.codec, check: current }); current();
            await context(protectedRead); signerCurrent();
          }, current); current(); await parity();

          // The entire sealing scope and all actual native/crypto consumers have retired.
          // A new enforced-readonly scope repeats authority without any further sealing.
          await readKey.call(keys, async scope => {
            const protectedRead = reader(scope, current); await context(protectedRead); await prove(protectedRead);
            const intent = owned.intent!, ordinary = await deriveDeviceSetupTargetOrdinaryBasis({ chain: intent.chain, person: initial.person, device: initial.device,
              recipientBinding: intent.basis.recipientBinding, frontier: intent.frontier, rawStore: actual, reader: protectedRead, reads, scope: control.scope, check: current }); current();
            const expected = owned.proposal!.completed.ordinary;
            if (ordinary.configsDigest !== expected.configsDigest || ordinary.highWater !== expected.highWater) invalid();
            await context(protectedRead); signerCurrent();
          }, current); current();
          // No protected callback follows this final whole-Store/profile parity check.
          await parity(); current(); const proposal = owned.proposal!;
          await commit.call(actual, proposal.writeMeta, committed); current();
          outcome.result = { frontierDigest: owned.intent!.basis.frontierDigest, ordinary: proposal.completed.ordinary };
        }, current);
      } finally { view = null; for (const reader of readers) await reader.close(); await reads.drain(); resources.cancel(); }
      current();
      });
    });
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  if (!failed) { try { current(); if (!outcome.result) invalid(); } catch (error) { latch(error); } }
  if (failed) throw failure;
  return Object.freeze({ kind: 'completed' as const, profile, reservation, ...outcome.result! });
}
