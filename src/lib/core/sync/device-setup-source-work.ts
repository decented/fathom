import type { DeviceKey } from '../events/fact-event';
import type { KeyRing } from '../keys/keyring';
import { DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import type { EndpointCodec } from './outbox';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, KeyStore, Rng } from '../ports';
import type { Store } from '../store/store';
import type { EpochKeyPrimitives } from './device-epoch-state';
import { captureDeviceSetupChain } from './device-setup-chain';
import { createDeviceSetupMetadata, type DeviceSetupJournal } from './device-setup-metadata';
import { captureDeviceSetupSourceJournal, checkDeviceSetupSourceIndex } from './device-setup-source-journal';
import type { createDeviceSetupSourceLeases } from './device-setup-source-leases';
import { assertDeviceSetupSourceAdmission } from './device-setup-source-proof';
import { captureDeviceSetupSourceTranscript } from './device-setup-source-transcript';
import { captureDeviceSetupSourceBoundTranscript, checkDeviceSetupSourceBoundSet } from './device-setup-source-bound-transcript';
import { openDeviceSetupSourceVault } from './device-setup-source-vault';
import { DeviceSetupReads, loadDeviceSetupMetadata, prepareDeviceSetupMetadataWrite } from './device-setup-store';

export class DeviceSetupSourceStateError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'clock-rollback' | 'scope-too-large' | 'capacity' | 'state-not-ready' | 'removal-pending' | 'unread-wrap' | 'unsupported-history') { super(reason); }
}
export function failSourceState(reason: DeviceSetupSourceStateError['reason']): never { throw new DeviceSetupSourceStateError(reason); }
function fail(reason: DeviceSetupSourceStateError['reason']): never { return failSourceState(reason); }
/** Until the deletion history can be sent (02 §3, Ruling 3, 10 Nov 2026), a source that holds any erasure barrier, event or blob row alike (the packet's own test), adds no device. */
export function refuseErasureHistory(barriers: readonly unknown[]): void { if (barriers.length) fail('unsupported-history'); }
type Leases = ReturnType<typeof createDeviceSetupSourceLeases>;
type Lease = ReturnType<Leases['issued']>;
export type DeviceSetupSourceInput = {
  snapshot: Snapshot; person: string; device: DeviceKey; actual: KeyRing; keyStore: KeyStore; keyPrimitives: EpochKeyPrimitives;
  rawStore: Store; seed: { readonly anchor: string; readonly familyId: string; readonly records: string }; chain: readonly string[];
  clock: Clock; rng: Rng; leases: Leases; scope: OpeningScope; check(): void;
  /** The family's endpoint canonicalization, when composed: the packet's re-root hold judges receipts by endpoint id (M4 task 6). */
  endpoints?: EndpointCodec;
};
async function openSourceState(args: DeviceSetupSourceInput, resources: OpeningScope, reads: DeviceSetupReads,
  logical: () => void, current: () => void, admission: 'unconfirmed-only' | 'with-bound') {
  const { snapshot, person, device, rawStore, leases } = args;
  current(); assertDeviceSetupSourceAdmission({ snapshot, person, device, check: current });
  const chain = captureDeviceSetupChain(args.chain, args.seed.anchor, args.seed.familyId, current);
  if (chain.pin.head !== snapshot.ledger.record.eventId || chain.records.length !== snapshot.records.length
    || chain.records.some((record, index) => record.eventId !== snapshot.records[index]!.eventId)) fail('state-not-ready');
  const vault = await openDeviceSetupSourceVault({ seed: args.seed, keyStore: args.keyStore, rawStore, rng: args.rng, resources, reads, check: logical }); current();
  const codec = createDeviceSetupMetadata({ device, person, vault, scope: resources, check: logical });
  const audit = (loaded: Awaited<ReturnType<typeof loadDeviceSetupMetadata>>) => {
    const transcripts = loaded.journals.map(stored => {
      current(); if (stored.journal.role !== 'source') fail('state-not-ready');
      const transcript = captureDeviceSetupSourceTranscript({ stored, device, codec, scope: resources, check: logical });
      if (transcript.source.state.phase !== 'bound') return Object.freeze({ ...transcript, kind: 'unconfirmed' as const });
      if (admission !== 'with-bound') fail('state-not-ready');
      const bound = captureDeviceSetupSourceBoundTranscript({ stored, device, codec, scope: resources, check: logical });
      return Object.freeze({ ...bound, kind: 'bound' as const });
    });
    checkDeviceSetupSourceBoundSet(transcripts.filter(value => value.kind === 'bound'), current);
    checkDeviceSetupSourceIndex(loaded.index, transcripts.map(value => value.source), codec, current); return transcripts;
  };
  let loaded = await loadDeviceSetupMetadata(reads, codec); current(); let transcripts = audit(loaded);
  const commit = async (meta: Readonly<Record<string, string | null>>): Promise<void> => {
    current(); const method = rawStore.commit; current(); await method.call(rawStore, { meta: { ...meta } }); current();
  };
  /** A confirmed set-up can't be carried on for a device that has been cut, and needn't be for one writing facts of its own: it has what was sent. Otherwise it stays, since a restart may still carry it on. */
  let writers: Set<string> | null = null;
  const boundFinished = (target: string): boolean => {
    const binding = snapshot.ledger.devices.get(target);
    if (binding && (binding.cut !== null || binding.cuts.length > 0)) return true;
    writers ??= new Set([...snapshot.ledger.facts.values()].filter(fact => snapshot.model.acceptedFactIds.has(fact.id)).map(fact => fact.author));
    return writers.has(target);
  };
  /** A set-up is in flight while a stored source journal is `issued` or `candidate`: leases live only in memory and a journal without its own is retired at the next maintenance, so the stored journals alone say it (Ruling 5, 02 §3). */
  const inFlight = (): boolean => transcripts.some(value => value.source.state.phase === 'issued' || value.source.state.phase === 'candidate');
  /** For the read-only paths, which write nothing and never retire a journal: only a stored unconfirmed journal whose lease is live in this session counts, so a code left open when the process was killed (its lease died with it) can't lock the screen that would end it. The next maintaining action retires it, with one refusal if the clock is still behind (V-02). */
  const inFlightLive = (): boolean => transcripts.some(value => (value.source.state.phase === 'issued' || value.source.state.phase === 'candidate') && leases.byId(value.source.journal.ceremony, value.source.state.sequence) !== null);
  /** A reading before `highWater` that must still refuse, as the read-only paths judge it: only with a set-up in flight. With none, `highWater` has nothing left to protect (no lease or code to stretch) and the next maintenance lowers it. */
  const rolledBack = (observed: number): boolean => observed < loaded.index.highWater && inFlightLive();
  const maintain = async (observed: number): Promise<void> => {
    // Ruling 5: with nothing in flight an earlier reading lowers `highWater` to it, so a clock set forward once doesn't lock set-up until real time catches up.
    const lowering = observed < loaded.index.highWater && !inFlight(), rollback = observed < loaded.index.highWater && !lowering;
    if (rollback) leases.revoke();
    const journals: DeviceSetupJournal[] = [], meta: Record<string, string | null> = Object.create(null);
    let changed = observed > loaded.index.highWater || lowering;
    for (const transcript of transcripts) {
      current(); const { source } = transcript, { state, journal, qr } = source;
      // Prune an already-aborted expired source, and a bound one with nothing left to do; never an active journal. When lowering, also an aborted one issued after the reading: its code
      // can never return (codes carry the never-lowered sequence), and the journal check then never sees it above the lower `highWater`.
      if (!rollback && (state.phase === 'aborted' && (observed >= qr.expiresAt || lowering && qr.issuedAt > observed) || state.phase === 'bound' && boundFinished(state.candidate!.device))) {
        meta[codec.journalName(journal.ceremony, 'source')] = null;
        for (const proof of journal.proofs) for (let chunk = 0; chunk < proof.chunks; chunk++) meta[codec.proofName(journal.ceremony, 'source', proof, chunk)] = null;
        changed = true; continue;
      }
      if (state.phase === 'issued' || state.phase === 'candidate') {
        const active = leases.byId(journal.ceremony, state.sequence), expired = observed >= qr.expiresAt;
        if (rollback || expired || !active) {
          if (active) leases.retire(active);
          const next = codec.captureJournal(journal.ceremony, 'source', { ...journal, state: { ...state, phase: 'aborted',
            abort: rollback ? 'clock-rollback' : expired ? 'expired' : 'retired' } });
          journals.push(next); meta[codec.journalName(journal.ceremony, 'source')] = codec.sealJournal(journal.ceremony, 'source', next); changed = true; continue;
        }
      }
      journals.push(journal);
    }
    if (changed) {
      const keep = new Set(journals.map(journal => journal.ceremony));
      const index = codec.captureIndex({ ...loaded.index, highWater: lowering ? observed : Math.max(loaded.index.highWater, observed), entries: loaded.index.entries.filter(entry => keep.has(entry.id)) });
      checkDeviceSetupSourceIndex(index, journals.map(journal => captureDeviceSetupSourceJournal(journal, codec, current)), codec, current);
      meta[DEVICE_SETUP_INDEX_META_NAME] = codec.sealIndex(index);
      await commit(prepareDeviceSetupMetadataWrite({ loaded, index, journals, meta, reads, codec }).meta);
      loaded = await loadDeviceSetupMetadata(reads, codec); current(); transcripts = audit(loaded);
    }
    if (rollback) fail('clock-rollback');
  };

  return { chain, codec, get loaded() { return loaded; }, get transcripts() { return transcripts; }, maintain, rolledBack, boundFinished, commit,
    async reload(): Promise<void> { loaded = await loadDeviceSetupMetadata(reads, codec); current(); transcripts = audit(loaded); } };
}
type SourceState = Awaited<ReturnType<typeof openSourceState>>;
export type DeviceSetupSourceWork = SourceState & {
  resources: OpeningScope; reads: DeviceSetupReads; current(): void; logical(): void; caller(): void; now(check?: () => void): number;
  expose(lease: Lease, expiresAt: number, highWater: number): void;
};
/** Caller owns actual native writer/import and exact session scope for this whole promise. */
export async function withDeviceSetupSourceWork<T>(args: DeviceSetupSourceInput, run: (work: DeviceSetupSourceWork) => Promise<T>,
  maintenance: 'before-action' | 'explicit' = 'before-action', admission: 'unconfirmed-only' | 'with-bound' = 'unconfirmed-only'): Promise<T> {
  const resources = new OpeningScope(), reads = new DeviceSetupReads(args.rawStore, args.scope, () => args.check());
  const caller = (): void => { args.scope.check(); args.check(); };
  const logical = (): void => { caller(); reads.check(); };
  const current = (): void => { resources.check(); logical(); resources.check(); };
  const now = (check = current): number => {
    check(); const clock = args.clock; check(); const method = clock.nowSeconds; check(); const value = method.call(clock); check();
    if (!Number.isSafeInteger(value) || value < 0) fail('invalid-local-state'); return value;
  };
  let state: SourceState | null = null;
  const exposure: { value: { lease: Lease; expiresAt: number; highWater: number } | null } = { value: null };
  try {
    let result: T;
    try {
      state = await openSourceState(args, resources, reads, logical, current, admission); current();
      if (maintenance === 'before-action') await state.maintain(now());
      result = await run({ ...state, get loaded() { return state!.loaded; }, get transcripts() { return state!.transcripts; },
        resources, reads, current, logical, caller, now,
        expose(lease, expiresAt, highWater) { exposure.value = { lease, expiresAt, highWater }; current(); } });
    } finally { resources.cancel(); await reads.drain(); }
    const selected = exposure.value;
    if (selected) {
      const exposedAt = now(logical);
      if (exposedAt < Math.max(state!.loaded.index.highWater, selected.highWater)) { args.leases.revoke(); fail('clock-rollback'); }
      if (exposedAt >= selected.expiresAt || args.leases.byId(selected.lease.id, selected.lease.sequence) !== selected.lease) fail('state-not-ready');
    }
    logical(); return result;
  } catch (error) { const selected = exposure.value; if (selected) args.leases.retire(selected.lease); throw error; }
}
