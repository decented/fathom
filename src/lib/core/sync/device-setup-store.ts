import { DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_META_PREFIX, isSealedMetaName } from '../keys/meta-seal';
import type { VerifyCache } from '../events/event';
import type { OpeningScope } from '../opening';
import type { Store } from '../store/store';
import { isPlainObject } from '../facts/content';
import { createDeviceSetupMetadata, DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS, DEVICE_SETUP_OPEN_MAX_BYTES, DeviceSetupMetadataError,
  type DeviceSetupIndex, type DeviceSetupJournal, type DeviceSetupProofDescriptor } from './device-setup-metadata';
import { wireBytes } from './record-wrap';

export const DEVICE_SETUP_MAX_READS = 8192;
/** What one operation may read and open in all. */
export interface DeviceSetupReadLimits { readonly reads: number; readonly bytes: number }
const ORDINARY_LIMITS: DeviceSetupReadLimits = Object.freeze({ reads: DEVICE_SETUP_MAX_READS, bytes: DEVICE_SETUP_OPEN_MAX_BYTES });
/** For an operation that reads a new device's whole image row by row: a Receive, an opening of the unfinished set-up, or its removal. A Receive onto a store that already has the packet reads each row
 * and its metadata, then each wire again as it arrives, then each row and its metadata of the image that would result: five reads for each of the 16,384 rows an image may hold, and the packet's 8 MiB
 * three times over. What a Receive reads beside its rows (metadata, envelopes, barriers) is within one ordinary allowance on top. Keys and journals are
 * counted apart, by their own ordinary allowance. */
export const DEVICE_SETUP_IMAGE_LIMITS: DeviceSetupReadLimits = Object.freeze({ reads: 5 * 16384 + DEVICE_SETUP_MAX_READS, bytes: 3 * DEVICE_SETUP_OPEN_MAX_BYTES + DEVICE_SETUP_OPEN_MAX_BYTES });
function invalid(): never { throw new DeviceSetupMetadataError('invalid-local-state'); }
function large(): never { throw new DeviceSetupMetadataError('scope-too-large'); }
type Codec = ReturnType<typeof createDeviceSetupMetadata>;
type ReadBudget = { admitted: number; opened: number };
const readBudgets = new WeakMap<DeviceSetupReads, ReadBudget>();
const budgetOf = (reads: DeviceSetupReads): ReadBudget => { const value = readBudgets.get(reads); if (!value) invalid(); return value; };

/** Invocation-local budget shared by Store AND protected reads. The native writer owner must await drain.
 * No cancellation race releases an admitted physical operation before its actual promise settles. */
export class DeviceSetupReads {
  private failed = false;
  private readonly pending = new Set<Promise<unknown>>();
  /** Signature checks this operation has passed, `id:pubkey:sig` (05 §4). An operation proves the same rows several times over: every pass recomputes each id, and only the
   * Schnorr check is not made twice. It holds no plaintext and no key, so it says nothing about what a trial could open. */
  readonly verified: VerifyCache = new Set();
  constructor(private readonly store: Pick<Store, 'meta' | 'metaNames'>, private readonly scope: OpeningScope, private readonly current: () => void,
    private readonly limits: DeviceSetupReadLimits = ORDINARY_LIMITS) { readBudgets.set(this, { admitted: 0, opened: 0 }); }

  check(): void { this.scope.check(); this.current(); this.scope.check(); if (this.failed) invalid(); }
  readonly charge = (bytes: number): void => {
    this.check();
    if (!Number.isSafeInteger(bytes) || bytes < 0) invalid();
    const budget = budgetOf(this);
    if (bytes > this.limits.bytes - budget.opened) { this.failed = true; large(); }
    budget.opened += bytes;
  };

  read<T>(start: () => T | PromiseLike<T>): Promise<T> { return this.run(start); }

  /** The resource owner adopts the value before any later promise hop. Its lifetime must span
   * all physical consumers; a source loader uses a separate, unlinked resource scope. */
  acquire<T>(start: () => T | PromiseLike<T>, owner: OpeningScope, dispose: (value: T) => void | Promise<void>): Promise<T> {
    return this.run(start, value => {
      let cleanup: Promise<void> | undefined;
      owner.defer(() => {
        cleanup = Promise.resolve().then(() => dispose(value)).finally(() => { this.pending.delete(cleanup!); });
        this.pending.add(cleanup); void cleanup.catch(() => {}); return cleanup;
      });
      return () => cleanup;
    });
  }

  private run<T>(start: () => T | PromiseLike<T>, adopt?: (value: T) => (() => Promise<void> | undefined)): Promise<T> {
    this.check();
    const budget = budgetOf(this);
    if (budget.admitted >= this.limits.reads) { this.failed = true; large(); }
    budget.admitted++;
    // Registration precedes provider code, including method lookup inside start.
    const raw = Promise.resolve().then(() => { this.check(); return start(); });
    const observed = raw.then(async value => {
      // Ownership is synchronous, even if logical cancellation already happened or arrives
      // between this check and the caller's eventual await continuation.
      const cleanup = adopt?.(value);
      try { this.check(); } catch (error) { await cleanup?.(); throw error; }
      return value;
    }).catch(error => { this.failed = true; throw error; }).finally(() => { this.pending.delete(observed); });
    this.pending.add(observed); void observed.catch(() => {}); return observed;
  }

  async names(): Promise<readonly string[]> {
    const page = await this.read(() => { const method = this.store.metaNames; this.check(); return method.call(this.store, DEVICE_SETUP_META_PREFIX, DEVICE_SETUP_MAX_READS); });
    const names = page.names; this.check(); const more = page.more; this.check();
    if (!Array.isArray(names) || typeof more !== 'boolean') invalid();
    const count = names.length; this.check();
    if (more || count > DEVICE_SETUP_MAX_READS) large();
    const owned: string[] = [];
    for (let index = 0; index < count; index++) {
      const name: unknown = names[index]; this.check();
      if (typeof name !== 'string' || !name.startsWith(DEVICE_SETUP_META_PREFIX) || !isSealedMetaName(name)
        || owned.length && owned.at(-1)! >= name) invalid();
      if (name.length > 256) large();
      this.charge(wireBytes(name)); owned.push(name);
    }
    if (names.length !== count) invalid(); this.check(); return Object.freeze(owned);
  }

  async meta(name: string): Promise<string> {
    const stored = await this.read(() => { const method = this.store.meta; this.check(); return method.call(this.store, name); });
    if (typeof stored !== 'string') invalid();
    if (stored.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS) large();
    return stored;
  }

  async drain(): Promise<void> { while (this.pending.size) await Promise.allSettled([...this.pending]); }
}

export interface DeviceSetupStoredJournal {
  readonly journal: DeviceSetupJournal;
  /** Bytes are scope owned. This is storage integrity, never accepted chain/root/binding authority. */
  readonly proofs: ReadonlyMap<string, Uint8Array>;
}
export interface DeviceSetupStoredMetadata {
  readonly index: DeviceSetupIndex;
  readonly journals: readonly DeviceSetupStoredJournal[];
}
interface StoredLayout {
  readonly reads: DeviceSetupReads; readonly codec: Codec;
  readonly before: Readonly<ReadBudget>;
  readonly sizes: readonly { readonly name: string; readonly bytes: number }[];
}
const storedLayouts = new WeakMap<DeviceSetupStoredMetadata, StoredLayout>();

function capturedLayout(index: DeviceSetupIndex, journals: readonly DeviceSetupStoredJournal[], reads: DeviceSetupReads, codec: Codec,
  sizes: ReadonlyMap<string, number>, before: Readonly<ReadBudget>): DeviceSetupStoredMetadata {
  const result = Object.freeze({ index, journals: Object.freeze([...journals]) });
  storedLayouts.set(result, { reads, codec, before, sizes: Object.freeze([...sizes].map(([name, bytes]) => Object.freeze({ name, bytes }))) });
  return result;
}

/** Complete reserved-namespace integrity check under the caller's actual native writer reservation.
 * Every journal state still needs its role owner's exact schema/phase/authority validation. */
export async function loadDeviceSetupMetadata(reads: DeviceSetupReads, codec: Codec): Promise<DeviceSetupStoredMetadata> {
  reads.check();
  const before = Object.freeze({ ...budgetOf(reads) });
  const names = await reads.names(); reads.check();
  if (!names.length) return capturedLayout(codec.emptyIndex(), [], reads, codec, new Map(), before);
  const held = new Set(names), expected = new Set([DEVICE_SETUP_INDEX_META_NAME]);
  const sizes = new Map<string, number>();
  const charge = (name: string) => (bytes: number): void => { reads.charge(bytes); if (sizes.has(name)) invalid(); sizes.set(name, bytes); };
  if (!held.has(DEVICE_SETUP_INDEX_META_NAME)) invalid();
  const index = codec.openIndex(await reads.meta(DEVICE_SETUP_INDEX_META_NAME), charge(DEVICE_SETUP_INDEX_META_NAME)); reads.check();
  const journals: DeviceSetupJournal[] = [];
  const expect = (name: string): void => {
    reads.check(); if (expected.has(name) || !held.has(name)) invalid(); expected.add(name);
  };
  for (const entry of index.entries) {
    const name = codec.journalName(entry.id, entry.role); expect(name);
    const journal = codec.openJournal(entry.id, entry.role, await reads.meta(name), charge(name)); reads.check();
    journals.push(journal);
    for (const proof of journal.proofs) for (let chunk = 0; chunk < proof.chunks; chunk++) expect(codec.proofName(entry.id, entry.role, proof, chunk));
  }
  // Refuse unknown/orphan links before reading or joining favorable proof contents.
  if (expected.size !== held.size) invalid();
  const opened: DeviceSetupStoredJournal[] = [];
  for (const journal of journals) {
    const proofs = new Map<string, Uint8Array>();
    for (const proof of journal.proofs) {
      const parts: Uint8Array[] = [];
      try {
        for (let chunk = 0; chunk < proof.chunks; chunk++) {
          const name = codec.proofName(journal.ceremony, journal.role, proof, chunk);
          const stored = await reads.meta(name); reads.check();
          parts.push(codec.openChunk(journal.ceremony, journal.role, proof, chunk, stored, charge(name)));
        }
        // All raw and decoded lengths are admitted before the codec allocates the joined proof.
        proofs.set(proof.slot, codec.joinProof(proof, parts)); reads.check();
      } finally {
        // joinProof owns its output; retain no second live decoded copy until the invocation ends.
        for (const part of parts) part.fill(0);
      }
    }
    opened.push(Object.freeze({ journal, proofs }));
  }
  reads.check(); return capturedLayout(index, opened, reads, codec, sizes, before);
}

type ExpectedEntry = { readonly kind: 'index' } | { readonly kind: 'journal'; readonly journal: DeviceSetupJournal }
  | { readonly kind: 'chunk'; readonly journal: DeviceSetupJournal; readonly proof: DeviceSetupProofDescriptor; readonly chunk: number };

/** Whole future-loader storage admission only; no role transition or raw commit authority.
 * Retained sizes originate in this invocation's actual complete loader. New ciphertext is opened
 * and charged with the SAME current budget. The returned owned mutations are the exact plan to commit. */
export function prepareDeviceSetupMetadataWrite(args: {
  loaded: DeviceSetupStoredMetadata; index: DeviceSetupIndex; journals: readonly DeviceSetupJournal[];
  meta: Readonly<Record<string, string | null>>; reads: DeviceSetupReads; codec: Codec;
}): { readonly meta: Readonly<Record<string, string | null>>; readonly openedBytes: number } {
  const { loaded, reads, codec } = args; reads.check();
  const layout = storedLayouts.get(loaded);
  if (!layout || layout.reads !== reads || layout.codec !== codec) invalid();
  const proposedIndex = args.index; reads.check(); const proposedJournals = args.journals; reads.check();
  const index = codec.captureIndex(proposedIndex); reads.check();
  if (loaded.index.person !== index.person || loaded.index.device !== index.device || !Array.isArray(proposedJournals)) invalid();
  const count = proposedJournals.length; reads.check(); if (count > 64) large();
  const journals = new Map<string, DeviceSetupJournal>();
  for (let offset = 0; offset < count; offset++) {
    const property = Object.getOwnPropertyDescriptor(proposedJournals, String(offset)); reads.check();
    if (!property || !Object.hasOwn(property, 'value')) invalid();
    // Capture before any vault callback. Codec capture itself owns all nested data without getters.
    const value = property.value as DeviceSetupJournal;
    if (!isPlainObject(value)) invalid();
    const raw = Object.getOwnPropertyDescriptors(value);
    if (!raw.ceremony || !Object.hasOwn(raw.ceremony, 'value') || typeof raw.ceremony.value !== 'string'
      || !raw.role || !Object.hasOwn(raw.role, 'value') || raw.role.value !== 'source' && raw.role.value !== 'target') invalid();
    const journal = codec.captureJournal(raw.ceremony.value, raw.role.value, value); reads.check();
    if (journals.has(journal.ceremony)) invalid(); journals.set(journal.ceremony, journal);
  }
  if (proposedJournals.length !== count || journals.size !== index.entries.length) invalid(); reads.check();
  const input = args.meta; reads.check(); if (!isPlainObject(input) || Object.getOwnPropertySymbols(input).length) invalid();
  const meta: Record<string, string | null> = Object.create(null); let mutations = 0;
  for (const name in input) {
    if (!Object.hasOwn(input, name)) continue;
    reads.check(); if (++mutations > DEVICE_SETUP_MAX_READS || name.length > 256) large();
    const property = Object.getOwnPropertyDescriptor(input, name);
    if (!property || !Object.hasOwn(property, 'value') || !property.enumerable) invalid();
    const value: unknown = property.value;
    if (typeof value !== 'string' && value !== null || !name.startsWith(DEVICE_SETUP_META_PREFIX) || !isSealedMetaName(name)) invalid();
    if (typeof value === 'string' && value.length > DEVICE_SETUP_ENTRY_MAX_SEALED_CHARS) large();
    meta[name] = value;
  }
  Object.freeze(meta); reads.check();
  const expected = new Map<string, ExpectedEntry>([[DEVICE_SETUP_INDEX_META_NAME, { kind: 'index' }]]);
  const add = (name: string, entry: ExpectedEntry): void => {
    reads.check(); if (expected.has(name)) invalid();
    // One real namespace scan precedes one metadata read for each future entry.
    if (expected.size >= DEVICE_SETUP_MAX_READS - 1 || name.length > 256) large(); expected.set(name, entry);
  };
  for (const entry of index.entries) {
    const journal = journals.get(entry.id); if (!journal || journal.role !== entry.role) invalid();
    add(codec.journalName(entry.id, entry.role), { kind: 'journal', journal });
    for (const proof of journal.proofs) for (let chunk = 0; chunk < proof.chunks; chunk++) {
      add(codec.proofName(entry.id, entry.role, proof, chunk), { kind: 'chunk', journal, proof, chunk });
    }
  }
  // Reopening requires the same already-proven seed/protected context as this actual loader.
  if (layout.before.admitted + 1 + expected.size > DEVICE_SETUP_MAX_READS) large();
  const sizes = new Map(layout.sizes.map(({ name, bytes }) => [name, bytes]));
  for (const [name, value] of Object.entries(meta)) {
    if (value === null) { if (!sizes.delete(name)) invalid(); }
    else { if (!expected.has(name)) invalid(); sizes.set(name, -1); }
  }
  if (sizes.size !== expected.size || [...expected.keys()].some(name => !sizes.has(name))) invalid();
  const originals = new Map(loaded.journals.map(value => [value.journal.ceremony, value.journal]));
  const oldNames = new Set(layout.sizes.map(({ name }) => name)), newParts = new Map<DeviceSetupProofDescriptor, Uint8Array[]>();
  try {
    for (const [name, entry] of expected) {
      reads.check(); const changed = Object.hasOwn(meta, name);
      if (!changed) {
        if (entry.kind === 'index' && JSON.stringify(index) !== JSON.stringify(loaded.index)
          || entry.kind === 'journal' && JSON.stringify(entry.journal) !== JSON.stringify(originals.get(entry.journal.ceremony))) invalid();
        if (entry.kind === 'chunk') {
          const original = originals.get(entry.journal.ceremony);
          if (original?.role !== entry.journal.role
            || JSON.stringify(original.proofs.find(proof => proof.slot === entry.proof.slot)) !== JSON.stringify(entry.proof)) invalid();
        }
        continue;
      }
      const stored = meta[name]; if (typeof stored !== 'string') invalid();
      const charge = (bytes: number): void => { reads.charge(bytes); sizes.set(name, bytes); };
      if (entry.kind === 'index') {
        if (JSON.stringify(codec.openIndex(stored, charge)) !== JSON.stringify(index)) invalid();
      } else if (entry.kind === 'journal') {
        const { journal } = entry;
        if (JSON.stringify(codec.openJournal(journal.ceremony, journal.role, stored, charge)) !== JSON.stringify(journal)) invalid();
      } else {
        // Descriptor-addressed proof chunks are immutable. A changed proof gets new names and
        // all its chunks, allowing complete digest verification before any prefix is written.
        if (oldNames.has(name)) invalid();
        const { journal, proof, chunk } = entry, bytes = codec.openChunk(journal.ceremony, journal.role, proof, chunk, stored, charge);
        let parts = newParts.get(proof); if (!parts) newParts.set(proof, parts = []); parts.push(bytes);
      }
    }
    for (const [proof, parts] of newParts) {
      reads.check(); const joined = codec.joinProof(proof, parts); Uint8Array.prototype.fill.call(joined, 0);
    }
    let openedBytes = layout.before.opened;
    for (const [name, bytes] of sizes) {
      reads.check(); if (!Number.isSafeInteger(bytes) || bytes < 0) invalid(); openedBytes += wireBytes(name) + bytes;
      if (openedBytes > DEVICE_SETUP_OPEN_MAX_BYTES) large();
    }
    reads.check(); return Object.freeze({ meta, openedBytes });
  } finally { for (const parts of newParts.values()) for (const bytes of parts) Uint8Array.prototype.fill.call(bytes, 0); }
}

