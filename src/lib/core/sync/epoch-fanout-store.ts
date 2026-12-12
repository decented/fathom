import type { OpeningScope } from '../opening';
import type { MetaNamePage, Store } from '../store/store';
import { EPOCH_RETRY_MAX_SEALED_CHARS } from './epoch-fanout-evidence';

export const EPOCH_FANOUT_MAX_STORE_READS = 8192;
export class EpochFanoutStoreError extends Error {
  constructor(readonly reason: 'storage-error' | 'scope-too-large' | 'invalid-local-state') { super(reason); }
}

/** One physical producer owner must drain this object before leaving its writer callback. */
export class EpochFanoutStoreReads {
  private admitted = 0;
  private failed = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly metadata = new Map<string, Promise<string | null>>();
  private readonly names = new Map<string, Promise<MetaNamePage>>();
  constructor(private readonly store: Store, private readonly scope: OpeningScope, private readonly current: () => void) {}

  check(): void {
    this.scope.check(); this.current(); this.scope.check();
    if (this.failed) throw new EpochFanoutStoreError('storage-error');
  }

  private read<T>(start: () => Promise<T>): Promise<T> {
    this.check();
    if (this.admitted >= EPOCH_FANOUT_MAX_STORE_READS) throw new EpochFanoutStoreError('scope-too-large');
    this.admitted++;
    // Register before invoking provider code, including reentrant method getters.
    const raw = Promise.resolve().then(() => { this.check(); return start(); });
    const observed = raw.catch(error => { this.failed = true; throw error; }).finally(() => { this.pending.delete(observed); });
    this.pending.add(observed); void observed.catch(() => {});
    return this.scope.wait(() => observed).then(value => { this.check(); return value; });
  }

  rows(): ReturnType<Store['readAll']> {
    return this.read(() => { const method = this.store.readAll; this.check(); return method.call(this.store); });
  }

  barriers(): ReturnType<Store['deletedRows']> {
    return this.read(() => { const method = this.store.deletedRows; this.check(); return method.call(this.store); });
  }

  /** Cache only within this invocation; final barriers always dispatch a fresh read. */
  meta(name: string): Promise<string | null> {
    this.check(); const prior = this.metadata.get(name); if (prior) return prior;
    const result = this.read(async () => {
      const method = this.store.meta; this.check(); const value = await method.call(this.store, name);
      if (value !== null && (typeof value !== 'string' || value.length > EPOCH_RETRY_MAX_SEALED_CHARS)) throw new EpochFanoutStoreError('invalid-local-state');
      return value;
    });
    this.metadata.set(name, result); return result;
  }

  /** One read of the names under a prefix, however many rows are held. Cached like `meta`. */
  metaNames(prefix: string, limit: number): Promise<MetaNamePage> {
    this.check(); const prior = this.names.get(prefix); if (prior) return prior;
    const result = this.read(() => { const method = this.store.metaNames; this.check(); return method.call(this.store, prefix, limit); });
    this.names.set(prefix, result); return result;
  }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    this.metadata.clear(); this.names.clear();
  }
}
