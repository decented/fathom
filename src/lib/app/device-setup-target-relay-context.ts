import { HEX32, HEX64 } from '../core/bytes';
import type { DeviceKey } from '../core/events/fact-event';
import { isPlainObject } from '../core/facts/content';
import type { OpeningScope } from '../core/opening';
import type { Held } from '../core/ports';
import { dbName } from '../core/store/store';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../core/sync/device-setup-removal-receipt';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { withNativeDeviceSetupRemovalImageKey } from '../platform/browser/device-setup-native-removal-image-key';
import { readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { withDeviceSetupRemovalCapture } from './device-setup-removal-capture';
import type { DeviceSetupTargetRoutePorts } from './device-setup-target-route';
import { writerLockName } from './key-names';

/** What a pending new device needs for its own relay traffic during camera set-up (spec 02 §3, 05 §6; M4 task 6): its device key (an owned copy the caller
 * wipes), the source device and the relays its scanned QR names. */
export interface DeviceSetupTargetRelayContext {
  readonly device: DeviceKey; readonly source: string; readonly relays: readonly string[];
}
export class DeviceSetupTargetRelayContextHeld extends Error {
  constructor(readonly reason: 'invalid-context' | 'busy' | 'removing' | 'unsupported-phase') { super('Device setup relay context: ' + reason); }
}
function held(reason: DeviceSetupTargetRelayContextHeld['reason']): never { throw new DeviceSetupTargetRelayContextHeld(reason); }
const fields = ['id', 'person', 'device', 'role', 'name', 'colour', 'lock', 'lockRequired', 'setup', 'cursor', 'published', 'createdAt', 'deviceSetup'];

/**
 * Reads the pending target's device key, source device and QR relays under the same native profile, Store and key owners as the hello read, then releases
 * them before any relay I/O. The key copy is the caller's to wipe; it signs only the new device's own relay AUTH and opens only wraps addressed to it.
 * No writes, no signer, no readiness or install authority.
 */
export async function readDeviceSetupTargetRelayContext(ports: DeviceSetupTargetRoutePorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<DeviceSetupTargetRelayContext> {
  let failed = false, failure: unknown, hold: Held | null = null, result: DeviceSetupTargetRelayContext | null = null;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  const check = (): void => { if (failed) throw failure; try { control.scope.check(); control.check(); control.scope.check(); } catch (error) { latch(error); throw failure; } };
  try {
    check(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) held('invalid-context');
    const db = ports.db; check(); const locks = ports.locks; check();
    const registry = async () => {
      const read = db.profile; check(); const row = captureEpochConfig(await read.call(db, profile), check); check();
      if (!isPlainObject(row) || Object.keys(row).length !== fields.length || fields.some(name => !Object.hasOwn(row, name))
        || row.id !== profile || row.deviceSetup !== reservation || typeof row.person !== 'string' || !HEX64.test(row.person)
        || typeof row.device !== 'string' || !HEX64.test(row.device) || row.person === row.device || row.role !== 'adult') held('invalid-context');
      return row as typeof row & { person: string; device: string };
    };
    const first = await registry(), acquire = locks.tryHold; check(); hold = await acquire.call(locks, writerLockName(first.device)); check(); if (!hold) held('busy');
    const locked = locks.withLock; check(); await locked.call(locks, 'fathom-write-' + dbName(first.device), async () => {
      check(); const row = await registry(); if (fields.some(name => row[name] !== first[name])) held('invalid-context');
      const factory = ports.factory; check(); const strings = ports.strings; check();
      await withNativeDeviceSetupRemovalImageKey({ factory, strings, locks, profile, signal: control.scope.signal, check, async work(view) {
        const current = (): void => { check(); view.check(); check(); };
        const names = view.manifest.map(item => item.name); current(); if (names.includes(DEVICE_SETUP_REMOVAL_RECEIPT_KEY)) held('removing');
        const get = strings.getItem; current(); if (get.call(strings, 'fathom-' + profile + '.deviceSetupIncarnation') !== 'v1') held('removing'); current();
        const image = await readDeviceSetupRemovalImage({ factory, device: first.device, check: current }); current();
        await withDeviceSetupRemovalCapture({ image, source: view.keys, names,
          expected: { profile, reservation, person: first.person, device: first.device }, check: current, async work(capture) {
            if (capture.phase.phase !== 'pending') held('unsupported-phase');
            const device = capture.material.device, qr = capture.phase.pending.qr;
            if (device.pubkey !== first.device || !(device.secretKey instanceof Uint8Array) || device.secretKey.length !== 32) held('invalid-context');
            const secretKey = new Uint8Array(32); secretKey.set(device.secretKey); current();
            result = Object.freeze({ device: Object.freeze({ pubkey: device.pubkey, secretKey }), source: qr.device, relays: Object.freeze([...qr.relays]) });
          } });
      } });
      check();
    });
    check(); if (!result) held('invalid-context');
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  if (failed) { (result as DeviceSetupTargetRelayContext | null)?.device.secretKey.fill(0); throw failure; }
  return result!;
}
