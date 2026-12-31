import { equalBytes, fromHex, toHex, utf8 } from '../bytes';
import { isPlainObject } from '../facts/content';
import type { KeyStore } from '../ports';
import { epochBringersName, readBringers } from './epoch-bringers';
import { noteBringer, writeBringers } from './epoch-bringers-note';
import { epochSetName } from './epoch-set';
import { keepOwnKeys } from './epoch-own-keep';
import { storeEpochKey } from './keyring';

/** Puts back the delivered set without the epochs `wrong` says; an empty set is no set. One that can't be read is left to the key ring, which says so. */
async function leaveOut(keyStore: KeyStore, tierId: string, wrong: (epoch: string, key: string) => boolean): Promise<void> {
  const raw = await keyStore.get(epochSetName(tierId)); if (raw === null) return;
  let set: unknown; try { set = JSON.parse(new TextDecoder().decode(raw)); } catch { return; } finally { raw.fill(0); }
  if (!isPlainObject(set) || !isPlainObject(set.epochs)) return;
  const all = Object.entries(set.epochs), gone = all.filter((entry): entry is [string, string] => typeof entry[1] === 'string' && wrong(entry[0], entry[1])), kept = all.filter(([epoch, key]) => typeof key !== 'string' || !wrong(epoch, key));
  if (kept.length === all.length) return;
  // What this device wrote under one of them opens with nothing else.
  await keepOwnKeys(keyStore, tierId, gone);
  if (kept.length === 0) return keyStore.delete(epochSetName(tierId));
  await keyStore.put(epochSetName(tierId), utf8(JSON.stringify({ ...set, epochs: Object.fromEntries(kept) })));
}

/**
 * Stores a tier's keys that a guardian's device gives at this device's set-up, or to a child's profile on the same device, and notes who gave them (spec 04 §5). The giver works them out from the
 * root, or proved them, so a different key that was delivered for the same epoch goes: a key ring that found both would not load. It goes before the right one is stored, and who gave it is noted
 * before that, so a stop in between leaves a key missing, never two or one of nobody's. The keys stay the caller's.
 */
export async function giveSetUpKeys(keyStore: KeyStore, tierId: string, keys: ReadonlyMap<string, Uint8Array>, by: string): Promise<void> {
  const raw = await keyStore.get(epochBringersName(tierId)), known = readBringers(raw); raw?.fill(0);
  let from = known.from;
  for (const [epoch, key] of keys) from = noteBringer(from, epoch, toHex(key), by, { setUp: true });
  if (from !== known.from) await keyStore.put(epochBringersName(tierId), writeBringers({ from, held: known.held }));
  const differs = (epoch: string, key: string): boolean => {
    const right = keys.get(epoch); if (!right) return false;
    let stored: Uint8Array; try { stored = fromHex(key, 32); } catch { return false; }
    const other = !equalBytes(stored, right); stored.fill(0); return other;
  };
  await leaveOut(keyStore, tierId, differs);
  for (const [epoch, key] of keys) await storeEpochKey(keyStore, tierId, epoch, key);
}
