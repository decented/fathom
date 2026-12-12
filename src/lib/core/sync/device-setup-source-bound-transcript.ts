import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, fromUtf8, toHex, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import { verifySignedEvent } from '../events/event';
import type { OpeningScope } from '../opening';
import { DEVICE_SETUP_OPEN_MAX_BYTES, DeviceSetupMetadataError, type createDeviceSetupMetadata } from './device-setup-metadata';
import { captureDeviceSetupSourceDirectory } from './device-setup-source-directory';
import { captureDeviceSetupSourceInventory } from './device-setup-source-inventory';
import { captureDeviceSetupSourceTranscript } from './device-setup-source-transcript';
import type { DeviceSetupStoredJournal } from './device-setup-store';
import { parseWire } from '../events/wire';

function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function byteLength(value: Uint8Array): number {
  return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
}

/** Every retained bound journal is checked against its OWN signed delivery chain and basis.
 * A selected future operation must separately prove current authority and anchored continuation. */
export function captureDeviceSetupSourceBoundTranscript(args: {
  stored: DeviceSetupStoredJournal; device: DeviceKey;
  codec: Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal'>;
  scope: OpeningScope; check(): void;
}) {
  const current = (): void => { args.scope.check(); args.check(); args.scope.check(); };
  const transcript = captureDeviceSetupSourceTranscript({ ...args, check: current }), { source, deliveryChain } = transcript;
  if (source.state.phase !== 'bound') invalid();
  const text = (slot: 'inventory' | 'directory'): string => {
    current(); const descriptor = source.journal.proofs.find(proof => proof.slot === slot);
    const raw: unknown = Map.prototype.get.call(args.stored.proofs, slot);
    if (!descriptor || !(raw instanceof Uint8Array) || byteLength(raw) !== descriptor.bytes || descriptor.bytes > DEVICE_SETUP_OPEN_MAX_BYTES) invalid();
    const owned = new Uint8Array(descriptor.bytes); let encoded: Uint8Array | null = null, digest: Uint8Array | null = null;
    try {
      Uint8Array.prototype.set.call(owned, raw); current(); if (byteLength(raw) !== descriptor.bytes) invalid();
      digest = sha256(owned); if (toHex(digest) !== descriptor.digest) invalid();
      let value: string; try { value = fromUtf8(owned); } catch { current(); return invalid(); }
      encoded = utf8(value); current(); if (!equalBytes(encoded, owned)) invalid(); return value;
    } finally { owned.fill(0); encoded?.fill(0); digest?.fill(0); }
  };
  const inventory = captureDeviceSetupSourceInventory(text('inventory'), source, deliveryChain, current), rootOuterIds = new Set<string>();
  let missing = false;
  for (const root of inventory.roots) {
    current(); if (!root.outgoing) { missing = true; continue; }
    if (missing) invalid();
    const event = verifySignedEvent(parseWire(root.outgoing.wire)); if (!event) invalid(); rootOuterIds.add(event.id);
  }
  const directory = source.journal.proofs.some(proof => proof.slot === 'directory')
    ? captureDeviceSetupSourceDirectory(text('directory'), source, deliveryChain, current, rootOuterIds) : null;
  const outerIds = new Set(rootOuterIds);
  for (const row of directory?.records ?? []) if (row.wire) { current(); const event = verifySignedEvent(parseWire(row.wire)); if (!event) invalid(); outerIds.add(event.id); }
  if (directory?.hello) { current(); const event = verifySignedEvent(parseWire(directory.hello.wire)); if (!event) invalid(); outerIds.add(event.id); }
  current(); return Object.freeze({ ...transcript, inventory, directory, outerIds: Object.freeze([...outerIds].sort()) });
}

/** Whole retained metadata uniqueness, shared by source work and ordinary opening. */
export function checkDeviceSetupSourceBoundSet(values: readonly ReturnType<typeof captureDeviceSetupSourceBoundTranscript>[], check: () => void): void {
  check(); const count = values.length; if (count > 64) throw new DeviceSetupMetadataError('scope-too-large');
  const bindings = new Set<string>(), ids = new Set<string>();
  for (let index = 0; index < count; index++) {
    check(); if (values.length !== count) invalid(); const bound = values[index]!, fact = bound.source.state.binding?.fact;
    if (bound.source.state.phase !== 'bound' || !fact || bindings.has(fact)) invalid(); bindings.add(fact);
    const idCount = bound.outerIds.length;
    for (let offset = 0; offset < idCount; offset++) {
      check(); if (bound.outerIds.length !== idCount) invalid(); const id = bound.outerIds[offset]!;
      if (ids.has(id)) invalid(); ids.add(id);
    }
    if (bound.outerIds.length !== idCount) invalid();
  }
  check(); if (values.length !== count) invalid();
}
