import { HEX32, HEX64 } from '../core/bytes';
import { isPlainObject } from '../core/facts/content';
import type { OpeningScope } from '../core/opening';
import type { Clock, Held } from '../core/ports';
import { dbName } from '../core/store/store';
import { DEVICE_SETUP_REMOVAL_RECEIPT_KEY } from '../core/sync/device-setup-removal-receipt';
import { captureEpochConfig } from '../core/sync/epoch-fanout-metadata';
import { withNativeDeviceSetupRemovalImageKey } from '../platform/browser/device-setup-native-removal-image-key';
import { deviceSetupRemovalImageDigest, readDeviceSetupRemovalImage } from '../platform/idb/device-setup-removal-image';
import { withDeviceSetupRemovalCapture } from './device-setup-removal-capture';
import { inspectInitialDeviceSetupTargetImage } from './device-setup-removal-initial';
import type { DeviceSetupTargetRoutePorts } from './device-setup-target-route';
import { writerLockName } from './key-names';

export interface DeviceSetupTargetHelloPorts extends DeviceSetupTargetRoutePorts { clock: Clock }
export interface DeviceSetupTargetHello {
  readonly kind: 'hello'; readonly profile: string; readonly reservation: string;
  readonly device: string; readonly source: string; readonly wire: string;
  /** The relays the scanned QR names (02 §3): where the hello is sent. Data only, no AUTH or writer authority. */
  readonly relays: readonly string[];
}
export class DeviceSetupTargetHelloHeld extends Error {
  constructor(readonly cause: unknown) { super('Device setup hello read is held'); }
}
class InvalidTargetHello extends Error {
  constructor(readonly reason: 'invalid-context' | 'busy' | 'removing' | 'unsupported-phase' | 'unstaged'
    | 'expired' | 'clock-rollback' | 'changed-image' | 'retired') { super('Device setup hello: ' + reason); }
}
function held(reason: InvalidTargetHello['reason']): never { throw new InvalidTargetHello(reason); }
const fields = ['id', 'person', 'device', 'role', 'name', 'colour', 'lock', 'lockRequired', 'setup', 'cursor', 'published', 'createdAt', 'deviceSetup'];

/** Read ONLY the actual retained initial outer hello after complete native proof.
 * No signer, pairing, maintenance, RNG, repair, creation, migration or writes.
 * One shared protected/semantic read+plaintext budget covers bootstrap/phase and
 * original initial rows. After that scope wipes/retires, a separate bounded raw
 * native image pass compares ciphertext/physical parity; it opens no material or
 * fresh semantic proof. The same actual key/profile/Store owners span both.
 * Output is data, never an erase-retired outbound lease, endpoint/AUTH, source
 * binding, incoming root or readiness grant. First falsy errors and final
 * post-release expiry/caller cancellation deny data despite known pending state. */
export async function readDeviceSetupTargetHello(ports: DeviceSetupTargetHelloPorts, profile: string, reservation: string,
  control: { scope: OpeningScope; check(): void }): Promise<Readonly<DeviceSetupTargetHello>> {
  let failed = false, failure: unknown, active = true, hold: Held | null = null;
  let result: Readonly<DeviceSetupTargetHello> | null = null, lease: (() => void) | null = null;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const logical = (): void => {
    if (failed) throw failure;
    control.scope.check(); control.check(); control.scope.check(); if (!active) held('retired');
  };
  const check = (): void => { if (failed) throw failure; try { logical(); lease?.(); logical(); } catch (error) { throw latch(error); } };
  try {
    check(); if (typeof profile !== 'string' || !HEX32.test(profile) || typeof reservation !== 'string' || !HEX32.test(reservation)) held('invalid-context');
    const db = ports.db; check(); const locks = ports.locks; check();
    const registry = async () => {
      const read = db.profile; check(); const row = captureEpochConfig(await read.call(db, profile), check); check();
      if (!isPlainObject(row) || Object.keys(row).length !== fields.length || fields.some(name => !Object.hasOwn(row, name))
        || row.id !== profile || row.deviceSetup !== reservation
        || typeof row.person !== 'string' || !HEX64.test(row.person) || typeof row.device !== 'string' || !HEX64.test(row.device) || row.person === row.device
        || row.role !== 'adult' || row.lock !== 'none' || row.lockRequired !== false || row.setup !== null || row.published !== 0
        || typeof row.name !== 'string' || !row.name.length || row.name.length > 40 || typeof row.colour !== 'string'
        || !Number.isSafeInteger(row.cursor) || (row.cursor as number) < 0 || !Number.isSafeInteger(row.createdAt) || (row.createdAt as number) < 0) held('invalid-context');
      return row as typeof row & { person: string; device: string; createdAt: number };
    };
    const first = await registry(), acquire = locks.tryHold; check(); hold = await acquire.call(locks, writerLockName(first.device)); check(); if (!hold) held('busy');
    const locked = locks.withLock; check(); await locked.call(locks, 'fathom-write-' + dbName(first.device), async () => {
      check(); const row = await registry(); if (fields.some(name => row[name] !== first[name])) held('invalid-context');
      const factory = ports.factory; check(); const strings = ports.strings; check(); const clock = ports.clock; check(); let lastTime: number | null = null;
      const time = (): number => {
        logical(); const now = clock.nowSeconds; logical(); const value = now.call(clock); logical();
        if (!Number.isSafeInteger(value) || value < 0 || lastTime !== null && value < lastTime) held('clock-rollback');
        lastTime = value; return value;
      };
      await withNativeDeviceSetupRemovalImageKey({ factory, strings, locks, profile, signal: control.scope.signal, check, async work(view) {
        const current = (): void => { check(); view.check(); check(); };
        const names = view.manifest.map(item => item.name); current(); if (names.includes(DEVICE_SETUP_REMOVAL_RECEIPT_KEY)) held('removing');
        const get = strings.getItem; current(); if (get.call(strings, 'fathom-' + profile + '.deviceSetupIncarnation') !== 'v1') held('removing'); current();
        const image = await readDeviceSetupRemovalImage({ factory, device: first.device, check: current }); current();
        const original = deviceSetupRemovalImageDigest(image, current);
        await withDeviceSetupRemovalCapture({ image, source: view.keys, names,
          expected: { profile, reservation, person: first.person, device: first.device }, check: current, async work(capture) {
            if (capture.phase.phase !== 'pending') held('unsupported-phase');
            await inspectInitialDeviceSetupTargetImage(capture); capture.check();
            if (image.stores.events!.length !== 1 || image.stores.outbox!.length !== 1) held('unstaged');
            const pending = capture.phase.pending, event = image.stores.events![0]!.value as Record<string, unknown>;
            const floor = Math.max(first.createdAt, capture.highWater, pending.qr.issuedAt, pending.hello.inner.created_at, event.storedAt as number), expires = pending.qr.expiresAt;
            lease = () => { const value = time(); if (value < floor) held('clock-rollback'); if (value >= expires) held('expired'); };
            current(); result = Object.freeze({ kind: 'hello' as const, profile, reservation, device: first.device, source: pending.qr.device, wire: pending.hello.wire, relays: Object.freeze([...pending.qr.relays]) });
          } });
        // No protected material or semantic readers survive into closing raw
        // parity. This native pass grants no second decode or plaintext budget.
        current(); const after = await readDeviceSetupRemovalImage({ factory, device: first.device, check: current }); current();
        if (deviceSetupRemovalImageDigest(after, current) !== original) held('changed-image');
        const actual = await registry(); current(); if (fields.some(name => actual[name] !== first[name])) held('invalid-context');
      } });
      check();
    });
    check(); if (!result) held('invalid-context');
  } catch (error) { latch(error); }
  finally { try { await hold?.release(); } catch (error) { latch(error); } }
  if (!failed) { try { check(); } catch (error) { latch(error); } }
  active = false;
  if (failed) throw new DeviceSetupTargetHelloHeld(failure);
  return result!;
}
