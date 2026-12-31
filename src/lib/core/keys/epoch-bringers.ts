import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, HEX64, toHex } from '../bytes';
import { isPlainObject } from '../facts/content';
import { parseEpochId } from './vault';

// Which devices brought each key this device holds without the root, and the key messages kept here unused (spec 04 §5). A key is as good as the devices that brought it, and a removal can change
// that at any time, so who brought it is kept, in its own protected item per tier next to the keys. It is bound to the key by a hash: beside another key (the app stopped between two writes) it says
// nothing.

export const epochBringersName = (tierId: string): string => `epoch-from:${tierId}`;
/** The same item for a vault's roots, which names messages laid by and nothing else: a root can't be tried, and says itself whether it is the right one. */
export const rootsHeldName = (vaultId: string): string => `root-from:${vaultId}`;
/** Noted for each key. */
export const BRINGERS_PER_KEY = 8;
/** Messages kept per tier: the newest of each device, so one device can't push out another's. */
export const HELD_PER_DEVICE = 8, HELD_PER_TIER = 128;
/** An item past this says nothing at all, so what may be noted (`epoch-bringers-note.ts`) has to stay well below it. */
const MAX_CHARS = 262_144;

export interface Brought {
  /** The key's hash. */
  readonly key: string;
  /** The devices that sent this very key, the first one first. */
  readonly devices: readonly string[];
  /** It came with this device's set-up, or from the guardian's profile on the same device. */
  readonly setUp: boolean;
}
export interface HeldMessage {
  /** The wrap's id and the device that sent it. */
  readonly id: string; readonly device: string;
  /** It lies beside a different key. Otherwise it is laid by because of its sender. */
  readonly beside: boolean;
}
export interface EpochBringers {
  readonly from: Readonly<Record<string, Brought>>;
  /** Oldest first. */
  readonly held: readonly HeldMessage[];
}
export const NO_BRINGERS: EpochBringers = Object.freeze({ from: Object.freeze({}), held: Object.freeze([]) });

/** The hash of a key given as hex. */
export function keyDigest(hex: string): string { const raw = fromHex(hex, 32); try { return toHex(sha256(raw)); } finally { raw.fill(0); } }

const hex64 = (value: unknown): value is string => typeof value === 'string' && value.length === 64 && HEX64.test(value);

/** What the item says; one that can't be read says nothing, as for a key stored before there was one. */
export function readBringers(raw: Uint8Array | null): EpochBringers {
  if (raw === null || raw.length > MAX_CHARS) return NO_BRINGERS;
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { return NO_BRINGERS; }
  if (!isPlainObject(body) || body.v !== 2 || Object.keys(body).length !== 4 || !Array.isArray(body.devices) || !isPlainObject(body.from) || !Array.isArray(body.held)) return NO_BRINGERS;
  const devices: unknown[] = body.devices, from: Record<string, Brought> = {}, held: HeldMessage[] = [];
  const named = (value: unknown): string | null => { const device = Number.isSafeInteger(value) ? devices[value as number] : undefined; return hex64(device) ? device : null; };
  for (const [epoch, value] of Object.entries(body.from)) {
    if (parseEpochId(epoch) === null || !Array.isArray(value) || value.length !== 3 || !hex64(value[0]) || !Array.isArray(value[1]) || value[2] !== 0 && value[2] !== 1) return NO_BRINGERS;
    const by = (value[1] as unknown[]).map(named); if (by.length === 0 || by.includes(null)) return NO_BRINGERS;
    from[epoch] = { key: value[0], devices: by as string[], setUp: value[2] === 1 };
  }
  for (const value of body.held as unknown[]) {
    const device = Array.isArray(value) && value.length === 3 ? named(value[1]) : null;
    if (device === null || !hex64((value as unknown[])[0])) return NO_BRINGERS;
    held.push({ id: (value as string[])[0]!, device, beside: (value as unknown[])[2] === 1 });
  }
  return { from, held };
}
/** What is known of the key now stored for an epoch, or null when nothing is. */
export function broughtBy(value: EpochBringers, epoch: string, key: string): Brought | null {
  const from = Object.hasOwn(value.from, epoch) ? value.from[epoch]! : null;
  return from && from.key === keyDigest(key) ? from : null;
}
