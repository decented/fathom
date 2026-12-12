import { HEX32, HEX64 } from '../core/bytes';
import { isPlainObject } from '../core/facts/content';
import type { OpeningScope } from '../core/opening';
import type { Held, Locks } from '../core/ports';
import { dbName } from '../core/store/store';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../core/sync/device-setup-removal-receipt';
import { withNativeDeviceSetupRemovalImageKey } from '../platform/browser/device-setup-native-removal-image-key';
import type { StringSlots } from '../platform/browser/keystore-storage';
import { DeviceSetupRemovalImageHeld, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import type { DeviceDb } from './device-db';
import { authenticateDeviceSetupRemovalImage } from './device-setup-removal-authenticate';
import { withDeviceSetupRemovalCapture, withDiscoveredDeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { inspectInitialDeviceSetupTargetImage } from './device-setup-removal-initial';
import { withDeviceSetupRemovalMaterial } from './device-setup-removal-material';
import { DEVICE_SETUP_TARGET_BOOTSTRAP_KEY } from './device-setup-target';
import { SESSION_KEY_NAME, writerLockName } from './key-names';

export interface DeviceSetupTargetRoutePorts {
  db: Pick<DeviceDb, 'profile'>; factory: IDBFactory; strings: StringSlots; locks: Locks;
}
/** Display/routing data only. Every command must independently repeat its actual
 * phase/ownership proof under new native owners. This is never a writer grant. */
export type DeviceSetupTargetRoute = 'initial' | 'incoming' | 'installing' | 'completed';
export interface DeviceSetupTargetRoutePlan { readonly profile: string; readonly reservation: string; readonly route: DeviceSetupTargetRoute }
export class DeviceSetupTargetRouteHeld extends Error {
  constructor(readonly reason: 'invalid-context' | 'busy' | 'removing' | 'unsupported-image') { super('Device setup continuation is held: ' + reason); }
}
function held(reason: DeviceSetupTargetRouteHeld['reason']): never { throw new DeviceSetupTargetRouteHeld(reason); }
const fields = ['id', 'person', 'device', 'role', 'name', 'colour', 'lock', 'lockRequired', 'setup', 'cursor', 'published', 'createdAt', 'deviceSetup'];

/** Read-only cold routing under the actual profile, Store and original native
 * key-image owner. Uses the same protected-bootstrap, sealed-phase and whole
 * image authentication as removal, without executing any removal capability.
 * Incoming history can coexist with a pending journal; it is NEVER initial.
 * Missing/corrupt/unowned images HOLD instead of trying ordinary open or repair. */
export async function inspectDeviceSetupTargetRoute(ports: DeviceSetupTargetRoutePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupTargetRoute> {
  return (await inspectOwned(ports, profile, reservation, control, false)).route;
}
/** Cold recovery after a known completed target cleared its registry marker but
 * did not finish journal retirement. The original protected reference is only
 * discovered inside the SAME captured-image budget, then fully authenticated.
 * An unmarked image can select ONLY completed retirement, never initial resume. */
export function discoverDeviceSetupTargetRoute(ports: DeviceSetupTargetRoutePorts, profile: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupTargetRoutePlan> {
  return inspectOwned(ports, profile, null, control, true);
}
/** Whether this set-up's hello is stored now, read by the same owners and authentication as the route. A hello leaves a device only through
 * `readDeviceSetupTargetHello`, which refuses unless it is stored, and its rows are committed strict before that. False still doesn't prove the words were never confirmed:
 * rows can go after the hello did (a platform that doesn't keep the promise, or the database deleted by hand). True proves nothing either: nothing stored says whether the
 * hello went out or was answered. So nothing may take Receive or the key on either answer (02 §3). Any route past `initial` holds it. Display data only. */
export async function inspectDeviceSetupTargetHelloStored(ports: DeviceSetupTargetRoutePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<boolean> {
  let stored = true;
  await inspectOwned(ports, profile, reservation, control, false, value => { stored = value; });
  return stored;
}
async function inspectOwned(ports: DeviceSetupTargetRoutePorts, profile: string, suppliedReservation: string | null,
  control: { scope: OpeningScope; check(): void }, discover: boolean, helloStored?: (stored: boolean) => void): Promise<DeviceSetupTargetRoutePlan> {
  let reservation = suppliedReservation;
  let failed = false, failure: unknown, hold: Held | null = null, result: DeviceSetupTargetRoute | null = null;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  const current = (): void => { if (failed) throw failure; try { control.scope.check(); control.check(); control.scope.check(); } catch (error) { latch(error); throw failure; } };
  try {
    current(); if (typeof profile !== 'string' || !HEX32.test(profile) || !discover && (typeof reservation !== 'string' || !HEX32.test(reservation))) held('invalid-context');
    const db = ports.db; current(); const locks = ports.locks; current();
    const registry = async () => {
      current(); const read = db.profile; current(); const row = captureEpochConfig(await read.call(db, profile), current); current();
      const marked = isPlainObject(row) && Object.hasOwn(row, 'deviceSetup');
      const ownFields = marked ? fields : fields.filter(name => name !== 'deviceSetup');
      if (!isPlainObject(row) || Object.keys(row).length !== ownFields.length || ownFields.some(name => !Object.hasOwn(row, name))
        || row.id !== profile
        || typeof row.person !== 'string' || !HEX64.test(row.person) || typeof row.device !== 'string' || !HEX64.test(row.device) || row.person === row.device
        || row.role !== 'adult' || row.lock !== 'none' || row.lockRequired !== false || row.setup !== null || row.published !== 0
        || typeof row.name !== 'string' || !row.name.length || row.name.length > 40 || typeof row.colour !== 'string'
        || !Number.isSafeInteger(row.cursor) || (row.cursor as number) < 0 || !Number.isSafeInteger(row.createdAt) || (row.createdAt as number) < 0) held('invalid-context');
      if (marked) {
        if (typeof row.deviceSetup !== 'string') held('invalid-context');
        if (/^rm1:[0-9a-f]{32}$/.test(row.deviceSetup)) held('removing');
        if (!HEX32.test(row.deviceSetup) || reservation !== null && row.deviceSetup !== reservation) held('invalid-context');
        reservation = row.deviceSetup;
      }
      return row as typeof row & { person: string; device: string };
    };
    const first = await registry(), acquire = locks.tryHold; current(); hold = await acquire.call(locks, writerLockName(first.device)); current(); if (!hold) held('busy');
    const locked = locks.withLock; current(); await locked.call(locks, 'fathom-write-' + dbName(first.device), async () => {
      current(); const row = await registry(); if (fields.some(name => row[name] !== first[name])) held('invalid-context');
      const factory = ports.factory; current(); const strings = ports.strings; current();
      await withNativeDeviceSetupRemovalImageKey({ factory, strings, locks, profile, signal: control.scope.signal, check: current, async work(view) {
        const check = (): void => { current(); view.check(); current(); };
        const names = view.manifest.map(item => item.name); check();
        if (names.includes(DEVICE_SETUP_REMOVAL_RECEIPT_KEY)) held('removing');
        const get = strings.getItem; check(); if (get.call(strings, 'fathom-' + profile + '.deviceSetupIncarnation') !== 'v1') held('removing'); check();
        const identity = { profile, person: first.person, device: first.device };
        const expected = { ...identity, reservation: reservation! };
        let image: Awaited<ReturnType<typeof readDeviceSetupRemovalImage>> | null = null;
        try { image = await readDeviceSetupRemovalImage({ factory, device: first.device, check }); }
        catch (error) { if (!(error instanceof DeviceSetupRemovalImageHeld) || error.reason !== 'absent') throw error; check(); }
        if (!image) {
          if (!Object.hasOwn(first, 'deviceSetup') || !reservation) held('unsupported-image');
          result = await withDeviceSetupRemovalMaterial({ source: view.keys, names, expected, check, async work(material) {
            const allowed = ['device', 'signer', ...(material.names.includes(SESSION_KEY_NAME) ? [SESSION_KEY_NAME] : []), DEVICE_SETUP_TARGET_BOOTSTRAP_KEY, ...(material.metaKey ? ['meta'] : [])].sort();
            if (material.names.length !== allowed.length || material.names.some((name, index) => name !== allowed[index])) held('unsupported-image');
            material.check(); helloStored?.(false); return 'initial' as const;
          } });
        } else {
          const authenticate = async (capture: import('./device-setup-removal-capture').DeviceSetupRemovalCapture): Promise<DeviceSetupTargetRoute> => {
            if (!Object.hasOwn(first, 'deviceSetup') && capture.phase.phase !== 'completed') held('unsupported-image');
            const original = capture.material.bootstrap.state.reservation; if (reservation !== null && reservation !== original) held('invalid-context'); reservation = original;
            const phase = capture.phase.phase, stores = capture.image.stores;
            const initial = phase === 'pending' && !stores.parked!.length && !stores.deleted!.length
              && stores.events!.every(cell => (cell.value as Record<string, unknown>).id === capture.material.bootstrap.hello.outer.id);
            if (initial) { await inspectInitialDeviceSetupTargetImage(capture); capture.check(); helloStored?.(stores.events!.length > 0 || stores.outbox!.length > 0); return 'initial' as const; }
            await authenticateDeviceSetupRemovalImage(capture); capture.check();
            return phase === 'pending' ? 'incoming' as const : phase;
          };
          const captured = { image, source: view.keys, names, check, work: authenticate };
          result = reservation === null ? await withDiscoveredDeviceSetupRemovalCapture({ ...captured, expected: identity })
            : await withDeviceSetupRemovalCapture({ ...captured, expected: { ...identity, reservation } });
        }
        check(); const actual = await registry(); if (fields.some(name => actual[name] !== first[name])) held('invalid-context'); check();
      } });
    });
    current(); if (!result) held('unsupported-image');
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  current(); if (!reservation) held('invalid-context'); return Object.freeze({ profile, reservation, route: result! });
}
