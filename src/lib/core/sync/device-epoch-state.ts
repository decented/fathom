import { equalBytes } from '../bytes';
import type { FamilyRecord } from '../family/record';
import { joined, type KeyLookup, standsForSeveral } from '../events/seal';
import type { KeyRing } from '../keys/keyring';
import { EpochSetError } from '../keys/epoch-set';

export type EpochKeyPrimitives = Readonly<Pick<typeof import('../keys/keyring'), 'loadKeyRing' | 'epochIndexName' | 'epochKeyName' | 'rootKeyName'>>;
import { parseEpochId } from '../keys/vault';
import type { OpeningScope } from '../opening';
import type { KeyStore } from '../ports';
import { DeviceEpochEnvelopeError } from './device-epoch-envelope';
import { captureEpochHistory, historicalEpochKnowledge } from './device-epoch-history';

export const EPOCH_STATE_MAX_READS = 8192;
export const EPOCH_STATE_MAX_BYTES = 8 * 1024 * 1024;
export const EPOCH_INDEX_MAX_BYTES = 65536;
/** More than a tier's 256 (04 §5): a device may know epochs that a sender then leaves out, and one that refused its own list would never send or take anything again. */
export const EPOCH_INDEX_MAX_OCCURRENCES = 4096;

export interface EpochBaseline {
  /** Preserve every already known cut, including actual keys absent from protected storage. */
  keyFor: KeyLookup;
  /** Fresh protected read knowledge only; historical material still grants no current authority. */
  freshKeyFor: KeyLookup;
  /** Exactly the keys an ordinary rebuild would load from protected storage now: no live-only key, no historical knowledge. */
  ordinaryKeyFor: KeyLookup;
  freshWriteTier: KeyRing['writeTier'];
  rootFrontier(tier: string): readonly string[];
  hasDurable(tier: string, epoch: string): boolean;
  check(): void;
}

/** Invocation-private protected snapshot; physical reads remain observable after logical cancellation. */
export class EpochProtectedReads {
  private readonly values = new Map<string, Uint8Array | null>();
  private readonly pending = new Map<string, Promise<Uint8Array | null>>();
  private readonly names = new Set<string>();
  private bytes = 0;
  private failure: unknown;
  constructor(private readonly store: KeyStore, private readonly scope: OpeningScope, private readonly current: () => void) {
    scope.defer(() => { for (const value of this.values.values()) value?.fill(0); this.values.clear(); });
  }
  reject(reason: 'storage-error' | 'invalid-local-state' | 'scope-too-large' | 'key-conflict'): never {
    this.failure ??= new DeviceEpochEnvelopeError(reason); throw this.failure;
  }
  check(): void { this.scope.check(); this.current(); this.scope.check(); if (this.failure) throw this.failure; }
  async get(name: string): Promise<Uint8Array | null> {
    this.check();
    if (this.values.has(name)) return this.values.get(name)?.slice() ?? null;
    const underway = this.pending.get(name);
    if (underway) { const value = await underway; this.check(); return value?.slice() ?? null; }
    if (!this.names.has(name) && this.names.size >= EPOCH_STATE_MAX_READS) this.reject('scope-too-large');
    this.names.add(name);
    // Defer execution one microtask so pending owns the physical operation before any provider callback runs.
    const physical = Promise.resolve().then(async () => {
      let raw: Uint8Array | null = null;
      try {
        this.check(); const get = this.store.get; this.check();
        raw = await get.call(this.store, name); this.check();
        if (raw !== null && (!(raw instanceof Uint8Array) || ((name.startsWith('epoch:') || name.startsWith('root:')) && raw.length !== 32))) this.reject('invalid-local-state');
        if (raw && raw.length > EPOCH_STATE_MAX_BYTES - this.bytes) this.reject('scope-too-large');
        this.bytes += raw?.length ?? 0;
        this.values.set(name, raw); const kept = raw; raw = null; return kept;
      } catch (error) {
        if (this.scope.signal.aborted) throw error;
        this.failure ??= error instanceof DeviceEpochEnvelopeError ? error : new DeviceEpochEnvelopeError('storage-error');
        throw this.failure;
      } finally { if (raw instanceof Uint8Array) raw.fill(0); }
    });
    this.pending.set(name, physical);
    try { const value = await physical; this.check(); return value?.slice() ?? null; }
    finally { if (this.pending.get(name) === physical) this.pending.delete(name); }
  }
  /** The owner must await this in its physical retirement path, even after an aborted ring load. */
  async drain(): Promise<void> { while (this.pending.size) await Promise.allSettled([...this.pending.values()]); }

  /** A publication proof rechecks every protected input after sealed metadata
   * callbacks. These uncached reads remain physically owned by the same scope.
   * At most the original 8192 distinct inputs are read once again. */
  async revalidate(): Promise<void> {
    this.check();
    for (const [name, expected] of this.values) {
      await this.scope.wait(async () => {
        let raw: Uint8Array | null = null;
        try {
          this.check(); const get = this.store.get; this.check(); raw = await get.call(this.store, name); this.check();
          if (raw !== null && !(raw instanceof Uint8Array)) this.reject('invalid-local-state');
          if (raw === null ? expected !== null : expected === null || !equalBytes(raw, expected)) this.reject('key-conflict');
        } finally { if (raw instanceof Uint8Array) raw.fill(0); }
      });
      this.check();
    }
  }
}

async function strictEpochIndex(reads: EpochProtectedReads, tier: string, indexName: EpochKeyPrimitives['epochIndexName']): Promise<void> {
  const raw = await reads.get(indexName(tier));
  if (raw === null) return;
  try {
    if (raw.length > EPOCH_INDEX_MAX_BYTES) reads.reject('scope-too-large');
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
    catch { reads.reject('invalid-local-state'); }
    if (!Array.isArray(value)) reads.reject('invalid-local-state');
    if (value.length > EPOCH_INDEX_MAX_OCCURRENCES) reads.reject('scope-too-large');
    if (!value.every(epoch => typeof epoch === 'string' && parseEpochId(epoch) !== null)) reads.reject('invalid-local-state');
  } finally { raw.fill(0); }
}

/** Reload accepted knowledge only; candidate keys and the live facade are never modified. */
export async function freshEpochBaseline(args: {
  reads: EpochProtectedReads;
  keyPrimitives: EpochKeyPrimitives;
  actual: KeyRing;
  record: FamilyRecord;
  records: readonly FamilyRecord[];
  vaultConfigs: ReadonlyMap<string, unknown>;
  person: string;
  scope: OpeningScope;
}): Promise<EpochBaseline> {
  const { reads, scope } = args;
  const frontier = captureEpochHistory(args.record, args.records, reads, args.vaultConfigs);
  const counts = new Map<string, number>();
  for (const entry of args.record.vaults) for (const tier of Object.values(entry.tiers)) counts.set(tier, (counts.get(tier) ?? 0) + 1);
  for (const [tier, count] of counts) if (count === 1) await strictEpochIndex(reads, tier, args.keyPrimitives.epochIndexName);
  reads.check();
  const readOnly: KeyStore = { get: name => reads.get(name), put: async () => { throw new DeviceEpochEnvelopeError('invalid-local-state'); }, delete: async () => { throw new DeviceEpochEnvelopeError('invalid-local-state'); } };
  // Keep the exact dispatched loader owned until settlement, including work after its last protected read.
  const fresh = await (async () => {
    try { return await args.keyPrimitives.loadKeyRing({ keyStore: readOnly, record: args.record, vaultConfigs: args.vaultConfigs, recipientPerson: args.person, records: args.records, signal: scope.signal }); }
    catch (error) {
      // Provider failure and revocation retain precedence over a canonical capsule diagnostic.
      reads.check();
      if (error instanceof EpochSetError) throw new DeviceEpochEnvelopeError(error.reason === 'conflict' ? 'key-conflict' : 'invalid-local-state');
      throw error;
    }
  })();
  scope.defer(() => fresh.close());
  reads.check();
  let conflict = false;
  const known: KeyLookup = Object.assign((tier: string, epoch: string): Uint8Array | null => {
    reads.check();
    let old: Uint8Array | null = null, next: Uint8Array | null = null;
    try {
      old = args.actual.keyFor(tier, epoch); next = fresh.keyFor(tier, epoch);
      if (old && next && !equalBytes(old, next) && !standsForSeveral(fresh.keyFor, tier, epoch)) conflict = true;
      const result = old ?? next; if (result === old) old = null; else next = null;
      return result;
    } finally { old?.fill(0); next?.fill(0); }
  }, { all: joined([args.actual.keyFor, fresh.keyFor]) });
  const historical = await historicalEpochKnowledge({ frontier, reads, scope, keyPrimitives: args.keyPrimitives, known });
  reads.check(); if (conflict) throw new DeviceEpochEnvelopeError('key-conflict');
  const check = (): void => { reads.check(); if (conflict) throw new DeviceEpochEnvelopeError('key-conflict'); };
  const withHistory = (lookup: KeyLookup): KeyLookup => Object.assign((tier: string, epoch: string): Uint8Array | null => {
    reads.check();
    let held: Uint8Array | null = null, past: Uint8Array | null = null;
    try {
      held = lookup(tier, epoch); past = historical(tier, epoch);
      if (held && past && !equalBytes(held, past) && !standsForSeveral(fresh.keyFor, tier, epoch)) conflict = true;
      const result = held ?? past; if (result === held) held = null; else past = null;
      return result;
    } finally { held?.fill(0); past?.fill(0); }
  }, { all: joined([lookup, historical]) });
  const freshLookup = withHistory(fresh.keyFor);
  return {
    hasDurable(tier, epoch) {
      reads.check(); const key = fresh.keyFor(tier, epoch);
      try { return key !== null; } finally { key?.fill(0); }
    },
    keyFor: withHistory(known),
    freshKeyFor(tier, epoch) {
      check(); let key: Uint8Array | null = null;
      try { key = freshLookup(tier, epoch); check(); const result = key; key = null; return result; }
      finally { key?.fill(0); }
    },
    ordinaryKeyFor: Object.assign((tier: string, epoch: string) => { reads.check(); return fresh.keyFor(tier, epoch); }, { all: joined([fresh.keyFor]) }),
    freshWriteTier(...input) {
      check(); let selected: ReturnType<KeyRing['writeTier']> = null;
      try { selected = fresh.writeTier(...input); check(); const result = selected; selected = null; return result; }
      finally { selected?.key.fill(0); }
    },
    rootFrontier(tier) {
      check(); const roots = new Set<string>();
      for (const value of frontier.history.values()) if (value.tier === tier) roots.add(value.fp);
      check(); return [...roots].sort();
    },
    check,
  };
}
