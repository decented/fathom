import { deepFreeze, fromUtf8, HEX64, utf8 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import { DEVICE_SETUP_CHAIN_MAX_RECORDS, type DeviceSetupChain } from './device-setup-chain';
import { DEVICE_SETUP_OPEN_MAX_BYTES, DeviceSetupMetadataError } from './device-setup-metadata';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES } from './device-setup-message';
import type { DeviceSetupSourceJournal } from './device-setup-source-journal';
import { RECORD_OUTER_MAX_BYTES, wireBytes } from './record-wrap';

export interface DeviceSetupSourceDirectory {
  readonly v: 1;
  readonly records: readonly { readonly record: string; readonly wire: string | null }[];
  readonly hello: null | { readonly inner: string; readonly wire: string };
}
function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function large(): never { throw new DeviceSetupMetadataError('scope-too-large'); }
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** Exact sealed local builder provenance only. Staged ciphertext never proves publication,
 * remote installation, current source authority or the opaque outer's inner correspondence. */
export function captureDeviceSetupSourceDirectory(text: string, source: DeviceSetupSourceJournal,
  chain: DeviceSetupChain, check: () => void, retainedOuterIds: ReadonlySet<string> = new Set()): DeviceSetupSourceDirectory {
  check(); if (typeof text !== 'string') invalid();
  if (text.length > DEVICE_SETUP_OPEN_MAX_BYTES || wireBytes(text) > DEVICE_SETUP_OPEN_MAX_BYTES) large();
  const bytes = utf8(text);
  try { if (fromUtf8(bytes) !== text) invalid(); } finally { bytes.fill(0); }
  let raw: unknown; try { raw = JSON.parse(text); } catch { return invalid(); }
  check();
  if (source.state.phase !== 'bound' || !source.state.candidate || !source.state.binding || !source.state.delivery
    || source.state.delivery.head !== chain.pin.head || source.qr.familyId !== chain.pin.familyId
    || !exact(raw, ['v', 'records', 'hello']) || raw.v !== 1 || !Array.isArray(raw.records)
    || raw.records.length !== chain.records.length) invalid();
  if (chain.records.length < 1 || chain.records.length > DEVICE_SETUP_CHAIN_MAX_RECORDS) large();
  if (!(retainedOuterIds instanceof Set)) invalid();
  const count = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!.call(retainedOuterIds) as number;
  if (count > 16384) large();
  const ids = new Set<string>(), records: { record: string; wire: string | null }[] = [];
  // Own a bounded snapshot without callbacks: a live Set iterator can follow entries
  // appended by check(), even after the original size was admitted.
  const captured: unknown[] = [];
  for (const id of Set.prototype.values.call(retainedOuterIds) as SetIterator<unknown>) {
    if (captured.length >= count) invalid(); captured.push(id);
  }
  if (captured.length !== count) invalid();
  for (const id of captured) {
    check(); if (typeof id !== 'string' || !HEX64.test(id)) invalid(); ids.add(id);
  }
  const outer = (wire: string, recipient: string, maximum: number): void => {
    check(); if (wire.length > maximum || wireBytes(wire) > maximum) large();
    let event; try { event = verifySignedEvent(parseWire(wire)); } catch { return invalid(); }
    check(); if (!event || event.kind !== 1059 || wireJson(event) !== wire || ids.has(event.id) || event.tags.length !== 1
      || event.tags[0]!.length !== 2 || event.tags[0]![0] !== 'p' || event.tags[0]![1] !== recipient) invalid();
    ids.add(event.id);
  };
  let missing = false;
  for (let index = 0; index < raw.records.length; index++) {
    check(); const value = raw.records[index];
    if (!exact(value, ['record', 'wire']) || value.record !== chain.records[index]!.eventId || value.wire !== null && typeof value.wire !== 'string') invalid();
    if (value.wire === null) missing = true;
    else { if (missing) invalid(); outer(value.wire, source.state.candidate.device, RECORD_OUTER_MAX_BYTES); }
    records.push({ record: value.record, wire: value.wire });
  }
  let hello: DeviceSetupSourceDirectory['hello'] = null;
  if (raw.hello !== null) {
    if (!exact(raw.hello, ['inner', 'wire']) || typeof raw.hello.inner !== 'string' || !HEX64.test(raw.hello.inner) || typeof raw.hello.wire !== 'string') invalid();
    outer(raw.hello.wire, chain.pin.manager, DEVICE_SETUP_ENVELOPE_MAX_BYTES);
    hello = { inner: raw.hello.inner, wire: raw.hello.wire };
  }
  const result = deepFreeze({ v: 1 as const, records, hello });
  if (Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!.call(retainedOuterIds) !== count) invalid();
  check(); if (JSON.stringify(result) !== text) invalid(); return result;
}
