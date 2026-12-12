import type { StringSlots } from './keystore-storage';

/**
 * Where a profile's grace pair lives in `fathom-keys` (14 §3). In the browser the grace store keeps `{ handle, wrapped }` under the namespace itself. In
 * the Android app (and on a desktop keychain profile) it keeps the handle under `android-v1/<namespace>/<id>` (`desktop-v1/…`) with a marker for `wrapped`, and the wrapped key is in the native image.
 */
export interface DeviceSetupGrace {
  /** The grace-store key of the handle record; null when the wrapping names none. */
  readonly key: string | null;
  /** Every grace-store key the namespace may own: the key itself, or the range `[lower, upper)` of its staged handles. */
  readonly all: string | readonly [string, string];
  /** null: the record carries its own wrapped key. Otherwise the record's `wrapped` must be this marker, and `wrapped` below is the real one. */
  readonly marker: string | null;
  readonly wrapped: string | null;
}

/** One profile's key wrapping as the strict device set-up proofs read it: its string slots, enumerable and synchronous, and its grace pair. */
export interface DeviceSetupWrapping {
  readonly strings: StringSlots & { readonly length: number; key(index: number): string | null };
  readonly grace: DeviceSetupGrace;
  /** Makes the slot writes made so far durable; a proof awaits it before any later step depends on them. Null when nothing waits to be made
   * durable (always over localStorage, whose writes are synchronous), so the browser's proofs keep their exact timing. */
  durable(): Promise<void> | null;
}

/** Holds a profile's wrapping for `work`: no other writer changes it meanwhile, and the holder checks at the end that none did. */
export interface DeviceSetupWrappingHolder { hold<T>(profile: string, work: (wrapping: DeviceSetupWrapping) => Promise<T>): Promise<T> }
export const DEVICE_SETUP_WRAPPING_HOLDER: unique symbol = Symbol('fathom.deviceSetupWrapping');

/**
 * Runs `work` over the wrapping that `strings` stands for. A `strings` that carries a holder (the Android and desktop apps' port) is held through it;
 * plain `localStorage` is the wrapping itself, its grace pair under the namespace key.
 */
export function withDeviceSetupWrapping<T>(strings: StringSlots, profile: string, work: (wrapping: DeviceSetupWrapping) => Promise<T>): Promise<T> {
  const holder = (strings as { [DEVICE_SETUP_WRAPPING_HOLDER]?: DeviceSetupWrappingHolder })[DEVICE_SETUP_WRAPPING_HOLDER];
  if (holder !== undefined) return holder.hold(profile, work);
  return work(Object.freeze({ strings: strings as DeviceSetupWrapping['strings'], grace: browserDeviceSetupGrace(profile), durable: () => null }));
}

export function browserDeviceSetupGrace(profile: string): DeviceSetupGrace {
  const namespace = 'fathom-' + profile;
  return Object.freeze({ key: namespace, all: namespace, marker: null, wrapped: null });
}

/** The grace store query that names every key the namespace may own. */
export function deviceSetupGraceKeys(grace: DeviceSetupGrace): IDBValidKey | IDBKeyRange {
  return typeof grace.all === 'string' ? grace.all : IDBKeyRange.bound(grace.all[0], grace.all[1], false, true);
}

/** The wrapped key that belongs with a grace record's `wrapped` field, or undefined when the record is not this wrapping's. */
export function deviceSetupGraceWrapped(grace: DeviceSetupGrace, recordWrapped: unknown): unknown {
  if (grace.marker === null) return recordWrapped;
  return recordWrapped === grace.marker && typeof grace.wrapped === 'string' ? grace.wrapped : undefined;
}
