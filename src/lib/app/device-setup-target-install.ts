import { equalBytes, HEX32, HEX64, toHex } from '../core/bytes';
import type { DeviceKey } from '../core/events/fact-event';
import { verifySignedEvent } from '../core/events/event';
import { parseWire } from '../core/events/wire';
import { isPlainObject } from '../core/facts/content';
import { createMetaVault, metaKeyName } from '../core/keys/meta-seal';
import { rootFingerprint } from '../core/keys/vault';
import { OpeningScope } from '../core/opening';
import type { IdentitySigner, KeyStore, Locks } from '../core/ports';
import { dbName, META, outboxKeyOf, type Store } from '../core/store/store';
import { DeviceRecordEnvelopeError, openDeviceRecordEnvelope } from '../core/sync/device-record-envelope';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { openDeviceSetupMessage } from '../core/sync/device-setup-message';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged } from '../core/sync/device-setup-source-held';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from '../core/sync/device-setup-store';
import { deriveDeviceSetupTargetBasis } from '../core/sync/device-setup-target-basis';
import { captureDeviceSetupTargetBootstrap } from '../core/sync/device-setup-target-bootstrap';
import { captureDeviceSetupTargetInstalling, checkDeviceSetupTargetInstallingIndex } from '../core/sync/device-setup-target-installing';
import { captureDeviceSetupTargetRoots, inspectDeviceSetupTargetRootOverlap, type DeviceSetupTargetRoot, type DeviceSetupTargetRootPresence } from '../core/sync/device-setup-target-overlap';
import { DeviceSetupTargetRootWriteHeld, type DeviceSetupTargetRootPrefixAdmission } from '../core/sync/device-setup-target-root-write';
import { deriveDeviceSetupTargetOrdinaryBasis } from '../core/sync/device-setup-target-ordinary';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import type { DeviceDb } from './device-db';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { readDeviceKey, writerLockName } from './key-names';
import { createDeviceSetupPhaseSigner, withDeviceSetupPhaseSigner, type DeviceSetupPhaseSignerConnection } from './device-setup-phase-signer';

type ReadView = Pick<Store, 'readAll' | 'deletedRows' | 'meta' | 'metaNames'> & { readonly nativeVersion: number };
type KeyScope = (work: (scope: KeyStore) => Promise<void>, check: () => void) => Promise<void>;
export interface DeviceSetupTargetInstallPorts {
  db: DeviceDb; locks: Locks; signer: IdentitySigner;
  keyStoreFor(profile: string): { withExistingDeviceSetupReadKey: KeyScope;
    withExistingDeviceSetupRootPrefix(args: DeviceSetupTargetRootPrefixAdmission): Promise<{ attemptedWrites: number; acknowledgedWrites: number }> };
  withStore(device: string, work: (view: ReadView) => Promise<void>, check: () => void): Promise<void>;
}
export class DeviceSetupTargetInstallHeld extends Error {
  constructor(readonly cause: unknown, readonly attemptedWrites: number, readonly acknowledgedWrites: number,
    /** Fresh read-only observation only. Null means the actual probe did not settle successfully. */
    readonly presence: readonly DeviceSetupTargetRootPresence[] | null) { super('Target root installation is held'); }
}
export type DeviceSetupTargetInstallConnectedPorts = Omit<DeviceSetupTargetInstallPorts, 'signer'> & { connectSigner: DeviceSetupPhaseSignerConnection };
class InvalidTargetInstallation extends Error { constructor() { super('Invalid target installation state'); } }
function invalid(): never { throw new InvalidTargetInstallation(); }

/** Private installing continuation. A sealed manifest supplies intent, never root authority.
 * Re-prove actual incoming ciphertext and protected negative knowledge before writes and after
 * actual write-scope retirement. Even a complete readback keeps the journal/profile gated:
 * this owner never writes ordinary floors, clears reservations, or opens a session. */
export async function installDeviceSetupTargetRoots(ports: DeviceSetupTargetInstallPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return installTarget(ports, profile, reservation, control, false);
}
export function installDeviceSetupTargetRootsWithSigner(ports: DeviceSetupTargetInstallConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return installTarget(ports, profile, reservation, control, true);
}
async function installTarget(ports: DeviceSetupTargetInstallPorts | DeviceSetupTargetInstallConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, connect: boolean) {
  const completed: { value: Awaited<ReturnType<typeof installOwned>> | null } = { value: null };
  try {
    completed.value = await installOwned(ports, profile, reservation, control, connect);
    control.scope.check(); control.check(); control.scope.check();
    const { presence: _presence, ...metadata } = completed.value; return Object.freeze(metadata);
  } catch (error) {
    if (error instanceof DeviceSetupTargetInstallHeld) throw error;
    throw new DeviceSetupTargetInstallHeld(error, completed.value?.attemptedWrites ?? 0, completed.value?.acknowledgedWrites ?? 0, completed.value?.presence ?? null);
  }
}
async function installOwned(ports: DeviceSetupTargetInstallPorts | DeviceSetupTargetInstallConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, connect = false) {
  const current = (): void => { control.scope.check(); control.check(); control.scope.check(); };
  let attemptedWrites = 0, acknowledgedWrites = 0, presence: readonly DeviceSetupTargetRootPresence[] | null = null;
  let hold: Awaited<ReturnType<Locks['tryHold']>> = null;
  const outcome: { result: { frontierDigest: string; recoveredRejectedWrite: boolean; ordinary: { configsDigest: string; highWater: string } } | null } = { result: null };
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
        connect: (ports as DeviceSetupTargetInstallConnectedPorts).connectSigner, scope: control.scope, check: current }) : null; current();
      return await withDeviceSetupPhaseSigner(ownedSigner, async () => {
      // Independent physical lifetime permits a bounded read-only diagnostic after logical
      // cancellation. No failed read budget is reset and no write uses this physical guard.
      const resources = new OpeningScope(), physical = (): void => resources.check(), readers: DeviceSetupProtectedRead[] = [];
      let view: ReadView | null = null;
      const reads = new DeviceSetupReads({ meta(name) { if (!view) invalid(); return view.meta(name); }, metaNames(prefix, limit) { if (!view) invalid(); return view.metaNames(prefix, limit); } }, resources, physical);
      const own = (bytes: Uint8Array): Uint8Array => { resources.defer(() => { bytes.fill(0); }); return bytes; };
      const reader = (scope: KeyStore, check: () => void) => { const value = new DeviceSetupProtectedRead({ source: scope, reads, scope: resources, check }); readers.push(value); return value; };
      try {
        const registryCurrent = async (): Promise<void> => { const actual = await registry(); if (actual.person !== initial.person || actual.device !== initial.device) invalid(); };
        await registryCurrent(); let signer: IdentitySigner | null = ownedSigner ? null : (ports as DeviceSetupTargetInstallPorts).signer; current();
        const signerCurrent = (): void => { current(); if (!signer) invalid(); const pubkey = signer.pubkey; current(); if (pubkey !== initial.person) invalid(); };
        if (!ownedSigner) signerCurrent(); const keyStoreFor = ports.keyStoreFor; current(); const keys = keyStoreFor.call(ports, profile); current();
        const readKey = keys.withExistingDeviceSetupReadKey; current(); if (typeof readKey !== 'function') invalid();
        const withStore = ports.withStore; current(); await withStore.call(ports, initial.device, async actual => {
          view = actual; current(); if (actual.nativeVersion !== 3) invalid();
          const owned: { device: DeviceKey | null; bootstrap: Uint8Array | null; meta: Uint8Array | null; codec: ReturnType<typeof createDeviceSetupMetadata> | null;
            intent: ReturnType<typeof captureDeviceSetupTargetInstalling> | null; stored: DeviceSetupStoredMetadata | null; roots: readonly DeviceSetupTargetRoot[] | null;
            rows: ReturnType<typeof captureDeviceSetupSourceHeld> | null; barriers: ReturnType<typeof captureDeviceSetupSourceBarriers> | null } = {
            device: null, bootstrap: null, meta: null, codec: null, intent: null, stored: null, roots: null, rows: null, barriers: null,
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
            const vault = createMetaVault(own(new Uint8Array(meta)), null); resources.defer(() => vault.wipe());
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
            // Re-open only the exact captured incoming ciphertext just independently proved.
            // Plaintext roots never come from the caller or the retained inventory.
            const candidates = new Map<string, DeviceSetupTargetRoot>(), openedResources = new OpeningScope();
            try {
              for (const row of [...rows.events, ...rows.parked]) {
                current(); const event = verifySignedEvent(parseWire(row.wire), reads.verified); if (!event) invalid();
                if (event.kind !== 1059 || event.tags.length !== 1 || event.tags[0]!.length !== 2 || event.tags[0]![0] !== 'p' || event.tags[0]![1] !== device.pubkey) continue;
                try { openDeviceRecordEnvelope(row.wire, device, openedResources); current(); continue; }
                catch (error) { current(); if (!(error instanceof DeviceRecordEnvelopeError) || error.reason !== 'unsupported-inner') throw error; }
                const opened = openDeviceSetupMessage(row.wire, device, openedResources, current); current();
                if (opened.kind !== 'root' || opened.sender !== intent.pending.qr.device || opened.recipientBinding !== intent.basis.recipientBinding) invalid();
                const fp = rootFingerprint(toHex(opened.root)), id = opened.vault + ':' + fp, previous = candidates.get(id);
                if (previous && !equalBytes(previous.bytes, opened.root)) invalid();
                if (!previous) candidates.set(id, { vault: opened.vault, fp, bytes: opened.root }); if (candidates.size > 512) invalid();
              }
              if (candidates.size !== intent.frontier.length || intent.frontier.some(tuple => !candidates.has(tuple.vault + ':' + tuple.fp))) invalid();
              owned.roots = captureDeviceSetupTargetRoots(intent.frontier.map(tuple => candidates.get(tuple.vault + ':' + tuple.fp)!), resources, current);
            } finally { openedResources.cancel(); }
            await context(protectedRead); signerCurrent();
          }, current); current(); await parity();

          let writeFailed = false, writeFailure: unknown;
          try {
            const writePrefix = keys.withExistingDeviceSetupRootPrefix; current(); if (typeof writePrefix !== 'function') invalid();
            const progress = await writePrefix.call(keys, { reads, scope: control.scope, check: current, async inspect(scope) {
              const protectedRead = reader(scope, current); await context(protectedRead); await prove(protectedRead); await context(protectedRead); await parity();
              return owned.roots!;
            } }); attemptedWrites = progress.attemptedWrites; acknowledgedWrites = progress.acknowledgedWrites;
          } catch (error) {
            writeFailed = true; writeFailure = error;
            if (error instanceof DeviceSetupTargetRootWriteHeld) { attemptedWrites = error.attemptedWrites; acknowledgedWrites = error.acknowledgedWrites; writeFailure = error.cause; }
          }

          // The ACTUAL writable scope promise has retired, including rejected/abandoned I/O.
          // A fresh enforced read-only capability classifies effects even after cancellation.
          const observation: { proved: boolean; presence: readonly DeviceSetupTargetRootPresence[] | null;
            ordinary: { configsDigest: string; highWater: string } | null } = { proved: false, presence: null, ordinary: null };
          let proofFailed = false, proofFailure: unknown;
          try {
            await readKey.call(keys, async scope => {
              const protectedRead = reader(scope, physical);
              observation.presence = await inspectDeviceSetupTargetRootOverlap({ frontier: owned.roots!, reader: protectedRead, scope: resources, check: physical }); physical();
              try {
                current(); await context(protectedRead); await prove(protectedRead);
                const ordinary = await deriveDeviceSetupTargetOrdinaryBasis({ chain: owned.intent!.chain, person: initial.person, device: initial.device, recipientBinding: owned.intent!.basis.recipientBinding,
                  frontier: owned.intent!.frontier, rawStore: actual, reader: protectedRead, reads, scope: control.scope, check: current }); current();
                observation.ordinary = Object.freeze({ configsDigest: ordinary.configsDigest, highWater: ordinary.highWater });
                await context(protectedRead); current(); observation.proved = true;
              }
              catch (error) { proofFailed = true; proofFailure = error; }
            }, physical);
            presence = observation.presence;
          } catch (error) { if (!writeFailed) { writeFailed = true; writeFailure = error; } }
          if (proofFailed || !observation.proved || !observation.ordinary || !presence || presence.some(root => !root.indexed || !root.present) || writeFailed && attemptedWrites === 0) {
            if (writeFailed) throw writeFailure; if (proofFailed) throw proofFailure; invalid();
          }
          try { current(); await parity(); current(); } catch (error) { if (writeFailed) throw writeFailure; throw error; }
          outcome.result = { frontierDigest: owned.intent!.basis.frontierDigest, recoveredRejectedWrite: writeFailed, ordinary: observation.ordinary };
        }, current);
      } finally { view = null; for (const reader of readers) await reader.close(); await reads.drain(); resources.cancel(); }
      current();
      });
    });
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  if (!failed) { try { current(); if (!outcome.result) invalid(); } catch (error) { latch(error); } }
  if (failed) throw new DeviceSetupTargetInstallHeld(failure, attemptedWrites, acknowledgedWrites, presence);
  return Object.freeze({ kind: 'roots-present' as const, profile, reservation, ...outcome.result!, attemptedWrites, acknowledgedWrites, presence });
}
