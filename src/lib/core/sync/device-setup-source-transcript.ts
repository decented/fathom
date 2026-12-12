import { sha256 } from '@noble/hashes/sha2.js';
import { equalBytes, fromUtf8, toHex, utf8 } from '../bytes';
import type { DeviceKey } from '../events/fact-event';
import type { OpeningScope } from '../opening';
import { extendDeviceSetupChain, verifyDeviceSetupChain } from './device-setup-chain';
import { DEVICE_SETUP_OPEN_MAX_BYTES, DeviceSetupMetadataError, type createDeviceSetupMetadata } from './device-setup-metadata';
import { DEVICE_SETUP_ENVELOPE_MAX_BYTES, openDeviceSetupMessage } from './device-setup-message';
import { captureDeviceSetupSourceJournal } from './device-setup-source-journal';
import type { DeviceSetupStoredJournal } from './device-setup-store';

function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function large(): never { throw new DeviceSetupMetadataError('scope-too-large'); }
function byteLength(value: Uint8Array): number {
  return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
}

/** Preserve the first verified input string exactly; UTF8 storage must not replace an
 * unpaired surrogate. Signature parsing and inner-ID duplicate decisions still follow. */
export function captureDeviceSetupSourceHelloWire(input: unknown, check: () => void): string {
  check(); if (typeof input !== 'string') invalid(); if (input.length > DEVICE_SETUP_ENVELOPE_MAX_BYTES) large();
  const encoded = utf8(input);
  try {
    check(); if (encoded.length > DEVICE_SETUP_ENVELOPE_MAX_BYTES) large();
    if (fromUtf8(encoded) !== input) invalid(); check(); return input;
  } finally { encoded.fill(0); }
}

/** Stored chain/hello cryptographic links only. This does not establish current authority,
 * idle ownership, legal transitions or bound inventory/directory contents. The full owner
 * validates those before any favorable selection, commit or disclosure. */
export function captureDeviceSetupSourceTranscript(args: {
  stored: DeviceSetupStoredJournal; device: DeviceKey;
  codec: Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal'>;
  scope: OpeningScope; check(): void;
}) {
  const current = (): void => { args.scope.check(); args.check(); args.scope.check(); };
  current(); const stored = args.stored; current(); const rawJournal = stored.journal; current();
  const source = captureDeviceSetupSourceJournal(rawJournal, args.codec, current);
  const device = args.device; current(); const devicePubkey = device.pubkey; current(); if (devicePubkey !== source.journal.device) invalid();
  const proofs = stored.proofs; current(); if (!(proofs instanceof Map)) invalid();
  const size = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!.call(proofs) as number;
  if (size !== source.journal.proofs.length) invalid();
  const texts = new Map<string, string>(); let bytes = 0;
  for (const descriptor of source.journal.proofs) {
    current(); const raw: unknown = Map.prototype.get.call(proofs, descriptor.slot); current();
    if (!(raw instanceof Uint8Array) || byteLength(raw) !== descriptor.bytes) invalid();
    if (descriptor.bytes > DEVICE_SETUP_OPEN_MAX_BYTES - bytes) large(); bytes += descriptor.bytes;
    const owned = new Uint8Array(raw); let digest: Uint8Array | null = null, encoded: Uint8Array | null = null;
    try {
      current(); if (owned.length !== descriptor.bytes) invalid(); digest = sha256(owned); current();
      if (toHex(digest) !== descriptor.digest) invalid();
      if (descriptor.slot === 'chain' || descriptor.slot === 'hello' || descriptor.slot === 'extensions') {
        let text: string; try { text = fromUtf8(owned); } catch { return invalid(); }
        // Fatal decoding plus exact roundtrip also refuses a stripped byte-order marker.
        encoded = utf8(text); current(); if (!equalBytes(encoded, owned)) invalid(); texts.set(descriptor.slot, text);
      }
    } finally { Uint8Array.prototype.fill.call(owned, 0); if (digest) digest.fill(0); if (encoded) encoded.fill(0); }
  }
  const list = (slot: 'chain' | 'extensions'): readonly string[] => {
    const text = texts.get(slot); if (text === undefined) invalid();
    let value: unknown; try { value = JSON.parse(text); } catch { return invalid(); }
    current(); if (!Array.isArray(value) || JSON.stringify(value) !== text) invalid(); return value as string[];
  };
  const chain = verifyDeviceSetupChain(list('chain'), source.qr, current);
  let deliveryChain = chain;
  if (texts.has('extensions')) {
    const suffix = list('extensions'); deliveryChain = extendDeviceSetupChain(chain, suffix, current);
    if (JSON.stringify(suffix) !== JSON.stringify(deliveryChain.wires.slice(chain.wires.length))) invalid();
  }
  if (source.state.delivery && deliveryChain.pin.head !== source.state.delivery.head) invalid();
  const helloWire = texts.get('hello') ?? null;
  let hello: Extract<ReturnType<typeof openDeviceSetupMessage>, { kind: 'hello' }> | null = null;
  if (helloWire !== null) {
    captureDeviceSetupSourceHelloWire(helloWire, current);
    const opened = openDeviceSetupMessage(helloWire, device, args.scope, current);
    if (opened.kind !== 'hello' || opened.code !== source.qr.code || opened.device !== source.state.candidate?.device
      || opened.inner.id !== source.state.candidate.inner) invalid(); hello = opened;
  }
  current(); return Object.freeze({ source, chain, deliveryChain, hello, helloWire });
}
