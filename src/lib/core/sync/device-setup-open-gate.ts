import type { DeviceKey } from '../events/fact-event';
import { createMetaVault, metaKeyName } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import type { KeyStore } from '../ports';
import type { Store } from '../store/store';
import { captureDeviceSetupSourceBoundTranscript, checkDeviceSetupSourceBoundSet } from './device-setup-source-bound-transcript';
import { createDeviceSetupMetadata, DeviceSetupMetadataError } from './device-setup-metadata';
import { checkDeviceSetupSourceIndex } from './device-setup-source-journal';
import { captureDeviceSetupSourceTranscript } from './device-setup-source-transcript';
import { DeviceSetupReads, loadDeviceSetupMetadata } from './device-setup-store';

export class DeviceSetupOpeningHeld extends Error {
  constructor() { super('Device setup must finish before ordinary opening'); this.name = 'DeviceSetupOpeningHeld'; }
}
function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function wipe(value: unknown): void {
  if (value instanceof Uint8Array) { try { Uint8Array.prototype.fill.call(value, 0); } catch { /* detached provider bytes */ } }
}

/** Cold ordinary-opening gate only. The actual native writer owns this promise through all
 * provider settlement and drains. Every retained target journal holds until independently authenticated retirement. */
export async function assertDeviceSetupOrdinaryOpening(args: {
  rawStore: Store; keyStore: KeyStore; device: DeviceKey; person: string; scope: OpeningScope; check(): void;
}): Promise<void> {
  const resources = new OpeningScope(), reads = new DeviceSetupReads(args.rawStore, args.scope, args.check);
  const current = (): void => { args.scope.check(); args.check(); resources.check(); reads.check(); };
  let key: Uint8Array | null = null;
  try {
    const owned = await reads.acquire(async () => {
      let raw: unknown = null, copy: Uint8Array | null = null;
      try {
        const get = args.keyStore.get; current(); raw = await get.call(args.keyStore, metaKeyName); current();
        if (!(raw instanceof Uint8Array)) invalid();
        const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(raw) as number;
        reads.charge(length); if (length !== 32) invalid();
        copy = new Uint8Array(32); Uint8Array.prototype.set.call(copy, raw); current();
        const value = copy; copy = null; return value;
      } finally { wipe(raw); wipe(copy); }
    }, resources, wipe);
    current(); key = owned;
    const vault = createMetaVault(key, null); key = null; resources.defer(() => vault.wipe());
    const codec = createDeviceSetupMetadata({ device: args.device, person: args.person, vault, scope: resources, check: current });
    const loaded = await loadDeviceSetupMetadata(reads, codec); current();
    // No stored completed flag is allowed to grant authority before the target owner exists.
    if (loaded.journals.some(value => value.journal.role === 'target')) throw new DeviceSetupOpeningHeld();
    const bounds: ReturnType<typeof captureDeviceSetupSourceBoundTranscript>[] = [];
    const sources = loaded.journals.map(stored => {
      current(); const transcript = captureDeviceSetupSourceTranscript({ stored, device: args.device, codec, scope: resources, check: current });
      if (transcript.source.state.phase !== 'bound') return transcript.source;
      const bound = captureDeviceSetupSourceBoundTranscript({ stored, device: args.device, codec, scope: resources, check: current });
      bounds.push(bound); return bound.source;
    });
    checkDeviceSetupSourceBoundSet(bounds, current);
    checkDeviceSetupSourceIndex(loaded.index, sources, codec, current); current();
  } finally { wipe(key); resources.cancel(); await reads.drain(); }
}
