import { equalBytes, fromHex, HEX32, HEX64, utf8 } from '../core/bytes';
import { type ClientKey, clientKeyFromSecret } from '../core/events/fact-event';
import { isPlainObject } from '../core/facts/content';
import { createMetaVault, DEVICE_SETUP_META_PREFIX, isSealedMetaName, metaKeyName } from '../core/keys/meta-seal';
import { OpeningScope } from '../core/opening';
import type { Clock, IdentitySigner, KeyStore, Locks, Rng } from '../core/ports';
import { dbName, META, outboxKeyOf, type EventRow, type OutboxRow, type Store } from '../core/store/store';
import { deviceCheckWords } from '../core/sync/device-check-words';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld } from '../core/sync/device-setup-source-held';
import { DeviceSetupReads, loadDeviceSetupMetadata } from '../core/sync/device-setup-store';
import { captureDeviceSetupTargetBootstrap } from '../core/sync/device-setup-target-bootstrap';
import { captureDeviceSetupTargetPending, checkDeviceSetupTargetPendingIndex, sealDeviceSetupTargetInitial } from '../core/sync/device-setup-target-pending';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { wireBytes } from '../core/sync/record-wrap';
import type { DeviceDb } from './device-db';
import { assertDeviceSetupProfileAdmission } from './device-db-profile-policy';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, type DeviceSetupTargetInitReason, type KnownDeviceSetupTargetPending, type DeviceSetupTargetDialogue, type DeviceSetupTargetDialogueResult } from './device-setup-target';
import { readDeviceKey, readSignerConnection, type SignerConnection, writerLockName } from './key-names';
import { failureHeld, keychainDidNotAnswer } from '../core/sync/device-setup-failure';

type ReadView = Pick<Store, 'meta' | 'metaNames' | 'readAll' | 'deletedRows'> & { readonly nativeVersion: number };
interface InitialKeyScope extends KeyStore { check(): void; addMetadataKey(bytes: Uint8Array, added: () => void): Promise<void> }
export interface DeviceSetupTargetResumePorts {
  db: DeviceDb; locks: Locks; clock: Clock; rng: Rng;
  keyStoreFor(profile: string): {
    withExistingDeviceSetupInitialMetadataKey<T>(work: (scope: InitialKeyScope) => Promise<T>, check: () => void): Promise<T>;
  };
  probeStore(device: string): Promise<'absent' | 'present'>;
  withStore<T>(device: string, work: (view: ReadView) => Promise<T>, check: () => void): Promise<T>;
  claimStore(device: string, meta: Readonly<Record<string, string>>, claimed: () => void, check: () => void): Promise<Store>;
  migrateStore(device: string, version: 1 | 2, meta: Readonly<Record<string, string>>, migrated: () => void, check: () => void): Promise<void>;
  stageHello(device: string, meta: Readonly<Record<string, string>>, event: EventRow, queue: OutboxRow, staged: () => void, check: () => void): Promise<unknown>;
  /** Reconnect the stored URI with its session key. No fresh pairing or URI replacement.
   * The actual attempt and any late connection/close must settle before rejection; a capped
   * facade with detached discardLate work cannot be adapted directly to this capability. */
  connectSigner(args: { client: ClientKey; bunkerUri: string; signal: AbortSignal }): Promise<IdentitySigner & { close(): void | Promise<void> }>;
  checkAllowAlways(signer: IdentitySigner): Promise<void>;
}
export type DeviceSetupTargetResumeResult = (KnownDeviceSetupTargetPending & {
  readonly metadataKey: 'unknown' | 'present' | 'added'; readonly migrated: boolean;
}) | { readonly kind: 'refused'; readonly reason: DeviceSetupTargetInitReason };
class ResumeHeld extends Error { constructor(readonly reason: DeviceSetupTargetInitReason) { super(reason); } }
function held(reason: DeviceSetupTargetInitReason = 'invalid-local-state'): never { throw new ResumeHeld(reason); }
/** A step that waits on Signet, so a failure says that rather than the catch-all. */
async function signerStep<T>(work: () => Promise<T>): Promise<T> { try { return await work(); } catch (error) { if (error instanceof ResumeHeld) throw error; return held('signer-unavailable'); } }
const wipe = (bytes: Uint8Array): void => { Uint8Array.prototype.fill.call(bytes, 0); };
const length = (bytes: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(bytes) as number;

/** Initial-creation recovery only. Reuses the original authority and ciphertext; returns
 * metadata after actual cleanup, never wire/check words, delivery or ready authority. */
export function resumeDeviceSetupTargetInitialization(ports: DeviceSetupTargetResumePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupTargetResumeResult> {
  return resumeTarget(ports, profile, reservation, control, false);
}
/** Same actual reconnect/initial-pending proof, with a display-only successful words projection. */
export function resumeDeviceSetupTargetDialogue(ports: DeviceSetupTargetResumePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupTargetDialogueResult<DeviceSetupTargetResumeResult>> {
  return resumeTarget(ports, profile, reservation, control, true);
}
function resumeTarget(ports: DeviceSetupTargetResumePorts, profile: string, reservation: string, control: { scope: OpeningScope; check(): void }, dialogue: false): Promise<DeviceSetupTargetResumeResult>;
function resumeTarget(ports: DeviceSetupTargetResumePorts, profile: string, reservation: string, control: { scope: OpeningScope; check(): void }, dialogue: true): Promise<DeviceSetupTargetDialogueResult<DeviceSetupTargetResumeResult>>;
async function resumeTarget(ports: DeviceSetupTargetResumePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, wantDialogue: boolean): Promise<DeviceSetupTargetResumeResult | DeviceSetupTargetDialogueResult<DeviceSetupTargetResumeResult>> {
  let dialogue: DeviceSetupTargetDialogue | null = null;
  const project = (result: DeviceSetupTargetResumeResult) => wantDialogue
    ? Object.freeze({ result, dialogue: result.kind === 'pending' && result.held === null ? dialogue : null }) : result;
  const durable: { pending: Extract<DeviceSetupTargetResumeResult, { kind: 'pending' }> | null; lease: (() => void) | null } = { pending: null, lease: null };
  const current = (): void => { control.scope.check(); control.check(); control.scope.check(); };
  const update = (patch: Partial<Extract<DeviceSetupTargetResumeResult, { kind: 'pending' }>>): void => {
    durable.pending = Object.freeze({ ...durable.pending!, ...patch });
  };
  let hold: Awaited<ReturnType<Locks['tryHold']>> = null, failed = false, failure: unknown;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  let lastTime: number | null = null, floor = 0;
  const now = (): number => {
    current(); const clock = ports.clock, read = clock.nowSeconds; current(); const value = read.call(clock); current();
    if (!Number.isSafeInteger(value) || value < 0) held();
    if (value < floor || lastTime !== null && value < lastTime) held('clock-rollback');
    lastTime = value; return value;
  };
  const raiseFloor = (value: number): void => {
    if (!Number.isSafeInteger(value) || value < 0) held(); floor = Math.max(floor, value);
  };
  try {
    current(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) held('profile-changed');
    const db = ports.db; current();
    const registry = async () => {
      current(); const read = db.profile; current(); const row = captureEpochConfig(await read.call(db, profile), current); current();
      if (!isPlainObject(row) || row.id !== profile || row.deviceSetup !== reservation || typeof row.person !== 'string' || !HEX64.test(row.person)
        || typeof row.device !== 'string' || !HEX64.test(row.device) || row.device === row.person || row.role !== 'adult' || row.setup !== null
        || row.lock !== 'none' || row.lockRequired !== false || Object.hasOwn(row, 'familyId') || Object.hasOwn(row, 'anchor')
        || typeof row.createdAt !== 'number' || !Number.isSafeInteger(row.createdAt) || row.createdAt < 0) held('profile-changed');
      return Object.freeze({ profile, reservation, person: row.person, device: row.device, createdAt: row.createdAt });
    };
    const initial = await registry(); raiseFloor(initial.createdAt);
    durable.pending = Object.freeze({ kind: 'pending', profile, reservation, store: 'unclaimed', hello: 'unstaged', metadataKey: 'unknown', migrated: false, held: null });
    const registryCurrent = async (): Promise<void> => {
      const actual = await registry(); if (JSON.stringify(actual) !== JSON.stringify(initial)) held('profile-changed');
      const list = db.profiles; current(); const rows = captureEpochConfig(await list.call(db), current); current();
      if (!Array.isArray(rows) || rows.length > 8192 || rows.filter(row => isPlainObject(row) && row.id === profile).length !== 1) held('profile-changed');
      try { assertDeviceSetupProfileAdmission(rows.filter(row => row.id !== profile), { id: profile, person: initial.person, device: initial.device, role: 'adult', name: '', colour: '', lock: 'none', lockRequired: false, setup: null, createdAt: initial.createdAt }, true); }
      catch { held('profile-changed'); }
    };
    const locks = ports.locks, acquire = locks.tryHold; current(); hold = await acquire.call(locks, writerLockName(initial.device));
    current(); if (!hold) held('busy');
    const locked = locks.withLock; current();
    await locked.call(locks, 'fathom-write-' + dbName(initial.device), async () => {
      await registryCurrent(); current(); const provider = ports.keyStoreFor; current(); const keys = provider.call(ports, profile); current();
      const existing = keys.withExistingDeviceSetupInitialMetadataKey; current();
      let signerAuthority: (() => void) | null = null;
      await existing.call(keys, async scope => {
        const keyCheck = scope.check; current(); keyCheck.call(scope);
        const ownedCurrent = (): void => { current(); keyCheck.call(scope); };
        const resources = new OpeningScope(); let view: ReadView | null = null;
        const own = (bytes: Uint8Array): Uint8Array => { resources.defer(() => wipe(bytes)); return bytes; };
        const reads = new DeviceSetupReads({ meta(name) { if (!view) held(); return view.meta(name); }, metaNames(prefix, limit) { if (!view) held(); return view.metaNames(prefix, limit); } }, control.scope, ownedCurrent);
        const reader = new DeviceSetupProtectedRead({ source: scope, reads, scope: control.scope, check: ownedCurrent });
        let signer: Awaited<ReturnType<DeviceSetupTargetResumePorts['connectSigner']>> | null = null, innerFailed = false, innerFailure: unknown;
        // The platform invokes this through its actual owner, including after add encryption.
        // It must not recurse through keyCheck or retain a closed connection after cleanup.
        signerAuthority = (): void => {
          current(); if (signer) { const pubkey = signer.pubkey; current(); if (pubkey !== initial.person) held('signer-mismatch'); }
        };
        const nativeCurrent = (): void => {
          ownedCurrent(); reader.check(); durable.lease?.();
          if (signer) { const pubkey = signer.pubkey; ownedCurrent(); if (pubkey !== initial.person) held('signer-mismatch'); }
          keyCheck.call(scope);
        };
        const innerLatch = (error: unknown): void => { if (!innerFailed) { innerFailed = true; innerFailure = error; } };
        let draws = 0;
        const rng: Rng = { bytes(size) {
          nativeCurrent(); if (![4, 12, 16, 32].includes(size) || ++draws > 8192) held();
          const source = ports.rng, method = source.bytes; nativeCurrent(); let raw: unknown;
          try {
            raw = method.call(source, size); nativeCurrent(); if (!(raw instanceof Uint8Array) || length(raw) !== size) held();
            const copy = own(new Uint8Array(size)); Uint8Array.prototype.set.call(copy, raw); nativeCurrent(); return copy;
          } finally { if (raw instanceof Uint8Array) wipe(raw); }
        } };
        try {
          const connectionOf = async (): Promise<SignerConnection> => {
            let read: SignerConnection;
            try { read = await readSignerConnection(reader); }
            catch (error) { if ((error as { name?: unknown } | null)?.name === 'Corrupt') return held(); throw error; }
            if (read.kind === 'connected') own(read.client.secretKey); nativeCurrent(); return read;
          };
          // Recovery proof and the exact native transition run inside this one actual key owner.
          const device = await readDeviceKey(reader); if (device) own(device.secretKey); nativeCurrent();
          if (!device || device.pubkey !== initial.device) held();
          const empty = createMetaVault(null, null); resources.defer(() => empty.wipe());
          const expected = Object.freeze({ profile, reservation, person: initial.person, device: initial.device });
          const bootstrapBytes = await reader.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); nativeCurrent(); if (!bootstrapBytes) held();
          const bootstrapCodec = createDeviceSetupMetadata({ device, person: initial.person, vault: empty, scope: resources, check: nativeCurrent });
          const bootstrap = captureDeviceSetupTargetBootstrap({ raw: bootstrapBytes, expected, codec: bootstrapCodec, check: nativeCurrent });
          raiseFloor(bootstrap.hello.inner.created_at);
          const leaseCurrent = (): void => { const at = now(); if (at < bootstrap.qr.issuedAt || at >= bootstrap.qr.expiresAt) held('expired'); };
          durable.lease = leaseCurrent; leaseCurrent();
          // Through the same metered reader. A set-up begun on the device key has no session key: it is given up, not migrated, and never connects on the old key.
          const connection = await connectionOf(); if (connection.kind !== 'connected') return held();
          const stored = connection.client, bunkerUri = connection.bunkerUri, encodedUri = own(utf8(bunkerUri));
          if (length(encodedUri) > 8192 || !/^bunker:\/\/[0-9a-f]{64}(?:\?[^\u0000-\u0020\u007f]*)?$/.test(bunkerUri)) held();
          let metaKey = await reader.get(metaKeyName); nativeCurrent();
          if (metaKey) update({ metadataKey: 'present' });
          const pairClient = Object.freeze(clientKeyFromSecret(own(new Uint8Array(stored.secretKey))));
          const connect = ports.connectSigner; nativeCurrent();
          signer = await signerStep(() => connect.call(ports, { client: pairClient, bunkerUri, signal: control.scope.signal }));
          // Adopt the real connection before cancellation or a pubkey getter can fail.
          nativeCurrent(); leaseCurrent();
          const signerCurrent = (): void => {
            nativeCurrent(); const pubkey = signer!.pubkey; nativeCurrent(); if (pubkey !== initial.person) held('signer-mismatch');
          };
          signerCurrent(); const permission = ports.checkAllowAlways; nativeCurrent();
          await signerStep(() => permission.call(ports, signer!)); nativeCurrent(); leaseCurrent(); signerCurrent();
          const context = async (): Promise<void> => {
            nativeCurrent(); leaseCurrent();
            const fresh = await readDeviceKey(reader); if (fresh) own(fresh.secretKey); nativeCurrent();
            if (!fresh || fresh.pubkey !== device.pubkey || !equalBytes(fresh.secretKey, device.secretKey)) held();
            const boot = await reader.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); nativeCurrent();
            if (!boot || !equalBytes(boot, bootstrapBytes)) held();
            const again = await connectionOf(); if (again.kind !== 'connected' || again.bunkerUri !== bunkerUri || !equalBytes(again.client.secretKey, stored.secretKey)) held();
            const actualMeta = await reader.get(metaKeyName); nativeCurrent();
            if (metaKey ? !actualMeta || !equalBytes(actualMeta, metaKey) : actualMeta !== null) held();
            await registryCurrent(); nativeCurrent(); signerCurrent(); leaseCurrent();
          };
          const probeMethod = ports.probeStore; nativeCurrent();
          const probe = async (): Promise<'absent' | 'present'> => {
            nativeCurrent(); const result = await probeMethod.call(ports, initial.device);
            nativeCurrent(); leaseCurrent(); if (result !== 'absent' && result !== 'present') held(); return result;
          };
          // Capture mutation providers before the final independent context proof.
          const add = scope.addMetadataKey; nativeCurrent();
          const claim = ports.claimStore; nativeCurrent();
          const migrate = ports.migrateStore; nativeCurrent();
          const stage = ports.stageHello; nativeCurrent();
          await context(); const presence = await probe();
          if (!metaKey) {
            if (presence !== 'absent') held();
            const proposed = rng.bytes(32); await context(); if (await probe() !== 'absent') held('namespace-collision');
            nativeCurrent();
            await add.call(scope, proposed, () => { update({ metadataKey: 'added' }); }); nativeCurrent(); leaseCurrent();
            metaKey = await reader.get(metaKeyName); nativeCurrent(); if (!metaKey || !equalBytes(metaKey, proposed)) held();
          }
          const vault = createMetaVault(own(new Uint8Array(metaKey)), rng); resources.defer(() => vault.wipe());
          const codec = createDeviceSetupMetadata({ device, person: initial.person, vault, scope: resources, check: nativeCurrent });
          const rawMeta = async (actual: ReadView): Promise<Readonly<Record<string, string>>> => {
            const page = captureEpochConfig(await reads.read(() => actual.metaNames('', 33)), nativeCurrent); nativeCurrent();
            if (!isPlainObject(page) || page.more !== false || !Array.isArray(page.names) || page.names.length < 1 || page.names.length > 33) held();
            const names: string[] = []; let previous = '';
            // Classify the entire physical inventory before fetching any value.
            for (const name of page.names) {
              nativeCurrent(); if (typeof name !== 'string' || name.length > 256 || name <= previous
                || name !== META.schema && (!name.startsWith(DEVICE_SETUP_META_PREFIX) || !isSealedMetaName(name))) held();
              reads.charge(wireBytes(name)); names.push(name); previous = name;
            }
            const result: Record<string, string> = Object.create(null); let bytes = 0;
            for (const name of names) {
              const value = await reads.read(() => actual.meta(name)); nativeCurrent();
              if (typeof value !== 'string' || value.length > 2 * 1024 * 1024) held();
              const size = wireBytes(value); reads.charge(size); if ((bytes += size) > 2 * 1024 * 1024) held(); result[name] = value;
            }
            if (actual.nativeVersion === 1 ? Object.hasOwn(result, META.schema) : result[META.schema] !== String(actual.nativeVersion)) held();
            return Object.freeze(result);
          };
          type Image = { version: 1 | 2 | 3; meta: Readonly<Record<string, string>>; event: EventRow | null; queue: OutboxRow | null };
          const inspect = async (): Promise<Image> => {
            nativeCurrent(); const withStore = ports.withStore; nativeCurrent();
            return await withStore.call(ports, initial.device, async (actual: ReadView): Promise<Image> => {
              view = actual;
              try {
                nativeCurrent(); const version = actual.nativeVersion; if (version !== 1 && version !== 2 && version !== 3) held();
                await context(); const before = await rawMeta(actual), loaded = await loadDeviceSetupMetadata(reads, codec); nativeCurrent();
                resources.defer(() => { for (const journal of loaded.journals) for (const bytes of journal.proofs.values()) wipe(bytes); });
                if (loaded.journals.length !== 1) held();
                const pending = captureDeviceSetupTargetPending({ stored: loaded.journals[0]!, expected: { profile, reservation }, codec, check: nativeCurrent });
                checkDeviceSetupTargetPendingIndex(loaded.index, pending, codec, nativeCurrent);
                if (JSON.stringify(pending.journal) !== JSON.stringify(bootstrap.journal) || pending.hello.wire !== bootstrap.hello.wire
                  || pending.hello.innerWire !== bootstrap.hello.innerWire || loaded.index.highWater >= bootstrap.qr.expiresAt) held();
                raiseFloor(loaded.index.highWater); leaseCurrent();
                const rows = captureDeviceSetupSourceHeld(await reads.read(() => actual.readAll()), nativeCurrent, reads.charge);
                const barriers = captureDeviceSetupSourceBarriers(await reads.read(() => actual.deletedRows()), nativeCurrent);
                if (rows.parked.length || rows.blobHashes.length || barriers.length || rows.events.length > 1 || rows.outbox.length > 1) held();
                let event: EventRow | null = null, queue: OutboxRow | null = null;
                if (rows.events.length || rows.outbox.length) {
                  if (version !== 3 || rows.events.length !== 1 || rows.outbox.length !== 1) held();
                  event = rows.events[0]!; queue = rows.outbox[0]!;
                  if (event.id !== bootstrap.hello.outer.id || event.wire !== bootstrap.hello.wire || event.kind !== 1059 || event.author !== bootstrap.hello.outer.pubkey
                    || event.v !== null || event.c !== null || event.authored !== false || event.imported !== undefined && event.imported !== false
                    || !Number.isSafeInteger(event.storedAt) || event.storedAt < bootstrap.qr.issuedAt || event.storedAt >= bootstrap.qr.expiresAt
                    || queue.id !== outboxKeyOf({ type: 'event', ref: event.id }) || queue.type !== 'event' || queue.ref !== event.id
                    || queue.createdAt !== event.storedAt || Object.keys(queue.relays).length || Object.keys(queue).some(name => !['id', 'type', 'ref', 'relays', 'createdAt'].includes(name))) held();
                  raiseFloor(event.storedAt); leaseCurrent();
                }
                await context(); const after = await rawMeta(actual); nativeCurrent();
                if (JSON.stringify(before) !== JSON.stringify(after)) held();
                update({ store: 'claimed' }); return Object.freeze({ version, meta: after, event, queue });
              } finally { view = null; }
            }, nativeCurrent) as Image;
          };
          if (presence === 'absent') {
            const image = sealDeviceSetupTargetInitial({ input: { ...expected, ceremony: bootstrap.journal.ceremony, qr: bootstrap.state.qr,
              inner: bootstrap.hello.innerWire, wire: bootstrap.hello.wire, highWater: now() }, codec, check: nativeCurrent });
            await context(); if (await probe() !== 'absent') held('namespace-collision');
            nativeCurrent(); let claimedStore: Store | null = null;
            try { claimedStore = await claim.call(ports, initial.device, image.meta, () => { update({ store: 'claimed' }); }, nativeCurrent); }
            finally { await claimedStore?.close(); }
            nativeCurrent(); leaseCurrent();
          }
          let image = await inspect(); nativeCurrent();
          if (image.version !== 3) {
            // inspect() has fully retired the old native facade, but actual keys remain owned.
            await context(); nativeCurrent();
            await migrate.call(ports, initial.device, image.version, image.meta, () => { update({ migrated: true }); }, nativeCurrent);
            nativeCurrent(); leaseCurrent(); image = await inspect(); if (image.version !== 3) held();
          }
          await context(); const at = image.event?.storedAt ?? now(); leaseCurrent();
          const event: EventRow = image.event ?? Object.freeze({ id: bootstrap.hello.outer.id, wire: bootstrap.hello.wire, kind: 1059,
            author: bootstrap.hello.outer.pubkey, v: null, c: null, authored: false, storedAt: at });
          const queue: OutboxRow = image.queue ?? Object.freeze({ id: outboxKeyOf({ type: 'event', ref: event.id }), type: 'event', ref: event.id, relays: {}, createdAt: at });
          nativeCurrent();
          await stage.call(ports, initial.device, image.meta, event, queue, () => { update({ hello: 'staged' }); }, nativeCurrent);
          nativeCurrent(); leaseCurrent();
          const after = await inspect();
          if (!after.event || !after.queue || JSON.stringify(after.meta) !== JSON.stringify(image.meta)
            || JSON.stringify(after.event) !== JSON.stringify(event) || JSON.stringify(after.queue) !== JSON.stringify(queue)) held();
          await context(); nativeCurrent(); leaseCurrent();
          if (wantDialogue) {
            signerCurrent(); leaseCurrent(); const code = fromHex(bootstrap.qr.code, 16);
            try { dialogue = Object.freeze({ profile, reservation, person: initial.person, device: device.pubkey,
              source: bootstrap.qr.device, expiresAt: bootstrap.qr.expiresAt, words: deviceCheckWords(code, device.pubkey) }); }
            finally { wipe(code); }
            nativeCurrent();
          }
        } catch (error) { innerLatch(error); }
        finally {
          view = null;
          try { await signer?.close(); } catch (error) { innerLatch(error); }
          try { await reader.close(); await reads.drain(); } catch (error) { innerLatch(error); }
          resources.cancel();
          signerAuthority = null;
        }
        if (innerFailed) throw innerFailure;
      }, () => { current(); durable.lease?.(); signerAuthority?.(); });
      durable.lease?.(); current();
    });
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  try {
    if (failed) throw failure;
    current(); durable.lease?.();
    // A separate awaited handoff makes queued cleanup/release invalidation observable.
    await Promise.resolve(); current(); durable.lease?.();
    if (!durable.pending) held(); return project(durable.pending);
  } catch (error) {
    const ours = failureHeld(error, ResumeHeld);
    const reason = control.scope.signal.aborted ? 'cancelled' : ours ? ours.reason
      : error instanceof Error && ['DeviceSetupKeyCollision', 'DeviceSetupStoreCollision'].includes(error.name) ? 'namespace-collision' : keychainDidNotAnswer(error) ? 'keychain' : 'storage-error';
    return project(durable.pending ? Object.freeze({ ...durable.pending, held: reason }) : Object.freeze({ kind: 'refused', reason }));
  }
}
