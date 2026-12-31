import { equalBytes, HEX32, HEX64 } from '../core/bytes';
import { isPlainObject } from '../core/facts/content';
import { verifySignedEvent, type VerifiedEvent } from '../core/events/event';
import type { DeviceKey } from '../core/events/fact-event';
import { parseWire, wireJson } from '../core/events/wire';
import { parseFamilyRecord } from '../core/family/record';
import { createMetaVault, metaKeyName } from '../core/keys/meta-seal';
import { OpeningScope } from '../core/opening';
import type { IdentitySigner, KeyStore, Locks, Rng } from '../core/ports';
import { dbName, META, outboxKeyOf, type DeletedRow, type Store } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged } from '../core/sync/device-setup-source-held';
import { DeviceSetupReads, loadDeviceSetupMetadata, type DeviceSetupStoredMetadata } from '../core/sync/device-setup-store';
import { deriveDeviceSetupTargetBasis } from '../core/sync/device-setup-target-basis';
import { discoverDeviceSetupTargetScannedChain } from '../core/sync/device-setup-target-chain-discovery';
import { parseDeviceSetupQr } from '../core/sync/device-setup-qr';
import { DeviceRecordEnvelopeError, openDeviceRecordEnvelope } from '../core/sync/device-record-envelope';
import { captureDeviceSetupTargetBootstrap } from '../core/sync/device-setup-target-bootstrap';
import { captureDeviceSetupTargetPending, checkDeviceSetupTargetPendingIndex } from '../core/sync/device-setup-target-pending';
import { prepareDeviceSetupTargetInstalling } from '../core/sync/device-setup-target-installing';
import { RECORD_SOURCE_MAX_BYTES, wireBytes } from '../core/sync/record-wrap';
import type { DeviceDb } from './device-db';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { readDeviceKey, writerLockName } from './key-names';
import { createDeviceSetupPhaseSigner, withDeviceSetupPhaseSigner, type DeviceSetupPhaseSignerConnection } from './device-setup-phase-signer';

type ReadView = Pick<Store, 'readAll' | 'deletedRows' | 'meta' | 'metaNames'> & { readonly nativeVersion: number };
export interface DeviceSetupTargetInspectPorts {
  db: DeviceDb; locks: Locks; signer: IdentitySigner;
  keyStoreFor(profile: string): { withExistingDeviceSetupReadKey(work: (scope: KeyStore) => Promise<void>, check: () => void): Promise<void> };
  /** Omitted-version read-only existing handle. No migration or ordinary open fallback. */
  withStore(device: string, work: (view: ReadView) => Promise<void>, check: () => void): Promise<void>;
}
type JournalView = ReadView & { commitSetupMeta(meta: Readonly<Record<string, string | null>>, committed: () => void): Promise<void> };
export interface DeviceSetupTargetPreparePorts extends Omit<DeviceSetupTargetInspectPorts, 'withStore'> {
  rng: Rng;
  withStore(device: string, work: (view: JournalView) => Promise<void>, check: () => void): Promise<void>;
}
export type DeviceSetupTargetInspectConnectedPorts = Omit<DeviceSetupTargetInspectPorts, 'signer'> & { connectSigner: DeviceSetupPhaseSignerConnection };
export type DeviceSetupTargetPrepareConnectedPorts = Omit<DeviceSetupTargetPreparePorts, 'signer'> & { connectSigner: DeviceSetupPhaseSignerConnection };
export class DeviceSetupTargetPrepareHeld extends Error {
  constructor(readonly cause: unknown, readonly knownInstalling: boolean) { super('Target installation intent is held'); }
}
export class DeviceSetupTargetInspectHeld extends Error {
  constructor(readonly reason: 'profile-changed' | 'invalid-local-state' | 'signer-mismatch' | 'busy' | 'not-pending') { super(reason); }
}
function held(reason: DeviceSetupTargetInspectHeld['reason']): never { throw new DeviceSetupTargetInspectHeld(reason); }
function proofWires(input: readonly string[], current: () => void): readonly string[] {
  current(); if (!Array.isArray(input) || input.length < 1 || input.length > 16384) held('invalid-local-state');
  const count = input.length, result: string[] = []; let bytes = 0;
  for (let index = 0; index < count; index++) {
    current(); const property = Object.getOwnPropertyDescriptor(input, String(index)); current();
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'string' || property.value.length > RECORD_SOURCE_MAX_BYTES) held('invalid-local-state');
    bytes += wireBytes(property.value); if (bytes > 32 * 1024 * 1024) held('invalid-local-state'); result.push(property.value);
  }
  current(); if (input.length !== count) held('invalid-local-state'); return Object.freeze(result);
}

/** Actual captured rows only. The shared meter admits record plaintext before
 * decoding by conservatively charging its complete carrier wire. Full rooted
 * authority, unsupported non-record inners and closing Store parity are still
 * independently checked by the unchanged prepare owner below. */
function scannedHeldChain(args: {
  rows: Awaited<ReturnType<Store['readAll']>>; barriers: readonly DeletedRow[];
  qr: string; device: DeviceKey; reads: DeviceSetupReads; scope: OpeningScope; current(): void;
}): readonly string[] {
  const { rows, device, reads, scope, current } = args;
  current(); const qr = parseDeviceSetupQr(args.qr), barred = new Set(args.barriers.filter(row => row.type === 'event').map(row => row.id));
  const candidates: string[] = [];
  const record = (wire: string): void => {
    current(); let event: VerifiedEvent | null;
    try { event = verifySignedEvent(parseWire(wire)); } catch { current(); return held('invalid-local-state'); }
    current();
    if (!event || event.kind !== 4464 || wireJson(event) !== wire || barred.has(event.id)) held('invalid-local-state');
    const parsed = parseFamilyRecord(event); current();
    if (!parsed || parsed.familyId !== qr.familyId) held('invalid-local-state');
    candidates.push(wire);
  };
  for (const row of [...rows.events, ...rows.parked]) {
    current(); let event: VerifiedEvent | null;
    try { event = verifySignedEvent(parseWire(row.wire), reads.verified); } catch { current(); return held('invalid-local-state'); }
    current();
    if (!event || event.id !== row.id || event.pubkey !== row.author || wireJson(event) !== row.wire) held('invalid-local-state');
    if (event.kind === 4464) {
      reads.charge(wireBytes(row.wire)); current(); record(row.wire); continue;
    }
    if (event.kind !== 1059 || event.tags.length !== 1 || event.tags[0]!.length !== 2 || event.tags[0]![0] !== 'p' || event.tags[0]![1] !== device.pubkey) continue;
    if (barred.has(event.id)) held('invalid-local-state');
    reads.charge(wireBytes(row.wire)); current();
    try {
      const opened = openDeviceRecordEnvelope(row.wire, device, scope); current();
      if (opened.familyId !== qr.familyId || opened.newer) held('invalid-local-state');
      record(wireJson(opened.record));
    } catch (error) {
      current();
      // Root envelopes remain unaccepted until the complete independent rooted
      // trial. No malformed addressed record may be discarded as a retry hint.
      if (!(error instanceof DeviceRecordEnvelopeError) || error.reason !== 'unsupported-inner') throw error;
    }
  }
  return discoverDeviceSetupTargetScannedChain({ qr, candidates, check: current }).wires;
}

/** Private initial-pending inspection only, not resume/installation/completion authority.
 * Binds the exact actual registry reservation to strict existing keys, protected bootstrap,
 * whole sealed pending namespace and independently rooted incoming proof. Every provider and
 * real loader physically settles under the profile/native writer; no ordinary loader runs. */
export function inspectDeviceSetupTarget(ports: DeviceSetupTargetInspectPorts, profile: string, reservation: string,
  originalChain: readonly string[], control: { scope: OpeningScope; check(): void }) {
  return inspectOwned(ports, profile, reservation, originalChain, control, false, () => {});
}
/** Private production connection path; authentication stays under the existing
 * real writers and uses the same original-bootstrap protected read budget. */
export function inspectDeviceSetupTargetWithSigner(ports: DeviceSetupTargetInspectConnectedPorts, profile: string, reservation: string,
  originalChain: readonly string[], control: { scope: OpeningScope; check(): void }) {
  return inspectOwned(ports, profile, reservation, originalChain, control, false, () => {}, true);
}
/** Persist only an independently proved installing intent. All roots/floors/markers stay held.
 * A late failure carries positive actual intent durability without claiming ready installation. */
export async function prepareDeviceSetupTargetInstallation(ports: DeviceSetupTargetPreparePorts, profile: string, reservation: string,
  originalChain: readonly string[], control: { scope: OpeningScope; check(): void }) {
  return prepareTarget(ports, profile, reservation, originalChain, control, false);
}
export function prepareDeviceSetupTargetInstallationWithSigner(ports: DeviceSetupTargetPrepareConnectedPorts, profile: string, reservation: string,
  originalChain: readonly string[], control: { scope: OpeningScope; check(): void }) {
  return prepareTarget(ports, profile, reservation, originalChain, control, true);
}
/** No caller-supplied chain. Reconstruct the exact original scanned proof from
 * actual held records under this same native/registry/protected owner. */
export function prepareDeviceSetupTargetInstallationFromHeld(ports: DeviceSetupTargetPreparePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return prepareTarget(ports, profile, reservation, [], control, false, true);
}
export function prepareDeviceSetupTargetInstallationFromHeldWithSigner(ports: DeviceSetupTargetPrepareConnectedPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }) {
  return prepareTarget(ports, profile, reservation, [], control, true, true);
}
async function prepareTarget(ports: DeviceSetupTargetPreparePorts | DeviceSetupTargetPrepareConnectedPorts, profile: string, reservation: string,
  originalChain: readonly string[], control: { scope: OpeningScope; check(): void }, connect: boolean, fromHeld = false) {
  let knownInstalling = false;
  try {
    const inspected = await inspectOwned(ports, profile, reservation, originalChain, control, true, () => { knownInstalling = true; }, connect, fromHeld);
    control.scope.check(); control.check(); control.scope.check();
    if (!knownInstalling) held('invalid-local-state');
    return Object.freeze({ ...inspected, kind: 'installing' as const, knownInstalling: true as const });
  } catch (error) { throw new DeviceSetupTargetPrepareHeld(error, knownInstalling); }
}
async function inspectOwned(ports: DeviceSetupTargetInspectPorts | DeviceSetupTargetPreparePorts | DeviceSetupTargetInspectConnectedPorts | DeviceSetupTargetPrepareConnectedPorts, profile: string, reservation: string,
  originalChain: readonly string[], control: { scope: OpeningScope; check(): void }, prepare: boolean, committed: () => void, connect = false, fromHeld = false) {
  const current = (): void => { control.scope.check(); control.check(); control.scope.check(); };
  let hold: Awaited<ReturnType<Locks['tryHold']>> = null;
  let failed = false, failure: unknown;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  const outcome: { basis: Awaited<ReturnType<typeof deriveDeviceSetupTargetBasis>> | null } = { basis: null };
  current(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) held('profile-changed');
  const db = ports.db; current();
  const registry = async () => {
    current(); const read = db.profile; current(); const row = captureEpochConfig(await read.call(db, profile), current); current();
    if (!isPlainObject(row) || row.id !== profile || row.deviceSetup !== reservation || typeof row.person !== 'string' || !HEX64.test(row.person)
      || typeof row.device !== 'string' || !HEX64.test(row.device) || row.device === row.person || row.role !== 'adult' || row.setup !== null
      || row.lock !== 'none' || row.lockRequired !== false || Object.hasOwn(row, 'familyId') || Object.hasOwn(row, 'anchor')) held('profile-changed');
    return Object.freeze({ profile, reservation, person: row.person, device: row.device });
  };
  const initial = await registry(), locks = ports.locks; current();
  try {
    const acquire = locks.tryHold; current(); hold = await acquire.call(locks, writerLockName(initial.device)); current(); if (!hold) held('busy');
    const locked = locks.withLock; current(); await locked.call(locks, 'fathom-write-' + dbName(initial.device), async () => {
      const ownedSigner = connect ? createDeviceSetupPhaseSigner({ person: initial.person, device: initial.device,
        connect: (ports as DeviceSetupTargetInspectConnectedPorts).connectSigner, scope: control.scope, check: current }) : null; current();
      return await withDeviceSetupPhaseSigner(ownedSigner, async () => {
      const resources = new OpeningScope(), retained: { reader: DeviceSetupProtectedRead | null } = { reader: null }, readers: DeviceSetupProtectedRead[] = []; let reads: DeviceSetupReads | null = null, view: ReadView | null = null;
      const own = (bytes: Uint8Array): Uint8Array => { resources.defer(() => { bytes.fill(0); }); return bytes; };
      const registryCurrent = async (): Promise<void> => { const actual = await registry(); if (actual.device !== initial.device || actual.person !== initial.person) held('profile-changed'); };
      try {
        await registryCurrent(); const suppliedChain = fromHeld ? null : proofWires(originalChain, current);
        let signer: IdentitySigner | null = ownedSigner ? null : (ports as DeviceSetupTargetInspectPorts).signer; current();
        const signerCurrent = (): void => { current(); if (!signer) held('signer-mismatch'); const pubkey = signer.pubkey; current(); if (pubkey !== initial.person) held('signer-mismatch'); };
        if (!ownedSigner) signerCurrent();
        const provider = prepare ? (ports as DeviceSetupTargetPreparePorts).rng : null; current();
        const rng: Rng | null = provider ? { bytes(size) {
          current(); const draw = provider.bytes; current(); const raw = draw.call(provider, size);
          try {
            if (!(raw instanceof Uint8Array) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(raw) !== size) held('invalid-local-state');
            const copy = own(new Uint8Array(size)); Uint8Array.prototype.set.call(copy, raw); current(); return copy;
          } finally { if (raw instanceof Uint8Array) Uint8Array.prototype.fill.call(raw, 0); }
        } } : null;
        reads = new DeviceSetupReads({ meta(name) { if (!view) held('not-pending'); return view.meta(name); }, metaNames(prefix, limit) { if (!view) held('not-pending'); return view.metaNames(prefix, limit); } }, control.scope, current);
        const keyStoreFor = ports.keyStoreFor; current(); const keys = keyStoreFor.call(ports, profile); current(); const existing = keys.withExistingDeviceSetupReadKey; current();
        const withStore = ports.withStore; current(); await withStore.call(ports, initial.device, async (actual: ReadView) => {
          view = actual; const commitSetupMeta = prepare ? (actual as JournalView).commitSetupMeta : null; current();
          if (prepare && typeof commitSetupMeta !== 'function') held('invalid-local-state');
          const completion: { run: (() => Promise<void>) | null; refresh: ((scope: KeyStore) => Promise<void>) | null } = { run: null, refresh: null };
          await existing.call(keys, async (scope: KeyStore) => {
            retained.reader = new DeviceSetupProtectedRead({ source: scope, reads: reads!, scope: control.scope, check: current });
            readers.push(retained.reader);
            const device = await readDeviceKey(retained.reader); if (device) own(device.secretKey); current(); if (!device || device.pubkey !== initial.device) held('invalid-local-state');
            const emptyVault = createMetaVault(null, null); resources.defer(() => emptyVault.wipe());
            const bootstrapCodec = createDeviceSetupMetadata({ device, person: initial.person, vault: emptyVault, scope: resources, check: current });
            const bootstrapBytes = await retained.reader.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); current(); if (!bootstrapBytes) held('invalid-local-state');
            const bootstrap = captureDeviceSetupTargetBootstrap({ raw: bootstrapBytes, expected: initial, codec: bootstrapCodec, check: current });
            if (ownedSigner) { signer = await ownedSigner.open(retained.reader, device); signerCurrent(); }
            const metaKey = await retained.reader.get(metaKeyName); current(); if (!metaKey) held('invalid-local-state');
            const vault = createMetaVault(own(new Uint8Array(metaKey)), rng); resources.defer(() => vault.wipe());
            const codec = createDeviceSetupMetadata({ device, person: initial.person, vault, scope: resources, check: current });
            await registryCurrent(); signerCurrent();
            const load = async (): Promise<DeviceSetupStoredMetadata> => {
              const stored = await loadDeviceSetupMetadata(reads!, codec);
              resources.defer(() => { for (const journal of stored.journals) for (const bytes of journal.proofs.values()) bytes.fill(0); }); current(); return stored;
            };
            const audit = (stored: DeviceSetupStoredMetadata): void => {
              if (stored.journals.length !== 1) held('not-pending');
              const pending = captureDeviceSetupTargetPending({ stored: stored.journals[0]!, expected: { profile, reservation }, codec, check: current });
              checkDeviceSetupTargetPendingIndex(stored.index, pending, codec, current);
              if (JSON.stringify(pending.journal) !== JSON.stringify(bootstrap.journal) || pending.hello.wire !== bootstrap.hello.wire || pending.hello.innerWire !== bootstrap.hello.innerWire) held('not-pending');
            };
            const floor = async (): Promise<void> => { for (const name of Object.values(META)) if (name !== META.schema) { const value = await reads!.read(() => actual.meta(name)); current(); if (value !== null) held('not-pending'); } };
            await floor(); const before = await load(); audit(before);
            const rows = captureDeviceSetupSourceHeld(await reads!.read(() => actual.readAll()), current, reads!.charge), barriers = captureDeviceSetupSourceBarriers(await reads!.read(() => actual.deletedRows()), current);
            const outer = bootstrap.hello.outer, row = rows.events.find(row => row.id === outer.id), queue = rows.outbox.find(row => row.id === outboxKeyOf({ type: 'event', ref: outer.id }));
            if (!row || row.wire !== bootstrap.hello.wire || row.kind !== 1059 || row.author !== outer.pubkey || row.authored !== false || row.imported !== undefined && row.imported !== false
              || row.v !== null || row.c !== null || !Number.isSafeInteger(row.storedAt) || row.storedAt < 0 || rows.parked.some(row => row.id === outer.id)
              || barriers.some(row => row.type === 'event' && row.id === outer.id) || rows.outbox.length !== 1 || !queue || queue.type !== 'event' || queue.ref !== outer.id || queue.createdAt !== row.storedAt
              || Object.keys(queue).some(name => !['id', 'type', 'ref', 'relays', 'createdAt'].includes(name)) || Object.keys(queue.relays).length !== 0) held('not-pending');
            const chain = suppliedChain ?? scannedHeldChain({ rows, barriers, qr: bootstrap.state.qr, device, reads: reads!, scope: resources, current }); current();
            const basis = await deriveDeviceSetupTargetBasis({ qr: bootstrap.state.qr, originalChain: chain, device, person: initial.person, rawStore: actual,
              reads: reads!, negativeKeyFor: () => null, protectedReader: retained.reader!, scope: control.scope, check: current }); current();
            const prepared = prepare ? prepareDeviceSetupTargetInstalling({ loaded: before, reads: reads!, expected: { profile, reservation }, basis, codec, check: current }) : null;
            const freshDevice = await readDeviceKey(retained.reader!); if (freshDevice) own(freshDevice.secretKey); current();
            if (!freshDevice || freshDevice.pubkey !== device.pubkey || !equalBytes(freshDevice.secretKey, device.secretKey)) held('invalid-local-state');
            const freshBootstrap = await retained.reader!.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); current(); if (!freshBootstrap || !equalBytes(freshBootstrap, bootstrapBytes)) held('invalid-local-state');
            const freshMeta = await retained.reader!.get(metaKeyName); current(); if (!freshMeta || !equalBytes(freshMeta, metaKey)) held('invalid-local-state');
            signerCurrent();
            if (prepare) completion.refresh = async (freshScope: KeyStore) => {
              const reader = new DeviceSetupProtectedRead({ source: freshScope, reads: reads!, scope: control.scope, check: current }); readers.push(reader);
              const context = async (): Promise<void> => {
                const fresh = await readDeviceKey(reader); if (fresh) own(fresh.secretKey); current();
                if (!fresh || fresh.pubkey !== device.pubkey || !equalBytes(fresh.secretKey, device.secretKey)) held('invalid-local-state');
                const freshBootstrap = await reader.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); current(); if (!freshBootstrap || !equalBytes(freshBootstrap, bootstrapBytes)) held('invalid-local-state');
                const freshMeta = await reader.get(metaKeyName); current(); if (!freshMeta || !equalBytes(freshMeta, metaKey)) held('invalid-local-state');
              };
              await context();
              const refreshed = await deriveDeviceSetupTargetBasis({ qr: bootstrap.state.qr, originalChain: chain, device, person: initial.person, rawStore: actual,
                reads: reads!, negativeKeyFor: () => null, protectedReader: reader, scope: control.scope, check: current }); current();
              if (JSON.stringify(refreshed) !== JSON.stringify(basis)) held('not-pending');
              await context(); current();
            };
            completion.run = async () => {
              signerCurrent(); await registryCurrent();
              const after = await load(); audit(after); if (JSON.stringify(before.index) !== JSON.stringify(after.index)) held('not-pending');
              await floor(); const closingRows = captureDeviceSetupSourceHeld(await reads!.read(() => actual.readAll()), current, reads!.charge), closingBarriers = captureDeviceSetupSourceBarriers(await reads!.read(() => actual.deletedRows()), current);
              if (!deviceSetupSourceHeldUnchanged(rows, closingRows, barriers, closingBarriers, current)) held('not-pending');
              current(); if (prepared) { await commitSetupMeta!.call(actual, prepared.meta, committed); current(); }
              outcome.basis = basis;
            };
          }, current);
          if (prepare) {
            current(); if (!completion.refresh) held('invalid-local-state');
            // Every sealing callback and its actual scoped writes have physically settled.
            // Reopen a fresh scope and repeat full protected/negative authority without sealing.
            await existing.call(keys, completion.refresh, current); current();
          }
          current(); if (!completion.run) held('invalid-local-state');
          await completion.run(); current();
        }, current);
      } finally { view = null; resources.cancel(); for (const reader of readers) await reader.close(); await reads?.drain(); }
      current();
      });
    });
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  if (failed) throw failure;
  current(); if (!outcome.basis) held('invalid-local-state');
  return Object.freeze({ kind: 'pending' as const, profile, reservation, basis: outcome.basis });
}
