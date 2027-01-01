import { sha256 } from '@noble/hashes/sha2.js';
import { deepFreeze, HEX32, HEX64, toHex, utf8 } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { parseFamilyRecord, resolveFamilyRecord, type FamilyRecord } from '../family/record';
import { encodeDeviceSetupQr, parseDeviceSetupQr, type DeviceSetupQr } from './device-setup-qr';
import { RECORD_SOURCE_MAX_BYTES } from './record-wrap';

export const DEVICE_SETUP_CHAIN_MAX_RECORDS = 16384;
export const DEVICE_SETUP_CHAIN_MAX_BYTES = 32 * 1024 * 1024;
export class DeviceSetupChainError extends Error {
  constructor(readonly reason: 'invalid-chain' | 'scope-too-large' | 'pin-mismatch' | 'state-not-ready') { super('device setup chain: ' + reason); }
}
function fail(reason: DeviceSetupChainError['reason']): never { throw new DeviceSetupChainError(reason); }
export type DeviceSetupChainPin = Pick<DeviceSetupQr, 'familyId' | 'manager' | 'anchor' | 'floorVersion' | 'head' | 'headVersion' | 'chainDigest'>;
export interface DeviceSetupChain {
  readonly pin: Readonly<DeviceSetupChainPin>;
  readonly wires: readonly string[];
  readonly events: readonly VerifiedEvent[];
  readonly records: readonly FamilyRecord[];
}
const ownedChains = new WeakSet<object>();
const key = (value: unknown, length: 32 | 64): value is string => typeof value === 'string' && value.length === length && (length === 32 ? HEX32 : HEX64).test(value);
function captureWires(input: readonly string[], check: () => void): string[] {
  check(); if (!Array.isArray(input)) fail('invalid-chain');
  const count = input.length; check();
  if (!Number.isSafeInteger(count) || count < 1) fail('invalid-chain'); if (count > DEVICE_SETUP_CHAIN_MAX_RECORDS) fail('scope-too-large');
  const wires: string[] = []; let bytes = 0;
  for (let index = 0; index < count; index++) {
    check(); const wire = input[index]; check();
    if (typeof wire !== 'string') fail('invalid-chain');
    if (wire.length > RECORD_SOURCE_MAX_BYTES) fail('scope-too-large');
    const encoded = utf8(wire);
    try { bytes += encoded.length; if (encoded.length > RECORD_SOURCE_MAX_BYTES || bytes > DEVICE_SETUP_CHAIN_MAX_BYTES) fail('scope-too-large'); }
    finally { encoded.fill(0); }
    wires.push(wire);
  }
  check(); return wires;
}
function parseRecords(wires: readonly string[], familyId: string, check: () => void): { events: VerifiedEvent[]; records: FamilyRecord[] } {
  const events: VerifiedEvent[] = [], records: FamilyRecord[] = [];
  for (const wire of wires) {
    check(); let event: VerifiedEvent | null;
    try { event = verifySignedEvent(parseWire(wire)); } catch { return fail('invalid-chain'); }
    check(); if (!event || event.kind !== 4464 || wireJson(event) !== wire) fail('invalid-chain');
    const record = parseFamilyRecord(event); check();
    if (!record) fail('invalid-chain'); if (record.familyId !== familyId) fail('pin-mismatch');
    events.push(event); records.push(record);
  }
  return { events, records };
}
function finish(wires: readonly string[], events: readonly VerifiedEvent[], records: readonly FamilyRecord[], anchor: string, check: () => void): DeviceSetupChain {
  check(); const head = records.at(-1)!;
  if (head.storage.mode !== 2) fail('state-not-ready');
  const encoded = utf8(JSON.stringify(wires)), prefix = utf8('fathom:device-setup-chain:v1:'); let digest: Uint8Array | null = null;
  try {
    digest = sha256.create().update(prefix).update(encoded).digest(); check();
    const result = deepFreeze({ wires: [...wires], events: [...events], records: [...records], pin: {
      familyId: head.familyId, manager: head.managing, anchor, floorVersion: records[0]!.version,
      head: head.eventId, headVersion: head.version, chainDigest: toHex(digest),
    } });
    ownedChains.add(result); check(); return result;
  } finally { encoded.fill(0); prefix.fill(0); digest?.fill(0); }
}

function matchPin(chain: DeviceSetupChain, pin: DeviceSetupQr, check: () => void): DeviceSetupChain {
  // Both private callers establish the actual owned brand before entering.
  for (const field of ['familyId', 'manager', 'anchor', 'floorVersion', 'head', 'headVersion', 'chainDigest'] as const) {
    if (chain.pin[field] !== pin[field]) fail('pin-mismatch');
  }
  check(); return chain;
}

/** Exact selected source chain only, never a record-candidate pool or an inferred backward handover. */
export function captureDeviceSetupChain(input: readonly string[], anchor: string, familyId: string, check: () => void): DeviceSetupChain {
  check(); if (!key(anchor, 64) || !key(familyId, 32)) fail('invalid-chain');
  const wires = captureWires(input, check), { events, records } = parseRecords(wires, familyId, check);
  const resolved = resolveFamilyRecord(records, anchor, familyId, [records[0]!]); check();
  if (resolved.length !== records.length || resolved.some((record, index) => record.eventId !== records[index]!.eventId)) fail('invalid-chain');
  return finish(wires, events, resolved, anchor, check);
}

/** Provisional trust verification only. Caller still proves actual person/bindings/roots and owns profile gating. */
export function verifyDeviceSetupChain(input: readonly string[], qr: DeviceSetupQr, check: () => void): DeviceSetupChain {
  const encoded = encodeDeviceSetupQr(qr, check), pin = parseDeviceSetupQr(encoded, (JSON.parse(encoded) as DeviceSetupQr).type); check();
  const chain = captureDeviceSetupChain(input, pin.anchor, pin.familyId, check);
  return matchPin(chain, pin, check);
}

/** Pin comparison for an already captured, privately branded immutable chain.
 * The SAME invocation must have freshly verified its untrusted stored wires.
 * No caller cache, lookalike, new wire, root/write/readiness authority is accepted.
 * Weak branding retains no chain, and no global signature cache is introduced. */
export function verifyOwnedDeviceSetupChain(chain: DeviceSetupChain, qr: DeviceSetupQr, check: () => void): DeviceSetupChain {
  check(); if (!chain || !ownedChains.has(chain)) fail('invalid-chain');
  const encoded = encodeDeviceSetupQr(qr, check), pin = parseDeviceSetupQr(encoded, (JSON.parse(encoded) as DeviceSetupQr).type); check();
  return matchPin(chain, pin, check);
}

/** Post-binding continuation only: ordinary signed extensions may grow, never replace, the owned scanned prefix. */
export function extendDeviceSetupChain(base: DeviceSetupChain, input: readonly string[], check: () => void): DeviceSetupChain {
  check(); if (!base || !ownedChains.has(base)) fail('invalid-chain');
  if (!Array.isArray(input)) fail('invalid-chain'); const count = input.length; check();
  if (count === 0) return base;
  if (count + base.wires.length > DEVICE_SETUP_CHAIN_MAX_RECORDS) fail('scope-too-large');
  const wires = captureWires([...base.wires, ...captureWires(input, check)], check);
  const { events, records } = parseRecords(wires, base.pin.familyId, check);
  const resolved = resolveFamilyRecord(records, base.pin.anchor, base.pin.familyId, base.records); check();
  if (resolved.length < base.records.length || base.records.some((record, index) => resolved[index]!.eventId !== record.eventId)) fail('pin-mismatch');
  const head = resolved.at(-1)!;
  // Like private epoch record readiness, a signed future gap cannot be ignored as an unchanged result.
  if (records.some(record => record.version > head.version && !resolved.some(previous => previous.version === record.version - 1))) fail('state-not-ready');
  const byId = new Map(base.events.map((event, index) => [event.id, { event, wire: base.wires[index]! }]));
  for (let index = 0; index < events.length; index++) if (!byId.has(events[index]!.id)) byId.set(events[index]!.id, { event: events[index]!, wire: wires[index]! });
  const selected = resolved.map(record => byId.get(record.eventId)!);
  return finish(selected.map(row => row.wire), selected.map(row => row.event), resolved, base.pin.anchor, check);
}
