import { PALETTE } from '../core/family/record';
import { equalBytes, fromHex, HEX64, toHex, utf8 } from '../core/bytes';
import { type ClientKey, clientKeyFromSecret, newDeviceKey, type DeviceKey } from '../core/events/fact-event';
import { wireJson } from '../core/events/wire';
import { createMetaVault, metaKeyName } from '../core/keys/meta-seal';
import { OpeningScope } from '../core/opening';
import type { Clock, IdentitySigner, KeyStore, Locks, Rng } from '../core/ports';
import { dbName, outboxKeyOf, type Store } from '../core/store/store';
import { createDeviceSetupMetadata } from '../core/sync/device-setup-metadata';
import { buildDeviceSetupHello } from '../core/sync/device-setup-message';
import { deviceCheckWords } from '../core/sync/device-check-words';
import { parseDeviceSetupQr } from '../core/sync/device-setup-qr';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld } from '../core/sync/device-setup-source-held';
import { DeviceSetupReads, loadDeviceSetupMetadata } from '../core/sync/device-setup-store';
import { captureDeviceSetupTargetPending, checkDeviceSetupTargetPendingIndex, sealDeviceSetupTargetInitial } from '../core/sync/device-setup-target-pending';
import type { DeviceDb, ProfileInsert } from './device-db';
import { assertDeviceSetupProfileAdmission } from './device-db-profile-policy';
import { failureHeld, keychainDidNotAnswer } from '../core/sync/device-setup-failure';
import { DEVICE_KEY_NAME, readDeviceKey, readSessionKey, SIGNER_KEY_NAME, startSessionPairing, writerLockName } from './key-names';

/** Target-specific capability; ordinary runtime/child ports receive no strict-create method. */
export interface DeviceSetupTargetKeyScope extends KeyStore { preserve(): void }
export interface DeviceSetupTargetKeyStore {
  withFreshDeviceSetupKey<T>(key: Uint8Array, work: (scope: DeviceSetupTargetKeyScope) => Promise<T>, check: () => void): Promise<T>;
}
export interface DeviceSetupTargetSigner { signer: IdentitySigner & { close(): Promise<void> | void }; bunkerUri: string }
export interface DeviceSetupTargetPorts {
  db: DeviceDb; locks: Locks; rng: Rng; clock: Clock;
  keyStoreFor(profile: string): DeviceSetupTargetKeyStore;
  probeStore(device: string): Promise<'absent' | 'present'>;
  /** Must claim only an absent native namespace, atomically seed this whole validated image,
   * call claimed synchronously on actual native success, and migrate only that owned DB.
   * check follows positive handle ownership and precedes any new migration dispatch. */
  claimStore(device: string, meta: Readonly<Record<string, string>>, claimed: () => void, check: () => void): Promise<Store>;
  pairSigner(args: { client: ClientKey; onUri(uri: string): void; signal: AbortSignal }): Promise<DeviceSetupTargetSigner>;
  checkAllowAlways(signer: IdentitySigner): Promise<void>;
}
export type DeviceSetupTargetInitReason = 'cancelled' | 'expired' | 'clock-rollback' | 'busy' | 'invalid-qr' | 'namespace-collision'
  | 'signer-unavailable' | 'signer-mismatch' | 'profile-changed' | 'invalid-local-state' | 'storage-error'
  /** The desktop app's keychain did not answer (02 §3, 14 §5): unlocking it and trying again can help. */
  | 'keychain';
export interface KnownDeviceSetupTargetPending {
  readonly kind: 'pending'; readonly profile: string; readonly reservation: string;
  readonly store: 'unclaimed' | 'claimed'; readonly hello: 'unstaged' | 'staged'; readonly held: DeviceSetupTargetInitReason | null;
}
export type DeviceSetupTargetInitResult = KnownDeviceSetupTargetPending | { readonly kind: 'refused'; readonly reason: DeviceSetupTargetInitReason };
class TargetInitHeld extends Error { constructor(readonly reason: DeviceSetupTargetInitReason) { super(reason); } }
function held(reason: DeviceSetupTargetInitReason): never { throw new TargetInitHeld(reason); }
/** A step that waits on Signet, so a failure says that rather than the catch-all. A reason of its own (the lease, from `onUri`) stays. */
async function signerStep<T>(work: () => Promise<T>): Promise<T> { try { return await work(); } catch (error) { if (error instanceof TargetInitHeld) throw error; return held('signer-unavailable'); } }
const wipe = (value: Uint8Array): void => { Uint8Array.prototype.fill.call(value, 0); };
const byteLength = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
export const DEVICE_SETUP_TARGET_BOOTSTRAP_KEY = 'device-setup:bootstrap';

/** Display-only context, derived by the owned kernel; never binding/root/readiness authority. */
export interface DeviceSetupTargetDialogue {
  readonly profile: string; readonly reservation: string; readonly person: string; readonly device: string;
  readonly source: string; readonly expiresAt: number; readonly words: readonly [string, string, string, string];
}
export interface DeviceSetupTargetDialogueResult<Result = DeviceSetupTargetInitResult> {
  readonly result: Result; readonly dialogue: DeviceSetupTargetDialogue | null;
}
type TargetInitControl = { scope: OpeningScope; check(): void; onUri(uri: string): void };
type TargetInitDurable = { pending: KnownDeviceSetupTargetPending | null; lease: (() => void) | null;
  wantDialogue: boolean; dialogue: DeviceSetupTargetDialogue | null };

/** Existing metadata-only API. Every actual provider/cleanup remains owned. */
export function initializeDeviceSetupTarget(ports: DeviceSetupTargetPorts, qrWire: string, control: TargetInitControl): Promise<DeviceSetupTargetInitResult> {
  return initializeTarget(ports, qrWire, control, false);
}
/** Private UI projection. Words are exposed only after the same strict kernel,
 * actual staged hello and physical cleanup succeed while the code stays live. */
export function initializeDeviceSetupTargetDialogue(ports: DeviceSetupTargetPorts, qrWire: string, control: TargetInitControl): Promise<DeviceSetupTargetDialogueResult> {
  return initializeTarget(ports, qrWire, control, true);
}
function initializeTarget(ports: DeviceSetupTargetPorts, qrWire: string, control: TargetInitControl, dialogue: false): Promise<DeviceSetupTargetInitResult>;
function initializeTarget(ports: DeviceSetupTargetPorts, qrWire: string, control: TargetInitControl, dialogue: true): Promise<DeviceSetupTargetDialogueResult>;
function initializeTarget(ports: DeviceSetupTargetPorts, qrWire: string, control: TargetInitControl, wantDialogue: boolean): Promise<DeviceSetupTargetInitResult | DeviceSetupTargetDialogueResult> {
  const durable: TargetInitDurable = { pending: null, lease: null, wantDialogue, dialogue: null };
  const project = (result: DeviceSetupTargetInitResult): DeviceSetupTargetInitResult | DeviceSetupTargetDialogueResult => wantDialogue
    ? Object.freeze({ result, dialogue: result.kind === 'pending' && result.held === null ? durable.dialogue : null }) : result;
  const failed = (error: unknown): DeviceSetupTargetInitResult | DeviceSetupTargetDialogueResult => {
    const ours = failureHeld(error, TargetInitHeld);
    const reason = control.scope.signal.aborted ? 'cancelled' : ours ? ours.reason
      // The registry's refusal of the reservation (a same-person profile or set-up that arrived while the person approved in the signer) is the collision too (02 §3).
      : error instanceof Error && ['DeviceSetupKeyCollision', 'DeviceSetupStoreCollision', 'DeviceSetupProfileConflict'].includes(error.name) ? 'namespace-collision' : keychainDidNotAnswer(error) ? 'keychain' : 'storage-error';
    return project(durable.pending ? Object.freeze({ ...durable.pending, held: reason }) : { kind: 'refused', reason });
  };
  return initializeOwned(ports, qrWire, control, durable).then(result => {
    try { control.scope.check(); control.check(); control.scope.check(); durable.lease?.(); return project(result); }
    catch (error) { return failed(error); }
  }, failed);
}
async function initializeOwned(ports: DeviceSetupTargetPorts, qrWire: string, control: {
  scope: OpeningScope; check(): void; onUri(uri: string): void;
}, durable: TargetInitDurable): Promise<DeviceSetupTargetInitResult> {
  const resources = new OpeningScope();
  const profileHold: { value: Awaited<ReturnType<Locks['tryHold']>> } = { value: null };
  let lastTime: number | null = null, draws = 0;
  const current = (): void => { control.scope.check(); control.check(); control.scope.check(); };
  const own = (bytes: Uint8Array): Uint8Array => { resources.defer(() => wipe(bytes)); return bytes; };
  const now = (): number => {
    current(); const clock = ports.clock, method = clock.nowSeconds; current(); const value = method.call(clock); current();
    if (!Number.isSafeInteger(value) || value < 0) held('invalid-local-state');
    if (lastTime !== null && value < lastTime) held('clock-rollback'); lastTime = value; return value;
  };
  const rng: Rng = { bytes(size) {
    current(); if (![4, 12, 16, 32].includes(size) || ++draws > 8192) held('invalid-local-state');
    const source = ports.rng, method = source.bytes; current(); let raw: unknown = null;
    try {
      raw = method.call(source, size); current();
      if (!(raw instanceof Uint8Array) || byteLength(raw) !== size) held('invalid-local-state');
      const copy = own(new Uint8Array(size)); Uint8Array.prototype.set.call(copy, raw); current(); return copy;
    } finally { if (raw instanceof Uint8Array) wipe(raw); }
  } };
  const run = async (): Promise<DeviceSetupTargetInitResult> => {
    current(); let qr: ReturnType<typeof parseDeviceSetupQr>;
    try { qr = parseDeviceSetupQr(qrWire); } catch { return { kind: 'refused', reason: 'invalid-qr' }; }
    const leaseCurrent = (): void => { const at = now(); if (at < qr.issuedAt || at >= qr.expiresAt) held('expired'); };
    durable.lease = leaseCurrent;
    leaseCurrent();
    const profile = toHex(rng.bytes(16)), reservation = toHex(rng.bytes(16)), ceremony = toHex(rng.bytes(16));
    const generated = newDeviceKey(rng), device: DeviceKey = Object.freeze({ pubkey: generated.pubkey, secretKey: generated.secretKey });
    if ([qr.device, qr.person, qr.manager].includes(device.pubkey)) held('invalid-local-state');
    const row: ProfileInsert = Object.freeze({ id: profile, person: qr.person, device: device.pubkey, role: 'adult', name: qr.person.slice(0, 8),
      colour: PALETTE[0], lock: 'none', lockRequired: false, setup: null, createdAt: now() });
    const locks = ports.locks, hold = locks.tryHold; current(); profileHold.value = await hold.call(locks, writerLockName(device.pubkey));
    if (!profileHold.value) held('busy'); current();
    const locked = locks.withLock; current();
    return await locked.call(locks, 'fathom-write-' + dbName(device.pubkey), async (): Promise<DeviceSetupTargetInitResult> => {
      leaseCurrent();
      const db = ports.db, profiles = db.profiles; current(); const existing = await profiles.call(db); leaseCurrent();
      if (existing.some(value => value.id === profile)) held('namespace-collision');
      try { assertDeviceSetupProfileAdmission(existing, row, true); } catch { held('namespace-collision'); }
      const probe = ports.probeStore; current(); if (await probe.call(ports, device.pubkey) !== 'absent') held('namespace-collision'); leaseCurrent();
      const keyStoreFor = ports.keyStoreFor; current(); const keys = keyStoreFor.call(ports, profile); current();
      const create = keys.withFreshDeviceSetupKey; current();
      await create.call(keys, rng.bytes(32), async scope => {
        let signer: DeviceSetupTargetSigner['signer'] | null = null, store: Store | null = null;
        let failed = false, failure: unknown;
        const registryCurrent = async (): Promise<void> => {
          current(); const read = db.profile; current(); const actual = await read.call(db, profile); leaseCurrent();
          if (!actual || actual.id !== profile || actual.person !== qr.person || actual.device !== device.pubkey
            || !Object.hasOwn(actual, 'deviceSetup') || actual.deviceSetup !== reservation) held('profile-changed');
        };
        try {
          leaseCurrent(); const encodedDevice = own(utf8(toHex(device.secretKey))); await scope.put(DEVICE_KEY_NAME, encodedDevice); leaseCurrent();
          const readBack = await readDeviceKey(scope); if (readBack) own(readBack.secretKey); leaseCurrent();
          if (!readBack || readBack.pubkey !== device.pubkey || !equalBytes(readBack.secretKey, device.secretKey)) held('invalid-local-state');
          // spec 01 §2: the session key, not the device key, is the client key; in the KeyStore before pairing, like the device key.
          const session = await startSessionPairing(scope, rng); own(session.secretKey); leaseCurrent();
          const sessionRead = await readSessionKey(scope); if (sessionRead) own(sessionRead.secretKey); leaseCurrent();
          if (!sessionRead || sessionRead.pubkey !== session.pubkey || sessionRead.pubkey === device.pubkey || !equalBytes(sessionRead.secretKey, session.secretKey)) held('invalid-local-state');
          const pairSecret = own(new Uint8Array(32)); Uint8Array.prototype.set.call(pairSecret, session.secretKey);
          const pair = ports.pairSigner; current();
          const paired = await signerStep(() => pair.call(ports, { client: Object.freeze(clientKeyFromSecret(pairSecret)), signal: control.scope.signal,
            onUri(uri) { leaseCurrent(); control.onUri(uri); leaseCurrent(); } }));
          // Adopt the actual connection before any guard, including a getter-triggered cancellation.
          signer = paired.signer;
          leaseCurrent();
          const signerCurrent = (): void => { current(); const pubkey = signer!.pubkey; current(); if (pubkey !== qr.person || !HEX64.test(pubkey)) held('signer-mismatch'); };
          signerCurrent();
          const bunkerUri = paired.bunkerUri; leaseCurrent();
          if (typeof bunkerUri !== 'string' || bunkerUri.length < 1 || bunkerUri.length > 8192) held('invalid-local-state');
          await scope.put(SIGNER_KEY_NAME, own(utf8(bunkerUri))); leaseCurrent(); signerCurrent();
          const permission = ports.checkAllowAlways; current(); await signerStep(() => permission.call(ports, signer!)); leaseCurrent(); signerCurrent();
          const hello = buildDeviceSetupHello({ device, recipient: qr.device, code: qr.code, rng, clock: { nowSeconds: now }, scope: resources, check: current }); leaseCurrent();
          const bootstrap = own(utf8(JSON.stringify({ v: 1, purpose: 'same-person-adult-device-setup-target-bootstrap', profile, reservation,
            person: qr.person, device: device.pubkey, ceremony, qr: qrWire, inner: wireJson(hello.inner), wire: hello.wire })));
          await scope.put(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, bootstrap); leaseCurrent();
          const bootRead = await scope.get(DEVICE_SETUP_TARGET_BOOTSTRAP_KEY); leaseCurrent();
          if (!bootRead || !equalBytes(bootRead, bootstrap)) held('invalid-local-state');
          const preserve = scope.preserve; leaseCurrent();
          const reserve = db.reserveDeviceSetupProfile; leaseCurrent(); signerCurrent();
          // Exact physical success is authoritative before every guard, observer or next await.
          await reserve.call(db, row, reservation); preserve.call(scope);
          durable.pending = Object.freeze({ kind: 'pending', profile, reservation, store: 'unclaimed', hello: 'unstaged', held: null });
          await registryCurrent(); signerCurrent();
          const metaKey = rng.bytes(32); await scope.put(metaKeyName, metaKey); leaseCurrent();
          const metaRead = await scope.get(metaKeyName); leaseCurrent();
          if (!metaRead || byteLength(metaRead) !== 32 || !equalBytes(metaRead, metaKey)) held('invalid-local-state');
          const vaultKey = own(new Uint8Array(32)); Uint8Array.prototype.set.call(vaultKey, metaRead);
          const vault = createMetaVault(vaultKey, rng); resources.defer(() => vault.wipe());
          const codec = createDeviceSetupMetadata({ device, person: qr.person, vault, scope: resources, check: current });
          const image = sealDeviceSetupTargetInitial({ input: { profile, reservation, person: qr.person, device: device.pubkey, ceremony,
            qr: qrWire, inner: wireJson(hello.inner), wire: hello.wire, highWater: now() }, codec, check: current });
          await registryCurrent(); signerCurrent();
          const claim = ports.claimStore; leaseCurrent();
          store = await claim.call(ports, device.pubkey, image.meta, () => {
            durable.pending = Object.freeze({ ...durable.pending!, store: 'claimed' });
          }, leaseCurrent); current();
          const reads = new DeviceSetupReads(store, control.scope, current);
          try {
            const commit = store.commit, readAll = store.readAll, deletedRows = store.deletedRows; current();
            await registryCurrent(); signerCurrent(); const at = now(); leaseCurrent();
            // The complete namespace and empty Store view follow the final external callbacks.
            const loaded = await loadDeviceSetupMetadata(reads, codec); current();
            if (loaded.journals.length !== 1) held('invalid-local-state');
            const pending = captureDeviceSetupTargetPending({ stored: loaded.journals[0]!, expected: { profile, reservation }, codec, check: current });
            checkDeviceSetupTargetPendingIndex(loaded.index, pending, codec, current);
            if (pending.hello.wire !== hello.wire || pending.hello.inner.id !== hello.inner.id) held('invalid-local-state');
            if (JSON.stringify(loaded.index) !== JSON.stringify(image.index) || JSON.stringify(pending.journal) !== JSON.stringify(image.pending.journal)) held('invalid-local-state');
            const rows = captureDeviceSetupSourceHeld(await reads.read(() => readAll.call(store!)), current, reads.charge);
            const barriers = captureDeviceSetupSourceBarriers(await reads.read(() => deletedRows.call(store!)), current);
            if (rows.events.length || rows.parked.length || rows.outbox.length || rows.blobHashes.length || barriers.length) held('invalid-local-state');
            // Already signed in-lease ciphertext may persist after slow final reads. The final
            // post-drain lease check reports expired; this blocked row grants no delivery authority.
            current(); await commit.call(store, {
              events: { put: [{ id: hello.event.id, wire: hello.wire, kind: 1059, author: hello.event.pubkey, v: null, c: null, authored: false, storedAt: at }] },
              outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: hello.event.id }), type: 'event', ref: hello.event.id, relays: {}, createdAt: at }] },
              meta: { ...image.meta },
            }, { durability: 'strict' }); // Words, and then the hello, follow this: a power cut must not lose rows the other device may have answered.
            durable.pending = Object.freeze({ ...durable.pending!, hello: 'staged' }); current();
            if (durable.wantDialogue) {
              signerCurrent(); leaseCurrent(); const code = fromHex(qr.code, 16);
              try { durable.dialogue = Object.freeze({ profile, reservation, person: qr.person, device: device.pubkey,
                source: qr.device, expiresAt: qr.expiresAt, words: deviceCheckWords(code, device.pubkey) }); }
              finally { wipe(code); }
              current();
            }
          } finally { await reads.drain(); }
        } catch (error) { failed = true; failure = error; }
        finally {
          // Both actual cleanup promises settle while native/key ownership is still retained.
          const cleanup = await Promise.allSettled([
            Promise.resolve().then(() => store?.close()), Promise.resolve().then(() => signer?.close()),
          ]);
          const failures = cleanup.filter(value => value.status === 'rejected');
          if (!failed && failures.length) { failed = true; failure = new AggregateError(failures.map(value => value.reason), 'Target initialization cleanup failed'); }
        }
        if (failed) throw failure;
      }, current);
      leaseCurrent(); return durable.pending!;
    }) as DeviceSetupTargetInitResult;
  };
  let failed = false, failure: unknown, result!: DeviceSetupTargetInitResult;
  try { result = await run(); } catch (error) { failed = true; failure = error; }
  finally {
    resources.cancel();
    try { await profileHold.value?.release(); } catch (error) { if (!failed) { failed = true; failure = error; } }
  }
  if (failed) throw failure; durable.lease?.(); return result;
}
