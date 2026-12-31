import { utf8 } from '../bytes';
import { BRINGERS_PER_KEY, type EpochBringers, HELD_PER_DEVICE, HELD_PER_TIER, type HeldMessage, keyDigest } from './epoch-bringers';

// Noting who brought a key and which messages are kept (spec 04 §5). Apart from the reading of it, which every start of the app needs: this is loaded where keys are taken in.

/** The set and the rows of a set-up hold 256 epochs each. */
const MAX_EPOCHS = 512, MAX_DEVICES = 512;

export function writeBringers(value: EpochBringers): Uint8Array {
  const numbers = new Map<string, number>(), from: Record<string, unknown> = {};
  const number = (device: string): number => { let n = numbers.get(device); if (n === undefined && numbers.size < MAX_DEVICES) numbers.set(device, n = numbers.size); return n ?? -1; };
  // The newest first, so that what doesn't fit is the oldest.
  const held = value.held.slice(-HELD_PER_TIER).map(({ id, device, beside }) => [id, number(device), beside ? 1 : 0]).filter((entry) => entry[1] !== -1);
  for (const [epoch, { key, devices, setUp }] of Object.entries(value.from).slice(-MAX_EPOCHS).reverse()) {
    const by = devices.slice(0, BRINGERS_PER_KEY).map(number).filter((n) => n !== -1);
    if (by.length > 0) from[epoch] = [key, by, setUp ? 1 : 0];
  }
  return utf8(JSON.stringify({ v: 2, devices: [...numbers.keys()], from: Object.fromEntries(Object.entries(from).reverse()), held }));
}

/** Notes that `device` sent `key` for an epoch. A different key starts afresh. Where there is no room for another device, one that doesn't count any more goes, else the last one that came. */
export function noteBringer(from: EpochBringers['from'], epoch: string, key: string, device: string, how: { setUp: boolean; counts?(device: string): boolean }): EpochBringers['from'] {
  const digest = keyDigest(key), had = Object.hasOwn(from, epoch) && from[epoch]!.key === digest ? from[epoch]! : null;
  if (had && had.devices.includes(device) && (had.setUp || !how.setUp)) return from;
  let devices = had ? had.devices.filter((other) => other !== device) : [];
  if (devices.length >= BRINGERS_PER_KEY) {
    const gone = devices.find((other) => how.counts && !how.counts(other)) ?? devices.at(-1)!;
    devices = devices.filter((other) => other !== gone);
  }
  const next = { ...from }; delete next[epoch];
  next[epoch] = { key: digest, devices: [...devices, device], setUp: how.setUp || had?.setUp === true };
  return next;
}

/** Names one more message: the newest few of its device. Nothing goes because its device doesn't count now, only, where a tier's room is used up, before the others. */
export function holdMessage(value: EpochBringers, message: HeldMessage, counts: (device: string) => boolean): EpochBringers {
  const others = value.held.filter((held) => held.id !== message.id), own = others.filter((held) => held.device === message.device);
  const dropped = new Set(own.slice(0, Math.max(0, own.length - (HELD_PER_DEVICE - 1))).map((held) => held.id));
  const held = [...others.filter((other) => !dropped.has(other.id)), message], over = held.length - HELD_PER_TIER;
  if (over <= 0) return { from: value.from, held };
  const first = new Set([...held.filter((other) => !counts(other.device)), ...held.filter((other) => counts(other.device))].slice(0, over));
  return { from: value.from, held: held.filter((other) => !first.has(other)) };
}
