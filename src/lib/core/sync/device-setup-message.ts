import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { deepFreeze, fromHex, HEX32, HEX64, toHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import type { OpeningScope } from '../opening';
import type { Clock, Rng } from '../ports';
import { assertRecordSender, wireBytes } from './record-wrap';

export const DEVICE_SETUP_PAYLOAD_MAX_BYTES = 65536;
export const DEVICE_SETUP_INNER_MAX_BYTES = 131072;
export const DEVICE_SETUP_ENVELOPE_MAX_BYTES = 262144;
const JITTER_SECONDS = 172800;
export class DeviceSetupMessageError extends Error {
  constructor(readonly reason: 'invalid-message' | 'invalid-local-state' | 'scope-too-large' | 'storage-error') { super(reason); }
}
function fail(reason: DeviceSetupMessageError['reason']): never { throw new DeviceSetupMessageError(reason); }
const hex = (value: unknown, size: 32 | 64): value is string => typeof value === 'string' && value.length === size && (size === 32 ? HEX32 : HEX64).test(value);
function wipe(bytes: Uint8Array): void { try { Uint8Array.prototype.fill.call(bytes, 0); } catch { /* detached owned bytes */ } }
function bounded(text: string, maximum: number): string {
  if (typeof text !== 'string' || text.length > maximum || wireBytes(text) > maximum) fail('scope-too-large');
  return text;
}
interface MessagePorts {
  device: DeviceKey; recipient: string; rng: Rng; clock: Clock; scope: OpeningScope; check(): void;
}
type Payload = { kind: 'hello'; code: string } | { kind: 'root'; vault: string; root: Uint8Array; binding: string }
  | { kind: 'directory'; member: string; add: string } | { kind: 'index'; packet: string; part: number; parts: number; ids: readonly string[] };
/** Ids one setup index part names at most (each about 67 bytes of JSON), so a part stays inside the payload bound. */
export const DEVICE_SETUP_INDEX_PART_IDS = 900;
/** Parts one setup index has at most (16,384 packet wires, 02 §3). */
export const DEVICE_SETUP_INDEX_MAX_PARTS = 19;

/** Private purpose-specific construction only. The ceremony owner supplies every authority/lifecycle decision. */
function build(args: MessagePorts, chosen: Payload): { event: VerifiedEvent; inner: VerifiedEvent; wire: string; bytes: number } {
  const { scope, rng, clock } = args;
  const owned: { bytes: Uint8Array; release(): void }[] = [];
  const own = (bytes: Uint8Array): Uint8Array => {
    const release = scope.defer(() => wipe(bytes)); owned.push({ bytes, release }); scope.check(); return bytes;
  };
  const current = (): void => { scope.check(); args.check(); scope.check(); };
  const draw = (size: number): Uint8Array => {
    current(); const method = rng.bytes; current();
    let value: unknown;
    try { value = method.call(rng, size); } catch { current(); return fail('storage-error'); }
    if (value instanceof Uint8Array) own(value);
    current();
    if (!(value instanceof Uint8Array) || value.length !== size) fail('storage-error');
    const bytes = own(new Uint8Array(value)); wipe(value); return bytes;
  };
  const now = (): number => {
    current(); const method = clock.nowSeconds; current();
    let value: unknown;
    try { value = method.call(clock); } catch { current(); return fail('storage-error'); }
    current();
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail('storage-error');
    return value;
  };
  const jitter = (): number => {
    const time = now(), bytes = draw(4);
    return Math.max(0, time - new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0) % JITTER_SECONDS);
  };
  try {
    scope.check();
    const recipient = args.recipient, pubkey = args.device.pubkey, secret = args.device.secretKey;
    if (!hex(recipient, 64) || !hex(pubkey, 64) || recipient === pubkey || !(secret instanceof Uint8Array) || secret.length !== 32) fail('invalid-local-state');
    const device = { pubkey, secretKey: own(new Uint8Array(secret)) };
    let payload: string, tags: string[][];
    if (chosen.kind === 'hello') {
      if (!hex(chosen.code, 32)) fail('invalid-local-state');
      payload = JSON.stringify({ kind: 'device', code: chosen.code, device: pubkey }); tags = [['p', recipient]];
    } else if (chosen.kind === 'index') {
      const { packet, part, parts, ids } = chosen;
      if (!hex(packet, 64) || !Number.isSafeInteger(parts) || parts < 1 || parts > DEVICE_SETUP_INDEX_MAX_PARTS || !Number.isSafeInteger(part) || part < 0 || part >= parts
        || !Array.isArray(ids) || !ids.length || ids.length > DEVICE_SETUP_INDEX_PART_IDS || ids.some(id => !hex(id, 64)) || new Set(ids).size !== ids.length) fail('invalid-local-state');
      payload = JSON.stringify({ kind: 'setup', packet, part, parts, ids }); tags = [['p', recipient]];
    } else if (chosen.kind === 'directory') {
      if (!hex(chosen.member, 64) || !hex(chosen.add, 64) || [chosen.member, recipient, pubkey].includes(chosen.add)) fail('invalid-local-state');
      payload = JSON.stringify({ kind: 'devices', member: chosen.member, add: [chosen.add] }); tags = [['p', recipient]];
    } else {
      if (!hex(chosen.vault, 32) || !hex(chosen.binding, 64) || !(chosen.root instanceof Uint8Array) || chosen.root.length !== 32) fail('invalid-local-state');
      const root = own(new Uint8Array(chosen.root));
      payload = JSON.stringify({ v: 1, vault: chosen.vault, type: 'root', root: toHex(root) }); tags = [['p', recipient], ['e', chosen.binding]];
    }
    current();
    try { assertRecordSender(device); } catch { fail('invalid-local-state'); }
    current(); bounded(payload, DEVICE_SETUP_PAYLOAD_MAX_BYTES);
    const conversation = own(nip44.getConversationKey(device.secretKey, recipient)); current();
    const created_at = now();
    // Hello JSON is inside the signed inner; key delivery has its canonical extra content encryption.
    const content = chosen.kind === 'root' ? nip44.encrypt(payload, conversation, draw(32)) : payload; current();
    const signedInner = finalizeEvent({ kind: chosen.kind === 'root' ? 4462 : 4467, created_at, tags, content }, device.secretKey); current();
    const inner = verifySignedEvent(signedInner); if (!inner || inner.pubkey !== pubkey) fail('invalid-local-state');
    const innerWire = bounded(wireJson(inner), DEVICE_SETUP_INNER_MAX_BYTES);
    const sealTime = jitter(), sealNonce = draw(32), sealContent = nip44.encrypt(innerWire, conversation, sealNonce); current();
    const seal = finalizeEvent({ kind: 13, created_at: sealTime, tags: [], content: sealContent }, device.secretKey); current();
    const sealWire = bounded(wireJson(seal), DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    let ephemeral: Uint8Array | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = draw(32);
      try { getPublicKey(candidate); ephemeral = candidate; break; } catch { wipe(candidate); }
    }
    if (!ephemeral) fail('storage-error');
    const outerConversation = own(nip44.getConversationKey(ephemeral, recipient)); current();
    const outerTime = jitter(), outerNonce = draw(32), outerContent = nip44.encrypt(sealWire, outerConversation, outerNonce); current();
    const outer = finalizeEvent({ kind: 1059, created_at: outerTime, tags: [['p', recipient]], content: outerContent }, ephemeral); current();
    const event = verifySignedEvent(outer); if (!event) fail('invalid-local-state');
    const wire = bounded(wireJson(event), DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    current(); return deepFreeze({ event, inner, wire, bytes: wireBytes(wire) });
  } finally { for (const value of owned) { wipe(value.bytes); value.release(); } }
}

export function buildDeviceSetupHello(args: MessagePorts & { code: string }): ReturnType<typeof build> {
  return build(args, { kind: 'hello', code: args.code });
}
export function buildDeviceSetupRoot(args: MessagePorts & { vault: string; root: Uint8Array; recipientBinding: string }): ReturnType<typeof build> {
  return build(args, { kind: 'root', vault: args.vault, root: args.root, binding: args.recipientBinding });
}
/** One part of a setup packet's index (02 §3, M4 task 6): a kind-4467 message from the existing device to the new device key naming, in order, the ids of the
 * packet's wires (`packet` is their digest, `packetDigest`). The new device fetches those wires by id; facts never travel inside wraps. */
export function buildDeviceSetupIndex(args: MessagePorts & { packet: string; part: number; parts: number; ids: readonly string[] }): ReturnType<typeof build> {
  return build(args, { kind: 'index', packet: args.packet, part: args.part, parts: args.parts, ids: [...args.ids] });
}
/** A kind-4467 `devices` hello to the managing guardian's identity in the camera ceremony's old shape. The ceremony no longer stages it (M4 task 11c: the
 * identity lane's `ensureDevicesHellos` sends the `devices` hello, 11b); kept to build what earlier versions stored, which staging retires. */
export function buildDeviceSetupDirectory(args: MessagePorts & { member: string; add: string }): ReturnType<typeof build> {
  return build(args, { kind: 'directory', member: args.member, add: args.add });
}

export type OpenedDeviceSetupMessage = {
  wire: string; outer: VerifiedEvent; inner: VerifiedEvent; sender: string;
} & ({ kind: 'hello'; code: string; device: string } | { kind: 'root'; vault: string; recipientBinding: string; root: Uint8Array }
  | { kind: 'directory'; member: string; add: string } | { kind: 'index'; packet: string; part: number; parts: number; ids: readonly string[] });

/** Full cryptographic parsing, including same-inner rewrap verification. Grants no ceremony or root authority. */
export function openDeviceSetupMessage(wire: string, device: DeviceKey, scope: OpeningScope, check: () => void): OpenedDeviceSetupMessage {
  let secret: Uint8Array | null = null, releaseSecret = (): void => {};
  const current = (): void => { scope.check(); check(); scope.check(); };
  const layer = (text: string, maximum: number): VerifiedEvent => {
    current(); bounded(text, maximum);
    const event = verifySignedEvent(parseWire(text));
    if (!event) fail('invalid-message');
    bounded(wireJson(event), maximum); current(); return event;
  };
  const decrypt = (peer: string, content: string): string => {
    current(); bounded(content, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    const key = nip44.getConversationKey(secret!, peer), release = scope.defer(() => wipe(key));
    try { current(); const text = nip44.decrypt(content, key); current(); return text; }
    finally { wipe(key); release(); }
  };
  try {
    scope.check();
    const recipient = device.pubkey, held = device.secretKey;
    if (!hex(recipient, 64) || !(held instanceof Uint8Array) || held.length !== 32) fail('invalid-local-state');
    secret = new Uint8Array(held); releaseSecret = scope.defer(() => { if (secret) wipe(secret); }); current();
    try { assertRecordSender({ pubkey: recipient, secretKey: secret }); } catch { fail('invalid-local-state'); }
    current();
    const outer = layer(wire, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    if (outer.kind !== 1059 || outer.tags.length !== 1 || outer.tags[0]!.length !== 2 || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== recipient) fail('invalid-message');
    const seal = layer(decrypt(outer.pubkey, outer.content), DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    if (seal.kind !== 13 || seal.tags.length !== 0) fail('invalid-message');
    const inner = layer(decrypt(seal.pubkey, seal.content), DEVICE_SETUP_INNER_MAX_BYTES);
    if (inner.pubkey !== seal.pubkey) fail('invalid-message');
    const base = { wire: wireJson(outer), outer: deepFreeze(outer), inner: deepFreeze(inner), sender: inner.pubkey };
    if (inner.kind === 4467) {
      if (inner.tags.length !== 1 || inner.tags[0]!.length !== 2 || inner.tags[0]![0] !== 'p' || inner.tags[0]![1] !== recipient) fail('invalid-message');
      const value: unknown = JSON.parse(bounded(inner.content, DEVICE_SETUP_PAYLOAD_MAX_BYTES));
      if (isPlainObject(value) && Object.keys(value).length === 3 && value.kind === 'devices' && hex(value.member, 64)
        && Array.isArray(value.add) && value.add.length === 1 && hex(value.add[0], 64) && ![value.member, recipient, inner.pubkey].includes(value.add[0])) {
        current(); return Object.freeze({ ...base, kind: 'directory', member: value.member, add: value.add[0] });
      }
      if (isPlainObject(value) && Object.keys(value).length === 5 && value.kind === 'setup') {
        const { packet, part, parts, ids } = value;
        if (!hex(packet, 64) || typeof parts !== 'number' || !Number.isSafeInteger(parts) || parts < 1 || parts > DEVICE_SETUP_INDEX_MAX_PARTS
          || typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0 || part >= parts || !Array.isArray(ids) || !ids.length || ids.length > DEVICE_SETUP_INDEX_PART_IDS
          || !ids.every(id => hex(id, 64)) || new Set(ids).size !== ids.length) fail('invalid-message');
        current(); return Object.freeze({ ...base, kind: 'index', packet, part, parts, ids: Object.freeze([...ids] as string[]) });
      }
      if (!isPlainObject(value) || Object.keys(value).length !== 3 || value.kind !== 'device' || !hex(value.code, 32) || value.device !== inner.pubkey) fail('invalid-message');
      current(); return Object.freeze({ ...base, kind: 'hello', code: value.code, device: inner.pubkey });
    }
    if (inner.kind !== 4462 || inner.tags.length !== 2 || inner.tags[0]!.length !== 2 || inner.tags[1]!.length !== 2
      || inner.tags[0]![0] !== 'p' || inner.tags[0]![1] !== recipient || inner.tags[1]![0] !== 'e' || !hex(inner.tags[1]![1], 64)) fail('invalid-message');
    const value: unknown = JSON.parse(bounded(decrypt(inner.pubkey, inner.content), DEVICE_SETUP_PAYLOAD_MAX_BYTES));
    if (!isPlainObject(value) || Object.keys(value).length !== 4 || value.v !== 1 || value.type !== 'root' || !hex(value.vault, 32) || !hex(value.root, 64)) fail('invalid-message');
    const root = fromHex(value.root, 32); scope.defer(() => wipe(root)); current();
    return Object.freeze({ ...base, kind: 'root', vault: value.vault, recipientBinding: inner.tags[1]![1]!, root });
  } catch (error) {
    current(); if (error instanceof DeviceSetupMessageError) throw error;
    return fail('invalid-message');
  } finally { if (secret) wipe(secret); releaseSecret(); }
}
