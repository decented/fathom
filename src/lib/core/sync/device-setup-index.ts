import { sha256 } from '@noble/hashes/sha2.js';
import { HEX64, toHex, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import type { OpeningScope } from '../opening';
import type { Clock, Rng } from '../ports';
import { buildDeviceSetupIndex, DEVICE_SETUP_INDEX_MAX_PARTS, DEVICE_SETUP_INDEX_PART_IDS } from './device-setup-message';

// Spec 02 §3 (M4 task 6): the setup packet's index. The existing device sends the new device its packet over relays as the wires themselves (root
// deliveries and record envelopes as wraps addressed to the new device key, the vault's facts published as themselves) plus this index: one or more
// kind-4467 messages to the new device key naming, in packet order, every wire's id. The new device reads the wraps addressed to it, opens the index, and
// fetches the facts by id. Facts never travel inside wraps.

/** The digest that ties an index's parts together: SHA-256 over the ordered ids, domain-separated. */
export function deviceSetupPacketDigest(ids: readonly string[]): string {
  return toHex(sha256(utf8(JSON.stringify(['fathom-device-setup-index-v1', ids]))));
}

/** The index parts for a packet's wires (each a signed event's canonical wire), in order. Wraps addressed to `recipient`, signed by `device`. */
export function buildDeviceSetupIndexWires(args: { device: DeviceKey; recipient: string; wires: readonly string[]; rng: Rng; clock: Clock; scope: OpeningScope; check(): void }): string[] {
  const ids = args.wires.map(wire => {
    const id: unknown = (JSON.parse(wire) as { id?: unknown }).id;
    if (typeof id !== 'string' || !HEX64.test(id)) throw new TypeError('Invalid setup packet wire');
    return id;
  });
  if (!ids.length || new Set(ids).size !== ids.length) throw new TypeError('Invalid setup packet');
  const parts = Math.ceil(ids.length / DEVICE_SETUP_INDEX_PART_IDS);
  if (parts > DEVICE_SETUP_INDEX_MAX_PARTS) throw new RangeError('Setup packet too large for its index');
  const packet = deviceSetupPacketDigest(ids), out: string[] = [];
  for (let part = 0; part < parts; part++) {
    args.check();
    out.push(buildDeviceSetupIndex({ device: args.device, recipient: args.recipient, rng: args.rng, clock: args.clock, scope: args.scope, check: args.check,
      packet, part, parts, ids: ids.slice(part * DEVICE_SETUP_INDEX_PART_IDS, (part + 1) * DEVICE_SETUP_INDEX_PART_IDS) }).wire);
  }
  return out;
}

export interface DeviceSetupIndexPart { readonly packet: string; readonly part: number; readonly parts: number; readonly ids: readonly string[]; readonly at: number }

/** The packet ids from opened index parts: of the packets whose every part is present and whose ids match their digest, the one sent last (its newest
 * part's time; ties by digest). Null when no packet is complete. */
export function assembleDeviceSetupIndex(parts: readonly DeviceSetupIndexPart[]): readonly string[] | null {
  const packets = new Map<string, { parts: number; byPart: Map<number, DeviceSetupIndexPart>; at: number }>();
  for (const value of parts) {
    const entry = packets.get(value.packet) ?? { parts: value.parts, byPart: new Map(), at: 0 };
    if (entry.parts !== value.parts) continue;
    entry.byPart.set(value.part, value); entry.at = Math.max(entry.at, value.at); packets.set(value.packet, entry);
  }
  let best: { packet: string; at: number; ids: string[] } | null = null;
  for (const [packet, entry] of packets) {
    if (entry.byPart.size !== entry.parts) continue;
    const ids = Array.from({ length: entry.parts }, (_, index) => entry.byPart.get(index)!.ids).flat();
    if (new Set(ids).size !== ids.length || deviceSetupPacketDigest(ids) !== packet) continue;
    if (!best || entry.at > best.at || entry.at === best.at && packet > best.packet) best = { packet, at: entry.at, ids };
  }
  return best ? Object.freeze(best.ids) : null;
}
