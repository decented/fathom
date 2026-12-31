import { isPlainObject } from '../facts/content';
import { parseEpochId } from './vault';

// Keys that gave way, or went for want of room, while something this device wrote opens with them alone (spec 04 §5). They read this device's own facts and nothing else: nobody else's is ever opened with
// one, and nothing is written or sent with one.

export const ownKeysName = (tierId: string): string => `epoch-own:${tierId}`;
/** A tier's kept keys: the newest. */
export const OWN_KEYS_MAX = 16;
export type OwnKeys = readonly (readonly [epoch: string, key: string])[];

export function readOwnKeys(raw: Uint8Array | null): OwnKeys {
  if (raw === null || raw.length > 4_096) return [];
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { return []; }
  if (!isPlainObject(body) || body.v !== 1 || !Array.isArray(body.keys)) return [];
  const keys = body.keys as unknown[];
  return keys.every((entry): entry is [string, string] => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && parseEpochId(entry[0]) !== null && typeof entry[1] === 'string' && /^[0-9a-f]{64}$/.test(entry[1])) ? keys : [];
}
