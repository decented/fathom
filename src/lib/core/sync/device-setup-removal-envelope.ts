import * as nip44 from 'nostr-tools/nip44';
import { deepFreeze, fromHex, HEX32, HEX64, toHex } from '../bytes';
import { verifySignedEvent, type VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { parseFamilyRecord, type FamilyRecord } from '../family/record';
import { rootFingerprint } from '../keys/vault';
import { assertRecordSender, wireBytes } from './record-wrap';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES, DEVICE_SETUP_INNER_MAX_BYTES, DEVICE_SETUP_PAYLOAD_MAX_BYTES } from './device-setup-message';

export class DeviceSetupRemovalEnvelopeHeld extends Error {
  constructor(readonly reason: 'invalid-context' | 'invalid-envelope' | 'foreign-family' | 'foreign-sender' | 'unsupported-inner' | 'retired') {
    super('Device setup removal envelope: ' + reason);
  }
}
function held(reason: DeviceSetupRemovalEnvelopeHeld['reason']): never { throw new DeviceSetupRemovalEnvelopeHeld(reason); }
export type DeviceSetupRemovalEnvelope = {
  readonly outer: VerifiedEvent; readonly seal: VerifiedEvent; readonly inner: VerifiedEvent;
  check(): void;
} & ({ readonly kind: 'record'; readonly record: FamilyRecord }
  | { readonly kind: 'root'; readonly vault: string; readonly fp: string; readonly recipientBinding: string; readonly root: Uint8Array });
interface Args<T> {
  wire: string; device: DeviceKey; familyId: string; source: string;
  /** The enclosing whole-image capture owns the SAME shared byte counter. */
  charge(bytes: number): void; check(): void;
  work(value: DeviceSetupRemovalEnvelope): Promise<T>;
}

/** Removal-only cryptographic classification, with exactly one opening of each layer.
 * This proves signatures, addressing and the pinned family/source context, NOT record
 * ancestry, root frontier, device binding, family ownership, erasure or readiness.
 * A whole-image audit must independently ground those before any mutation. Root bytes
 * remain borrowed until ALL returned callback work settles, then are wiped. */
export async function withDeviceSetupRemovalEnvelope<T>(args: Args<T>): Promise<T> {
  const check = args.check; check.call(args);
  const result = await openOwned(args, () => check.call(args)); result.finalCheck(); check.call(args); return result.value;
}
async function openOwned<T>(args: Args<T>, logical: () => void): Promise<{ value: T; finalCheck(): void }> {
  let failed = false, failure: unknown, active = true, result!: T;
  const owned = new Set<Uint8Array>();
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const finalCheck = (): void => { if (failed) throw failure; try { logical(); } catch (error) { throw latch(error); } };
  const current = (): void => { finalCheck(); if (!active) throw latch(new DeviceSetupRemovalEnvelopeHeld('retired')); };
  const own = (bytes: Uint8Array): Uint8Array => { owned.add(bytes); return bytes; };
  try {
    current(); const wire = args.wire; current(); const familyId = args.familyId; current(); const source = args.source; current();
    const device = args.device; current(); const pubkey = device.pubkey; current(); const raw = device.secretKey; current();
    if (typeof familyId !== 'string' || familyId.length !== 32 || !HEX32.test(familyId)
      || typeof source !== 'string' || source.length !== 64 || !HEX64.test(source)
      || typeof pubkey !== 'string' || pubkey.length !== 64 || !HEX64.test(pubkey) || source === pubkey
      || !(raw instanceof Uint8Array) || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(raw) !== 32) held('invalid-context');
    const secret = own(new Uint8Array(32)); Uint8Array.prototype.set.call(secret, raw); current();
    assertRecordSender({ pubkey, secretKey: secret }); current();
    const charge = args.charge; current(); const work = args.work; current();
    if (typeof charge !== 'function' || typeof work !== 'function') held('invalid-context');
    const bounded = (text: string, maximum: number): string => {
      current(); if (typeof text !== 'string' || text.length > maximum || wireBytes(text) > maximum) held('invalid-envelope'); current(); return text;
    };
    const layer = (text: string, maximum: number): VerifiedEvent => {
      current(); bounded(text, maximum); const event = verifySignedEvent(parseWire(text)); current();
      if (!event || wireJson(event) !== text) held('invalid-envelope'); current(); return deepFreeze(event);
    };
    const decrypt = (peer: string, content: string, maximum: number): string => {
      current(); bounded(content, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
      const key = own(nip44.getConversationKey(secret, peer));
      try {
        current(); const text = nip44.decrypt(content, key); current(); bounded(text, maximum);
        charge.call(args, wireBytes(text)); current(); return text;
      } finally { Uint8Array.prototype.fill.call(key, 0); }
    };
    const outer = layer(wire, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    if (outer.kind !== 1059 || outer.tags.length !== 1 || outer.tags[0]!.length !== 2 || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== pubkey) held('invalid-envelope');
    const seal = layer(decrypt(outer.pubkey, outer.content, DEVICE_SETUP_ENVELOPE_MAX_BYTES), DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    if (seal.kind !== 13 || seal.tags.length) held('invalid-envelope');
    const inner = layer(decrypt(seal.pubkey, seal.content, DEVICE_SETUP_INNER_MAX_BYTES), DEVICE_SETUP_INNER_MAX_BYTES);
    const base = { outer, seal, inner, check: current };
    let opened: DeviceSetupRemovalEnvelope;
    if (inner.kind === 4464) {
      // Record identity signature is independent of the transport device seal.
      const record = parseFamilyRecord(inner); current(); if (!record) held('invalid-envelope');
      if (record.familyId !== familyId) held('foreign-family');
      opened = Object.freeze({ ...base, kind: 'record', record: deepFreeze(record) });
    } else if (inner.kind === 4462) {
      if (seal.pubkey !== source || inner.pubkey !== source) held('foreign-sender');
      if (inner.tags.length !== 2 || inner.tags[0]!.length !== 2 || inner.tags[1]!.length !== 2
        || inner.tags[0]![0] !== 'p' || inner.tags[0]![1] !== pubkey || inner.tags[1]![0] !== 'e'
        || inner.tags[1]![1]!.length !== 64 || !HEX64.test(inner.tags[1]![1]!)) held('invalid-envelope');
      const payload = decrypt(inner.pubkey, inner.content, DEVICE_SETUP_PAYLOAD_MAX_BYTES);
      const value: unknown = JSON.parse(payload); current();
      if (!isPlainObject(value) || Object.keys(value).length !== 4 || value.v !== 1 || value.type !== 'root'
        || typeof value.vault !== 'string' || value.vault.length !== 32 || !HEX32.test(value.vault)
        || typeof value.root !== 'string' || value.root.length !== 64 || !HEX64.test(value.root)
        || JSON.stringify({ v: 1, vault: value.vault, type: 'root', root: value.root }) !== payload) held('invalid-envelope');
      const root = own(fromHex(value.root, 32)); current(); charge.call(args, 32); current();
      opened = Object.freeze({ ...base, kind: 'root', vault: value.vault, fp: rootFingerprint(toHex(root)), recipientBinding: inner.tags[1]![1]!, root });
    } else held('unsupported-inner');
    current(); result = await work.call(args, opened); current();
  } catch (error) { latch(error); }
  finally {
    active = false;
    for (const bytes of owned) { try { Uint8Array.prototype.fill.call(bytes, 0); } catch (error) { latch(error); } }
    owned.clear();
  }
  finalCheck(); return { value: result, finalCheck };
}
