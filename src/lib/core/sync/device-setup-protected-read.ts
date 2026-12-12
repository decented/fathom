import { metaKeyName } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import type { KeyStore } from '../ports';
import { DeviceSetupMetadataError } from './device-setup-metadata';
import type { DeviceSetupReads } from './device-setup-store';

const byteLength = (value: Uint8Array): number => Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value) as number;
const wipe = (value: Uint8Array): void => { Uint8Array.prototype.fill.call(value, 0); };
function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }

/** Strict invocation-owned protected read boundary, without key/index repair or writes.
 * The real native writer owner must await close() even after logical cancellation. Returned
 * plaintext belongs to this owner and is cleared only after its physical operation settles. */
export class DeviceSetupProtectedRead implements KeyStore {
  private readonly owner = new OpeningScope();
  private active = true;
  private failed = false;
  private failure: unknown;
  private closing: Promise<void> | null = null;
  constructor(private readonly args: { source: KeyStore; reads: DeviceSetupReads; scope: OpeningScope; check(): void }) {}

  check(): void {
    this.args.scope.check(); this.args.check(); this.args.scope.check();
    if (this.failed) throw this.failure;
    if (!this.active) invalid();
    this.args.reads.check();
  }
  private latch(error: unknown): unknown {
    if (!this.failed) { this.failed = true; this.failure = error; }
    return this.failure;
  }
  private reject(error: unknown): never { throw this.latch(error); }
  get(name: string): Promise<Uint8Array | null> {
    try {
      this.check(); if (typeof name !== 'string' || !name.length || name.length > 256) invalid();
      return this.args.reads.acquire(async () => {
        let raw: Uint8Array | null = null, owned: Uint8Array | null = null;
        try {
          this.check(); const source = this.args.source, get = source.get; this.check(); const value: unknown = await get.call(source, name);
          if (value instanceof Uint8Array) raw = value;
          this.check(); if (value !== null && raw === null) invalid();
          if (!raw) { this.args.reads.charge(0); return null; }
          const length = byteLength(raw); this.args.reads.charge(length);
          if ((name.startsWith('root:') || name.startsWith('epoch:') || name === metaKeyName) && length !== 32) invalid();
          owned = new Uint8Array(length); Uint8Array.prototype.set.call(owned, raw); this.check();
          if (byteLength(raw) !== length || byteLength(owned) !== length) invalid();
          wipe(raw); raw = null; const result = owned; owned = null; return result;
        } catch (error) { return this.reject(error); }
        finally { try { if (raw) wipe(raw); } finally { if (owned) wipe(owned); } }
      }, this.owner, value => { if (value) wipe(value); }).then(value => { this.check(); return value; }).catch(error => this.reject(error));
    } catch (error) { return Promise.reject(this.latch(error)); }
  }
  put(): Promise<void> { return Promise.reject(this.latch(new DeviceSetupMetadataError('invalid-local-state'))); }
  delete(): Promise<void> { return this.put(); }

  close(): Promise<void> {
    if (!this.closing) {
      this.active = false; this.owner.cancel();
      this.closing = this.args.reads.drain();
    }
    return this.closing;
  }
}
