import { deepFreeze, fromUtf8, HEX32, HEX64, utf8 } from '../bytes';
import { verifySignedEvent } from '../events/event';
import { parseWire, wireJson } from '../events/wire';
import { isPlainObject } from '../facts/content';
import type { DeviceSetupChain } from './device-setup-chain';
import { DEVICE_SETUP_OPEN_MAX_BYTES, DeviceSetupMetadataError } from './device-setup-metadata';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES } from './device-setup-message';
import type { DeviceSetupSourceJournal } from './device-setup-source-journal';
import { wireBytes, wireDigest } from './record-wrap';

export interface DeviceSetupSourceInventoryRoot {
  readonly vault: string; readonly fp: string;
  readonly outgoing: null | { readonly inner: string; readonly wire: string };
}
export interface DeviceSetupSourceInventory {
  readonly v: 1; readonly sourceBinding: string; readonly roots: readonly DeviceSetupSourceInventoryRoot[];
}
function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function large(): never { throw new DeviceSetupMetadataError('scope-too-large'); }
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => isPlainObject(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** Metadata and sealed local retry provenance only. Fresh source/target proofs independently
 * establish completeness and authority; a source cannot reopen its ephemeral-to-target outer. */
export function captureDeviceSetupSourceInventory(text: string, source: DeviceSetupSourceJournal,
  chain: DeviceSetupChain, check: () => void): DeviceSetupSourceInventory {
  check(); if (typeof text !== 'string') invalid();
  if (text.length > DEVICE_SETUP_OPEN_MAX_BYTES || wireBytes(text) > DEVICE_SETUP_OPEN_MAX_BYTES) large();
  const encoded = utf8(text);
  try { if (fromUtf8(encoded) !== text) invalid(); } finally { encoded.fill(0); }
  let raw: unknown; try { raw = JSON.parse(text); } catch { return invalid(); }
  check();
  if (source.state.phase !== 'bound' || !source.state.binding || !source.state.candidate || !source.state.delivery
    || chain.pin.head !== source.state.delivery.head || chain.pin.familyId !== source.qr.familyId
    || !exact(raw, ['v', 'sourceBinding', 'roots']) || raw.v !== 1
    || typeof raw.sourceBinding !== 'string' || !HEX64.test(raw.sourceBinding) || !Array.isArray(raw.roots) || !raw.roots.length) invalid();
  if (raw.roots.length > 512) large();
  const head = chain.records.at(-1)!;
  if (!head.guardians.some(member => member.pubkey === source.journal.person)) invalid();
  const allowed = new Set(head.vaults.filter(entry => entry.pubkey === source.journal.person
    || head.children.some(child => child.pubkey === entry.pubkey && child.links.some(link => link.guardian === source.journal.person))).map(entry => entry.vaultId));
  const roots: DeviceSetupSourceInventoryRoot[] = [], counts = new Map<string, number>(), prefixes = new Map<string, string>();
  const inners = new Set<string>(), outers = new Set<string>(); let previous = '';
  for (const value of raw.roots) {
    check();
    if (!exact(value, ['vault', 'fp', 'outgoing']) || typeof value.vault !== 'string' || !HEX32.test(value.vault)
      || typeof value.fp !== 'string' || !HEX64.test(value.fp) || !allowed.has(value.vault)) invalid();
    const tuple = value.vault + ':' + value.fp;
    if (tuple <= previous) invalid(); previous = tuple;
    counts.set(value.vault, (counts.get(value.vault) ?? 0) + 1);
    if (counts.size > 64 || counts.get(value.vault)! > 256) large();
    const prefix = value.vault + ':' + value.fp.slice(0, 8), prior = prefixes.get(prefix);
    if (prior && prior !== value.fp) invalid(); prefixes.set(prefix, value.fp);
    let outgoing: DeviceSetupSourceInventoryRoot['outgoing'] = null;
    if (value.outgoing !== null) {
      if (!exact(value.outgoing, ['inner', 'wire']) || typeof value.outgoing.inner !== 'string' || !HEX64.test(value.outgoing.inner)
        || typeof value.outgoing.wire !== 'string') invalid();
      if (value.outgoing.wire.length > DEVICE_SETUP_ENVELOPE_MAX_BYTES || wireBytes(value.outgoing.wire) > DEVICE_SETUP_ENVELOPE_MAX_BYTES) large();
      let outer;
      try { outer = verifySignedEvent(parseWire(value.outgoing.wire)); } catch { return invalid(); }
      check();
      if (!outer || outer.kind !== 1059 || wireJson(outer) !== value.outgoing.wire || outer.tags.length !== 1
        || outer.tags[0]!.length !== 2 || outer.tags[0]![0] !== 'p' || outer.tags[0]![1] !== source.state.candidate.device
        || inners.has(value.outgoing.inner) || outers.has(outer.id)) invalid();
      inners.add(value.outgoing.inner); outers.add(outer.id);
      outgoing = Object.freeze({ inner: value.outgoing.inner, wire: value.outgoing.wire });
    }
    roots.push(Object.freeze({ vault: value.vault, fp: value.fp, outgoing }));
  }
  const inventory = deepFreeze({ v: 1 as const, sourceBinding: raw.sourceBinding, roots });
  const digest = wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', source.qr.familyId, chain.pin.head,
    source.journal.person, source.journal.device, inventory.sourceBinding, roots.map(root => [root.vault, root.fp])]));
  check(); if (digest !== source.state.delivery.frontier || JSON.stringify(inventory) !== text) invalid();
  return inventory;
}
