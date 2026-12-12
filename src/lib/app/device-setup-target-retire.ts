import { equalBytes, HEX32, HEX64 } from '../core/bytes';
import type { DeviceKey } from '../core/events/fact-event';
import { isPlainObject } from '../core/facts/content';
import { maxL } from '../core/facts/order';
import { createMetaVault, metaKeyName } from '../core/keys/meta-seal';
import { OpeningScope } from '../core/opening';
import type { IdentitySigner, KeyStore, Locks, Rng } from '../core/ports';
import { dbName, META, outboxKeyOf, type Store } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged } from '../core/sync/device-setup-source-held';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from '../core/sync/device-setup-store';
import { deriveDeviceSetupTargetCompletedBasis } from '../core/sync/device-setup-target-basis';
import { captureDeviceSetupTargetBootstrap } from '../core/sync/device-setup-target-bootstrap';
import { captureDeviceSetupTargetCompleted, checkDeviceSetupTargetCompletedIndex, checkDeviceSetupTargetCompletedFloors } from '../core/sync/device-setup-target-completed';
import { prepareDeviceSetupTargetRetirement, type DeviceSetupTargetRetirementAdmission } from '../core/sync/device-setup-target-retirement';
import { deriveDeviceSetupTargetOrdinaryBasis } from '../core/sync/device-setup-target-ordinary';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import type { DeviceDb } from './device-db';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { readDeviceKey, writerLockName } from './key-names';
import { createDeviceSetupPhaseSigner, withDeviceSetupPhaseSigner, type DeviceSetupPhaseSignerConnection } from './device-setup-phase-signer';

type ReadView = Pick<Store, 'readAll' | 'deletedRows' | 'meta' | 'metaNames'> & { readonly nativeVersion: number };
type KeyScope = (work: (scope: KeyStore) => Promise<void>, check: () => void) => Promise<void>;
type RetirementView = ReadView & { commitSetupMeta(meta: Readonly<Record<string, string | null>>, committed: () => void): Promise<void> };
export interface DeviceSetupTargetRetirePorts {
  db: DeviceDb; locks: Locks; signer: IdentitySigner; rng: Rng;
  keyStoreFor(profile: string): { withExistingDeviceSetupReadKey: KeyScope; withExistingDeviceSetupRetirement(args: DeviceSetupTargetRetirementAdmission): Promise<void> };
  withStore(device: string, work: (view: RetirementView) => Promise<void>, check: () => void): Promise<void>;
  clearReservation(expected: { profile: string; reservation: string; person: string; device: string }, cleared: () => void, check: () => void): Promise<'cleared' | 'already-cleared'>;
}
export class DeviceSetupTargetRetireHeld extends Error {
  constructor(readonly cause: unknown, readonly knownCleared: boolean, readonly knownRetired: boolean) { super('Completed target retirement is held'); }
}
export type DeviceSetupTargetRetireConnectedPorts = Omit<DeviceSetupTargetRetirePorts, 'signer'> & { connectSigner: DeviceSetupPhaseSignerConnection };
class InvalidTargetRetirement extends Error { constructor() { super('Invalid completed target retirement state'); } }
function invalid(): never { throw new InvalidTargetRetirement(); }

/** Private completed crash reconciliation. Exact protected completed context and raw floors,
 * full rooted historical-source ancestry and fresh actual ordinary target proof precede exact
 * reservation compare-clear, then atomic deletion of only owned setup journal/proof names.
 * No session opens; all dispatch policy stays outside this owner. */
export async function retireDeviceSetupTarget(ports: DeviceSetupTargetRetirePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return retireTarget(ports, profile, reservation, control, false);
}
export function retireDeviceSetupTargetWithSigner(ports: DeviceSetupTargetRetireConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return retireTarget(ports, profile, reservation, control, true);
}
async function retireTarget(ports: DeviceSetupTargetRetirePorts | DeviceSetupTargetRetireConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, connect: boolean) {
  let knownCleared = false, knownRetired = false;
  try {
    const result = await retireOwned(ports, profile, reservation, control, () => { knownCleared = true; }, () => { knownRetired = true; }, connect);
    control.scope.check(); control.check(); control.scope.check(); return result;
  } catch (error) { throw new DeviceSetupTargetRetireHeld(error, knownCleared, knownRetired); }
}
async function retireOwned(ports: DeviceSetupTargetRetirePorts | DeviceSetupTargetRetireConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, cleared: () => void, retired: () => void, connect = false) {
  const current = (): void => { control.scope.check(); control.check(); control.scope.check(); };
  let hold: Awaited<ReturnType<Locks['tryHold']>> = null;
  const outcome: { result: { frontierDigest: string; ordinary: { configsDigest: string; highWater: string; floorsDigest: string } } | null } = { result: null };
  let failed = false, failure: unknown;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  try {
    current(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) invalid();
    const db = ports.db; current();
    const registry = async (requireCleared = false) => {
      current(); const read = db.profile; current(); const row = captureEpochConfig(await read.call(db, profile), current); current();
      if (!isPlainObject(row) || row.id !== profile || Object.hasOwn(row, 'deviceSetup') && (requireCleared || row.deviceSetup !== reservation) || typeof row.person !== 'string' || !HEX64.test(row.person)
        || typeof row.device !== 'string' || !HEX64.test(row.device) || row.device === row.person || row.role !== 'adult' || row.setup !== null
        || row.lock !== 'none' || row.lockRequired !== false || Object.hasOwn(row, 'familyId') || Object.hasOwn(row, 'anchor')) invalid();
      return { person: row.person, device: row.device };
    };
    const initial = await registry(), locks = ports.locks; current();
    const acquire = locks.tryHold; current(); hold = await acquire.call(locks, writerLockName(initial.device)); current(); if (!hold) invalid();
    const locked = locks.withLock; current(); await locked.call(locks, 'fathom-write-' + dbName(initial.device), async () => {
      const ownedSigner = connect ? createDeviceSetupPhaseSigner({ person: initial.person, device: initial.device,
        connect: (ports as DeviceSetupTargetRetireConnectedPorts).connectSigner, scope: control.scope, check: current }) : null; current();
      return await withDeviceSetupPhaseSigner(ownedSigner, async () => {
      const resources = new OpeningScope(), readers: DeviceSetupProtectedRead[] = [];
      let protectedGuard: (() => void) | null = null;
      const storeCurrent = (): void => { current(); protectedGuard?.(); current(); };
      let view: ReadView | null = null;
      const reads = new DeviceSetupReads({ meta(name) { if (!view) invalid(); return view.meta(name); }, metaNames(prefix, limit) { if (!view) invalid(); return view.metaNames(prefix, limit); } }, control.scope, current);
      const own = (bytes: Uint8Array): Uint8Array => { resources.defer(() => { bytes.fill(0); }); return bytes; };
      const reader = (scope: KeyStore, check: () => void) => { const value = new DeviceSetupProtectedRead({ source: scope, reads, scope: resources, check }); readers.push(value); return value; };
      try {
        const registryCurrent = async (requireCleared = false): Promise<void> => { const actual = await registry(requireCleared); if (actual.person !== initial.person || actual.device !== initial.device) invalid(); };
        await registryCurrent(); let signer: IdentitySigner | null = ownedSigner ? null : (ports as DeviceSetupTargetRetirePorts).signer; current();
        const signerCurrent = (): void => { current(); if (!signer) invalid(); const pubkey = signer.pubkey; current(); if (pubkey !== initial.person) invalid(); };
        if (!ownedSigner) signerCurrent(); const keyStoreFor = ports.keyStoreFor; current(); const keys = keyStoreFor.call(ports, profile); current();
        const readKey = keys.withExistingDeviceSetupReadKey; current(); if (typeof readKey !== 'function') invalid();
        const retireProtected = keys.withExistingDeviceSetupRetirement; current(); if (typeof retireProtected !== 'function') invalid();
        const clear = ports.clearReservation; current(); if (typeof clear !== 'function') invalid();
        const provider = ports.rng; current(); const rng: Rng = { bytes(size) {
          current(); const draw = provider.bytes; current(); const raw = draw.call(provider, size);
          try {
            if (!(raw instanceof Uint8Array) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(raw) !== size) invalid();
            const bytes = own(new Uint8Array(size)); Uint8Array.prototype.set.call(bytes, raw); current(); return bytes;
          } finally { if (raw instanceof Uint8Array) { try { Uint8Array.prototype.fill.call(raw, 0); } catch { /* detached nonce */ } } }
        } };
        const withStore = ports.withStore; current(); await withStore.call(ports, initial.device, async actual => {
          view = actual; current(); if (actual.nativeVersion !== 3) invalid();
          const commit = actual.commitSetupMeta; current(); if (typeof commit !== 'function') invalid();
          const owned: { device: DeviceKey | null; bootstrap: Uint8Array | null; meta: Uint8Array | null; codec: ReturnType<typeof createDeviceSetupMetadata> | null;
            intent: ReturnType<typeof captureDeviceSetupTargetCompleted> | null; stored: DeviceSetupStoredMetadata | null; proposal: ReturnType<typeof prepareDeviceSetupTargetRetirement> | null;
            rows: ReturnType<typeof captureDeviceSetupSourceHeld> | null; barriers: ReturnType<typeof captureDeviceSetupSourceBarriers> | null } = {
            device: null, bootstrap: null, meta: null, codec: null, intent: null, stored: null, proposal: null, rows: null, barriers: null,
          };
          const load = async (): Promise<DeviceSetupStoredMetadata> => {
            current(); const stored = await loadDeviceSetupMetadata(reads, owned.codec!);
            resources.defer(() => { for (const journal of stored.journals) for (const bytes of journal.proofs.values()) bytes.fill(0); }); current(); return stored;
          };
          const audit = (stored: DeviceSetupStoredMetadata) => {
            current(); if (stored.journals.length !== 1) invalid();
            const intent = captureDeviceSetupTargetCompleted({ stored: stored.journals[0]!, expected: { profile, reservation }, codec: owned.codec!, check: current });
            checkDeviceSetupTargetCompletedIndex(stored.index, intent, owned.codec!, current); return intent;
          };
          const floor = async (): Promise<void> => {
            const floors: Record<string, string> = Object.create(null), expected = new Set(owned.intent!.floors.map(row => row.name));
            for (const name of Object.values(META)) if (name !== META.schema) {
              current(); const value = await reads.read(() => actual.meta(name)); current();
              if (expected.has(name)) { if (typeof value !== 'string') invalid(); floors[name] = value; } else if (value !== null) invalid();
            }
            checkDeviceSetupTargetCompletedFloors({ completed: owned.intent!, floors, device: owned.device!, metaKey: owned.meta!, check: current }); current();
          };
          const parity = async (requireCleared = false): Promise<void> => {
            signerCurrent(); await registryCurrent(requireCleared); const after = await load(), intent = audit(after);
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
            current(); const intent = owned.intent!.installing, qr = intent.pending.qr, head = intent.chain.events.findIndex(event => event.id === qr.head); if (head < 0) invalid();
            const basis = await deriveDeviceSetupTargetCompletedBasis({ sourceBinding: intent.basis.sourceBinding, qr: intent.pending.state.qr, originalChain: intent.chain.wires.slice(0, head + 1), durableChain: intent.chain.wires,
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
            owned.stored = await load(); owned.intent = audit(owned.stored); const intent = owned.intent.installing; await floor();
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
            if (ordinary.configsDigest !== owned.intent.ordinary.configsDigest || maxL(ordinary.highWater, owned.intent.ordinary.highWater) !== ordinary.highWater) invalid();
            owned.proposal = prepareDeviceSetupTargetRetirement({ loaded: owned.stored, reads, expected: { profile, reservation }, codec: owned.codec, check: current }); current();
            await context(protectedRead); signerCurrent();
          }, current); current(); await parity();

          // The entire sealing scope and all actual native/crypto consumers have retired.
          // A new enforced-readonly scope repeats authority without any further sealing.
          const refresh = async (scope: KeyStore): Promise<void> => {
            const protectedRead = reader(scope, current); await context(protectedRead); await prove(protectedRead);
            const intent = owned.intent!.installing, ordinary = await deriveDeviceSetupTargetOrdinaryBasis({ chain: intent.chain, person: initial.person, device: initial.device,
              recipientBinding: intent.basis.recipientBinding, frontier: intent.frontier, rawStore: actual, reader: protectedRead, reads, scope: control.scope, check: current }); current();
            const expected = owned.proposal!.completed.ordinary;
            if (ordinary.configsDigest !== expected.configsDigest || maxL(ordinary.highWater, expected.highWater) !== ordinary.highWater) invalid();
            await context(protectedRead); signerCurrent();
          };
          await retireProtected.call(keys, { inspect: refresh, check: current, async commit(check) {
            protectedGuard = check;
            try {
              // Retired readonly admission and actual abandoned reads precede this closure.
              // Actual key-state/I/O locks span compare-clear, its full cleanup promise,
              // closing Store parity and the native metadata terminal.
              await parity(); check();
              await clear.call(ports, { profile, reservation, ...initial }, cleared, check); check();
              await parity(true); check(); const proposal = owned.proposal!;
              await commit.call(actual, proposal.prepared.meta, retired); check();
            } finally { await reads.drain(); protectedGuard = null; }
          } }); current();
          await registryCurrent(true); signerCurrent();
          outcome.result = { frontierDigest: owned.intent!.installing.basis.frontierDigest, ordinary: owned.proposal!.completed.ordinary };
        }, storeCurrent);
      } finally { view = null; for (const reader of readers) await reader.close(); await reads.drain(); resources.cancel(); }
      current();
      });
    });
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  if (!failed) { try { current(); if (!outcome.result) invalid(); } catch (error) { latch(error); } }
  if (failed) throw failure;
  return Object.freeze({ kind: 'retired' as const, profile, reservation, ...outcome.result! });
}
