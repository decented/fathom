import { HEX32, HEX64 } from '../core/bytes';
import { isPlainObject } from '../core/facts/content';
import type { OpeningScope } from '../core/opening';
import type { Clock, Held } from '../core/ports';
import { dbName } from '../core/store/store';
import { captureDeviceSetupIngressBatch } from '../core/sync/device-setup-ingress-batch';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../core/sync/device-setup-removal-receipt';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { withNativeDeviceSetupRemovalImageKey } from '../platform/browser/device-setup-native-removal-image-key';
import { proposeDeviceSetupIngressImage, type DeviceSetupIngressProposal } from '../platform/idb/device-setup-ingress-image';
import { commitDeviceSetupIngress } from '../platform/idb/device-setup-ingress-store';
import { readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { authenticateDeviceSetupIngressImage, authenticateDeviceSetupRemovalImage } from './device-setup-removal-authenticate';
import { withDeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { inspectInitialDeviceSetupTargetImage } from './device-setup-removal-initial';
import type { DeviceSetupTargetRoutePorts } from './device-setup-target-route';
import { writerLockName } from './key-names';

export interface DeviceSetupTargetIngressPorts extends DeviceSetupTargetRoutePorts { clock: Clock }
export class DeviceSetupTargetIngressHeld extends Error {
  constructor(readonly cause: unknown, readonly knownAdded: number | null) { super('Device setup incoming data is held'); }
}
class InvalidTargetIngress extends Error {
  constructor(readonly reason: 'invalid-context' | 'busy' | 'removing' | 'unsupported-phase') { super('Device setup ingress: ' + reason); }
}
function held(reason: InvalidTargetIngress['reason']): never { throw new InvalidTargetIngress(reason); }
const fields = ['id', 'person', 'device', 'role', 'name', 'colour', 'lock', 'lockRequired', 'setup', 'cursor', 'published', 'createdAt', 'deviceSetup'];

/** Private inert complete-batch admission, never a transport or ready grant.
 * Own bounded input before providers. Under the original actual native writers,
 * authenticate current pending ownership AND the complete additive future image
 * with ONE shared read/plaintext budget. Retire all semantic readers/plaintext
 * before one exact all-store native CAS; no partial batch or quarantine survives. */
export async function receiveDeviceSetupTargetBatch(ports: DeviceSetupTargetIngressPorts, profile: string, reservation: string,
  wires: readonly string[], control: { scope: OpeningScope; check(): void }): Promise<Readonly<{ added: number }>> {
  let failed = false, failure: unknown, hold: Held | null = null, knownAdded: number | null = null;
  const latch = (error: unknown): void => { if (!failed) { failed = true; failure = error; } };
  const current = (): void => {
    if (failed) throw failure;
    try { control.scope.check(); control.check(); control.scope.check(); } catch (error) { latch(error); throw failure; }
  };
  try {
    current(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) held('invalid-context');
    const input = captureDeviceSetupIngressBatch(wires, current);
    const db = ports.db; current(); const locks = ports.locks; current();
    const registry = async () => {
      const read = db.profile; current(); const row = captureEpochConfig(await read.call(db, profile), current); current();
      if (!isPlainObject(row) || Object.keys(row).length !== fields.length || fields.some(name => !Object.hasOwn(row, name))
        || row.id !== profile || row.deviceSetup !== reservation
        || typeof row.person !== 'string' || !HEX64.test(row.person) || typeof row.device !== 'string' || !HEX64.test(row.device) || row.person === row.device
        || row.role !== 'adult' || row.lock !== 'none' || row.lockRequired !== false || row.setup !== null || row.published !== 0
        || typeof row.name !== 'string' || !row.name.length || row.name.length > 40 || typeof row.colour !== 'string'
        || !Number.isSafeInteger(row.cursor) || (row.cursor as number) < 0 || !Number.isSafeInteger(row.createdAt) || (row.createdAt as number) < 0) held('invalid-context');
      return row as typeof row & { person: string; device: string };
    };
    const first = await registry(), acquire = locks.tryHold; current(); hold = await acquire.call(locks, writerLockName(first.device)); current(); if (!hold) held('busy');
    const locked = locks.withLock; current(); await locked.call(locks, 'fathom-write-' + dbName(first.device), async () => {
      current(); const row = await registry(); if (fields.some(name => row[name] !== first[name])) held('invalid-context');
      const factory = ports.factory; current(); const strings = ports.strings; current(); const clock = ports.clock; current();
      const now = clock.nowSeconds; current(); const storedAt = now.call(clock); current();
      await withNativeDeviceSetupRemovalImageKey({ factory, strings, locks, profile, signal: control.scope.signal, check: current, async work(view) {
        const check = (): void => { current(); view.check(); current(); };
        const names = view.manifest.map(item => item.name); check();
        if (names.includes(DEVICE_SETUP_REMOVAL_RECEIPT_KEY)) held('removing');
        const get = strings.getItem; check(); if (get.call(strings, 'fathom-' + profile + '.deviceSetupIncarnation') !== 'v1') held('removing'); check();
        const image = await readDeviceSetupRemovalImage({ factory, device: first.device, check }); check();
        let proposal: DeviceSetupIngressProposal | null = null;
        await withDeviceSetupRemovalCapture({ image, source: view.keys, names,
          expected: { profile, reservation, person: first.person, device: first.device }, check, async work(capture) {
            if (capture.phase.phase !== 'pending') held('unsupported-phase');
            const stores = image.stores, hello = capture.material.bootstrap.hello.outer.id;
            const initial = !stores.parked!.length && !stores.deleted!.length
              && stores.events!.every(cell => (cell.value as Record<string, unknown>).id === hello);
            if (initial) await inspectInitialDeviceSetupTargetImage(capture);
            else await authenticateDeviceSetupRemovalImage(capture);
            capture.check();
            const future = await proposeDeviceSetupIngressImage({ image, wires: input.wires, storedAt,
              visit: capture.visit, charge: capture.charge, check: capture.check });
            capture.check(); await authenticateDeviceSetupIngressImage(capture, future); capture.check(); proposal = future;
          } });
        // The entire protected-material/rows/crypto scope and all admitted reads
        // have physically retired. Actual native key-state/I/O ownership remains.
        check(); if (!proposal) held('invalid-context');
        const actual = await registry(); check(); if (fields.some(name => actual[name] !== first[name])) held('invalid-context');
        await commitDeviceSetupIngress({ factory, proposal, check, known(added) { knownAdded = added; } }); check();
      } });
    });
    current(); if (knownAdded === null) held('invalid-context');
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  if (!failed) { try { current(); } catch (error) { latch(error); } }
  if (failed) throw new DeviceSetupTargetIngressHeld(failure, knownAdded);
  return Object.freeze({ added: knownAdded! });
}
