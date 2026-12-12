import { sha256 } from '@noble/hashes/sha2.js';
import { HEX32, HEX64, toHex } from '../core/bytes';
import { isPlainObject } from '../core/facts/content';
import { DEVICE_SETUP_META_PREFIX } from '../core/keys/meta-seal';
import type { OpeningScope } from '../core/opening';
import { OpeningScope as ResourceScope } from '../core/opening';
import type { Held, Locks } from '../core/ports';
import { dbName, META } from '../core/store/store';
import { DeviceSetupProtectedRead } from '../core/sync/device-setup-protected-read';
import { captureDeviceSetupRemovalManifest, captureDeviceSetupRemovalReceipt, assertDeviceSetupRemovalReceipt,
  decodeDeviceSetupRemovalReceipt, encodeDeviceSetupRemovalReceipt, DEVICE_SETUP_REMOVAL_RECEIPT_KEY, type DeviceSetupRemovalReceipt } from '../core/sync/device-setup-removal-receipt';
import { DeviceSetupReads } from '../core/sync/device-setup-store';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { wireBytes } from '../core/sync/record-wrap';
import { withNativeDeviceSetupRemovalImageKey, type DeviceSetupNativeRemovalImageKeyView } from '../platform/browser/device-setup-native-removal-image-key';
import { markDeviceSetupRemovalIntent } from '../platform/browser/device-setup-removal-intent';
import type { StringSlots } from '../platform/browser/keystore-storage';
import { DeviceSetupRemovalImageHeld, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { claimAbsentDeviceSetupStore, deviceSetupAbsentStoreCommitment, readDeviceSetupRemovalShell, removeDeviceSetupStore, withDeviceSetupRemovalShell,
  type DeviceSetupAbsentRemovalShell, type DeviceSetupRemovalShell } from '../platform/idb/device-setup-removal-store';
import type { DeviceDb } from './device-db';
import { withDeviceSetupRemovalCapture, type DeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { withDeviceSetupRemovalMaterial, type DeviceSetupRemovalMaterial } from './device-setup-removal-material';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { SESSION_KEY_NAME } from './key-names';
import { authenticateDeviceSetupRemovalImage } from './device-setup-removal-authenticate';
import { writerLockName } from './key-names';
import type { ProfileRow } from './profiles';

export interface DeviceSetupInitialRemovalPorts {
  db: Pick<DeviceDb, 'profile'>; factory: IDBFactory; strings: StringSlots; locks: Locks;
}
export interface DeviceSetupInitialRemovalEffects {
  readonly intent: boolean; readonly stamp: boolean;
  readonly receipt: 'receipt-added' | 'receipt-present' | null;
  readonly store: 'removed' | 'already-removed' | null;
  readonly keys: boolean; readonly wrapping: 'removed' | 'already-removed' | null; readonly registry: boolean;
}
export class DeviceSetupInitialRemovalHeld extends Error {
  constructor(readonly cause: unknown, readonly known: DeviceSetupInitialRemovalEffects) { super('Initial device setup removal is held'); }
}
export class DeviceSetupRemovalHeld extends Error {
  constructor(readonly cause: unknown, readonly known: DeviceSetupInitialRemovalEffects) { super('Device setup removal is held'); }
}
class InvalidInitialRemoval extends Error {
  constructor(readonly reason: 'invalid-context' | 'busy' | 'unsupported-image' | 'unsupported-phase' | 'receipt-context') { super('Unsupported initial setup removal: ' + reason); }
}
function held(reason: InvalidInitialRemoval['reason']): never { throw new InvalidInitialRemoval(reason); }
const rowFields = ['id', 'person', 'device', 'role', 'name', 'colour', 'lock', 'lockRequired', 'setup', 'cursor', 'published', 'createdAt', 'deviceSetup'];
type Binding = Pick<DeviceSetupRemovalReceipt, 'profile' | 'reservation' | 'person' | 'device' | 'ceremony' | 'bootstrapSha256'>;
function binding(material: DeviceSetupRemovalMaterial): Binding {
  const bootstrap = material.bootstrap;
  return Object.freeze({ profile: bootstrap.state.profile, reservation: bootstrap.state.reservation, person: bootstrap.journal.person,
    device: material.device.pubkey, ceremony: bootstrap.journal.ceremony, bootstrapSha256: material.bootstrapSha256 });
}
function initialNames(material: DeviceSetupRemovalMaterial, present: boolean): void {
  // A target made before the signing session key has no session value, and is removed like any other.
  const expected = ['device', 'signer', ...(material.names.includes(SESSION_KEY_NAME) ? [SESSION_KEY_NAME] : []), DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, ...(present || material.metaKey !== null ? ['meta'] : [])].sort();
  if (material.names.length !== expected.length || material.names.some((name, index) => name !== expected[index])) held('unsupported-image');
}

/** Complete authentication only for the initial pending image (or its protected absent
 * origin). Fresh installing/completed and extra data/roots HOLD.
 * Original protected-receipt retries retain their exact attested Store commitment. A removal that stopped past its
 * keys has no receipt left: its retry finishes on the stamp, this reservation's marked row, the Store shell and the zero-key proof (`finish` below; spec 02 §3).
 * No ordinary opening/signer/lease, generic removal, camera route or transport activation. */
export async function removeInitialDeviceSetupTarget(ports: DeviceSetupInitialRemovalPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupInitialRemovalEffects> {
  const outcome = await removeOwned(ports, profile, reservation, control, false);
  try { outcome.check(); return outcome.known; } catch (error) { throw new DeviceSetupInitialRemovalHeld(error, outcome.known); }
}
/** The broader ownership audit is a fixed internal branch, under the SAME retained native
 * owner and exact original-receipt/absent paths. No injected permission callback, ordinary
 * session/signer/lease, generic removal, camera route or transport activation. */
export async function removeDeviceSetupTarget(ports: DeviceSetupInitialRemovalPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupInitialRemovalEffects> {
  const outcome = await removeOwned(ports, profile, reservation, control, true);
  try { outcome.check(); return outcome.known; } catch (error) { throw new DeviceSetupRemovalHeld(error, outcome.known); }
}
async function removeOwned(ports: DeviceSetupInitialRemovalPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }, whole: boolean): Promise<{ known: DeviceSetupInitialRemovalEffects; check(): void }> {
  const known = { intent: false, stamp: false, receipt: null as DeviceSetupInitialRemovalEffects['receipt'], store: null as DeviceSetupInitialRemovalEffects['store'],
    keys: false, wrapping: null as DeviceSetupInitialRemovalEffects['wrapping'], registry: false };
  let failed = false, failure: unknown, hold: Held | null = null;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => {
    if (failed) throw failure;
    try { control.scope.check(); control.check(); control.scope.check(); } catch (error) { throw latch(error); }
  };
  try {
    current(); if (typeof profile !== 'string' || profile.length !== 32 || !HEX32.test(profile)
      || typeof reservation !== 'string' || reservation.length !== 32 || !HEX32.test(reservation)) held('invalid-context');
    const db = ports.db; current(); const factory = ports.factory; current(); const strings = ports.strings; current(); const locks = ports.locks; current();
    const registry = async (): Promise<ProfileRow> => {
      const read = db.profile; current(); const raw = captureEpochConfig(await read.call(db, profile), current); current();
      if (!isPlainObject(raw) || Object.keys(raw).length !== rowFields.length || rowFields.some(name => !Object.hasOwn(raw, name))
        || raw.id !== profile || raw.deviceSetup !== reservation && raw.deviceSetup !== 'rm1:' + reservation
        || typeof raw.person !== 'string' || raw.person.length !== 64 || !HEX64.test(raw.person)
        || typeof raw.device !== 'string' || raw.device.length !== 64 || !HEX64.test(raw.device) || raw.device === raw.person
        || raw.role !== 'adult' || raw.setup !== null || raw.lock !== 'none' || raw.lockRequired !== false || raw.published !== 0
        || typeof raw.name !== 'string' || !raw.name.length || raw.name.length > 40 || typeof raw.colour !== 'string'
        || !Number.isSafeInteger(raw.cursor) || (raw.cursor as number) < 0 || !Number.isSafeInteger(raw.createdAt) || (raw.createdAt as number) < 0) held('invalid-context');
      return raw as unknown as ProfileRow;
    };
    const first = await registry(), acquire = locks.tryHold; current(); hold = await acquire.call(locks, writerLockName(first.device)); current(); if (!hold) held('busy');
    const locked = locks.withLock; current();
    await locked.call(locks, 'fathom-write-' + dbName(first.device), async () => {
      current(); const row = await registry();
      if (rowFields.some(name => name !== 'deviceSetup' && (row as unknown as Record<string, unknown>)[name] !== (first as unknown as Record<string, unknown>)[name])) held('invalid-context');
      const original = Object.freeze({ ...row, deviceSetup: reservation }), marked = Object.freeze({ ...row, deviceSetup: 'rm1:' + reservation });
      await withNativeDeviceSetupRemovalImageKey({ factory, profile, strings, locks, signal: control.scope.signal, check: current, async finish(view) {
        // Committed already and past its keys. All of this must hold before anything further is done; the zero-key proof comes before the first change, and retire compares the whole row.
        const check = (): void => { current(); view.check(); current(); };
        check(); const get = strings.getItem; check(); const stamp = get.call(strings, 'fathom-' + profile + '.deviceSetupIncarnation'); check();
        if (stamp !== 'removing-v1' || row.deviceSetup !== 'rm1:' + reservation) held('receipt-context');
        known.stamp = true;
        await markDeviceSetupRemovalIntent({ factory, expected: original, requireMarked: true, check, marked() { known.intent = true; } }); check();
        const shell = await readDeviceSetupRemovalShell({ factory, expected: { profile, reservation, person: row.person, device: row.device }, check }); check();
        known.store = 'already-removed';
        await withDeviceSetupRemovalShell({ factory, shell, check, async work(store) {
          await view.withErasedKeys({ shell, store, async work(zero) {
            known.keys = true;
            await view.removeWrapping({ store, zero, known(status) { known.wrapping = status; } });
            await view.retireRegistry({ expected: marked, store, zero, known() { known.registry = true; } });
          } });
        } });
      }, async work(view) {
        const check = (): void => { current(); view.check(); current(); };
        check(); const manifest = captureDeviceSetupRemovalManifest(view.manifest.filter(item => item.name !== DEVICE_SETUP_REMOVAL_RECEIPT_KEY), check);
        const existing = view.manifest.find(item => item.name === DEVICE_SETUP_REMOVAL_RECEIPT_KEY), names = view.manifest.map(item => item.name);
        const get = strings.getItem; check(); const stamp = get.call(strings, 'fathom-' + profile + '.deviceSetupIncarnation'); check();
        if (existing && (row.deviceSetup !== 'rm1:' + reservation || stamp !== 'removing-v1') || stamp === 'removing-v1' && row.deviceSetup !== 'rm1:' + reservation) held('receipt-context');
        const expected = { profile, reservation, person: row.person, device: row.device };
        let receipt: DeviceSetupRemovalReceipt, receiptSha256: string;
        if (existing) {
          receipt = await readMaterial(view, names, expected, check, latch, async material => {
            const bytes = await material.keys.get(DEVICE_SETUP_REMOVAL_RECEIPT_KEY); material.check(); if (!bytes) held('receipt-context');
            const actual = decodeDeviceSetupRemovalReceipt(bytes, check);
            const independent = captureDeviceSetupRemovalReceipt({ v: 1, purpose: 'same-person-adult-device-setup-removal', ...binding(material),
              keyManifestSha256: manifest.sha256, rawIdentitySha256: view.rawIdentitySha256, store: actual.store }, check);
            assertDeviceSetupRemovalReceipt(actual, independent, check); return independent;
          });
          receiptSha256 = existing.cipherSha256; known.stamp = true;
        } else {
          let image: Awaited<ReturnType<typeof readDeviceSetupRemovalImage>> | null = null;
          try { image = await readDeviceSetupRemovalImage({ factory, device: row.device, check }); }
          catch (error) { if (!(error instanceof DeviceSetupRemovalImageHeld) || error.reason !== 'absent') throw error; check(); }
          const authenticated = image ? await withDeviceSetupRemovalCapture({ image, source: view.keys, names, expected, check, async work(capture) {
            const stores = capture.image.stores, originalHello = capture.material.bootstrap.hello.outer.id;
            if (whole && (capture.phase.phase !== 'pending' || stores.parked!.length || stores.deleted!.length
              || stores.events!.some(cell => (cell.value as Record<string, unknown>).id !== originalHello))) {
              await authenticateDeviceSetupRemovalImage(capture);
            } else {
              await auditInitial(capture);
            }
            return { ...binding(capture.material), store: { origin: 'present' as const, nativeVersion: capture.image.nativeVersion, imageSha256: capture.imageSha256 } };
          } }) : await readMaterial(view, names, expected, check, latch, async material => {
            initialNames(material, false); return { ...binding(material), store: { origin: 'absent' as const, commitment: deviceSetupAbsentStoreCommitment(row.device) } };
          });
          // All authentication plaintext/readers are retired before the first mutation.
          receipt = captureDeviceSetupRemovalReceipt({ v: 1, purpose: 'same-person-adult-device-setup-removal', ...authenticated,
            keyManifestSha256: manifest.sha256, rawIdentitySha256: view.rawIdentitySha256 }, check);
          receiptSha256 = '';
        }
        check(); await markDeviceSetupRemovalIntent({ factory, expected: original, ...(existing ? { requireMarked: true as const } : {}), check, marked() { known.intent = true; } });
        check();
        if (existing) known.stamp = true;
        else view.beginRemoving({ known() { known.stamp = true; } });
        if (!existing) {
          const plain = encodeDeviceSetupRemovalReceipt(receipt, check); let cipher: Uint8Array | null = null;
          try { cipher = await view.sealReceipt(plain); receiptSha256 = toHex(sha256(cipher)); }
          finally { Uint8Array.prototype.fill.call(plain, 0); if (cipher) Uint8Array.prototype.fill.call(cipher, 0); }
        }
        check(); await view.persistReceipt({ known(status) { known.receipt = status; } });
        await view.readBackReceipt(receipt); check();
        const common = { version: 1 as const, profile, reservation, person: row.person, device: row.device, bootstrapSha256: receipt.bootstrapSha256,
          keyManifestSha256: receipt.keyManifestSha256, receiptSha256 };
        const shell: DeviceSetupRemovalShell | DeviceSetupAbsentRemovalShell = receipt.store.origin === 'present'
          ? { ...common, purpose: 'fathom-device-setup-removal', nativeVersion: receipt.store.nativeVersion, imageSha256: receipt.store.imageSha256 }
          : { ...common, purpose: 'fathom-device-setup-removal-absent', nativeVersion: 0, imageSha256: receipt.store.commitment };
        if (shell.purpose === 'fathom-device-setup-removal') await removeDeviceSetupStore({ factory, shell, check, known(status) { known.store = status; } });
        else await claimAbsentDeviceSetupStore({ factory, shell, check, known(status) { known.store = status; } });
        check(); await withDeviceSetupRemovalShell({ factory, shell, check, async work(store) {
          await view.eraseKeys({ store, known() { known.keys = true; } });
          await view.withErasedKeys({ store, async work(zero) {
            await view.removeWrapping({ store, zero, known(status) { known.wrapping = status; } });
            await view.retireRegistry({ expected: marked, store, zero, known() { known.registry = true; } });
          } });
        } });
      } });
    });
    current(); if (!known.registry) held('invalid-context');
  } catch (error) { latch(error); }
  finally {
    if (hold) { try { const release = hold.release; await release.call(hold); } catch (error) { latch(error); } }
  }
  try { current(); } catch (error) { latch(error); }
  if (failed) throw (whole ? new DeviceSetupRemovalHeld(failure, Object.freeze({ ...known })) : new DeviceSetupInitialRemovalHeld(failure, Object.freeze({ ...known })));
  return { known: Object.freeze({ ...known }), check: current };
}

async function readMaterial<T>(view: DeviceSetupNativeRemovalImageKeyView, names: readonly string[], expected: Parameters<typeof withDeviceSetupRemovalMaterial>[0]['expected'],
  check: () => void, latch: (error: unknown) => unknown, work: (material: DeviceSetupRemovalMaterial) => Promise<T>): Promise<T> {
  const scope = new ResourceScope(), reads = new DeviceSetupReads({ async meta() { return held('unsupported-image'); }, async metaNames() { return held('unsupported-image'); } }, scope, check);
  const reader = new DeviceSetupProtectedRead({ source: view.keys, reads, scope, check }); let value!: T;
  try { value = await withDeviceSetupRemovalMaterial({ source: reader, names, expected, check, work }); check(); }
  catch (error) { throw latch(error); }
  finally {
    try { await reader.close(); } catch (error) { latch(error); }
    try { await reads.drain(); } catch (error) { latch(error); }
    try { scope.cancel(); } catch (error) { latch(error); }
  }
  check(); return value;
}

async function auditInitial(capture: DeviceSetupRemovalCapture): Promise<void> {
  capture.check(); if (capture.phase.phase !== 'pending') held('unsupported-phase'); initialNames(capture.material, true);
  const image = capture.image, stores = image.stores, events = stores.events!, queues = stores.outbox!;
  for (const name of ['parked', 'deleted', 'blobs', 'blob-meta', 'drafts']) if ((stores[name]?.length ?? 0) !== 0) held('unsupported-image');
  if (events.length > 1 || queues.length !== events.length) held('unsupported-image');
  for (const cell of stores.meta!) {
    capture.check(); if ((cell.key as string).startsWith(DEVICE_SETUP_META_PREFIX)) continue;
    await capture.visit(); if (cell.key !== META.schema || image.nativeVersion === 1 || cell.value !== String(image.nativeVersion)) held('unsupported-image');
  }
  if (image.nativeVersion === 3) {
    if (stores['fact-meta']!.length !== 1) held('unsupported-image');
    await capture.visit(); const state = stores['fact-meta']![0]!;
    if (!Array.isArray(state.key) || state.key[0] !== 'state' || state.key[1] !== 'revision'
      || !isPlainObject(state.value) || state.value.source !== 'state' || state.value.id !== 'revision' || state.value.value !== events.length) held('unsupported-image');
  }
  if (events.length) {
    await capture.visit(); const event = events[0]!.value as Record<string, unknown>, hello = capture.phase.pending.hello;
    capture.charge(wireBytes(event.wire as string));
    if (event.id !== hello.outer.id || event.wire !== hello.wire || event.kind !== 1059 || event.author !== hello.outer.pubkey
      || event.v !== null || event.c !== null || event.authored !== false || Object.hasOwn(event, 'imported') && event.imported !== false
      || !Number.isSafeInteger(event.storedAt) || (event.storedAt as number) < 0) held('unsupported-image');
    await capture.visit(); const queue = queues[0]!.value as Record<string, unknown>;
    if (Object.keys(queue).length !== 5 || queue.id !== 'event:' + hello.outer.id || queue.type !== 'event' || queue.ref !== hello.outer.id
      || queue.createdAt !== event.storedAt || !isPlainObject(queue.relays) || Object.keys(queue.relays).length !== 0) held('unsupported-image');
  }
  capture.check();
}

/** Read-only initial-image audit shared by cold routing. The branded capture and
 * all actual native/key owners must remain live for this entire call. No image,
 * marker or successful return supplies removal or continuation authority. */
export function inspectInitialDeviceSetupTargetImage(capture: DeviceSetupRemovalCapture): Promise<void> {
  return auditInitial(capture);
}
