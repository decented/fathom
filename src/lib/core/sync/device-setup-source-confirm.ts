import { utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import type { Snapshot } from '../pipeline/rebuild';
import { buildModel } from '../model/model';
import type { SessionInternals } from '../pipeline/save';
import { META, type Store } from '../store/store';
import { applyToRows } from '../store/write';
import type { SessionWorkGuard } from './session-work-guard';
import { prepareDeviceSetupSave } from './device-setup-prepare-save';
import { prepareDeviceSetupSourceConfirmPlan } from './device-setup-source-confirm-plan';
import { captureDeviceSetupSourceInventory } from './device-setup-source-inventory';
import { captureDeviceSetupSourceJournal, checkDeviceSetupSourceIndex, deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';
import { proveDeviceSetupSource } from './device-setup-source-proof';
import { prepareDeviceSetupMetadataWrite } from './device-setup-store';
import { setupErasureHoldName, setupErasureHoldValue } from '../pipeline/setup-erasure-hold';
import { failSourceState, refuseErasureHistory, withDeviceSetupSourceWork, type DeviceSetupSourceInput } from './device-setup-source-work';

export interface KnownDeviceSetupSourceBound {
  readonly kind: 'bound'; readonly fact: string; readonly head: string; readonly frontier: string; readonly refold: 'pending' | 'applied';
}
export type DeviceSetupSourceConfirmInput = DeviceSetupSourceInput & {
  source: SessionInternals;
  candidate(extra: readonly VerifiedEvent[], guard: SessionWorkGuard): Promise<Snapshot | null>;
  /** Private scalar handoff only, called immediately after actual raw commit success. */
  known(result: KnownDeviceSetupSourceBound): void;
  /** Actual session invokes adopted only after its own guarded Snapshot assignment. */
  refold(guard: SessionWorkGuard): Promise<void>;
  adopted(): void;
};

/** First binding/spent-code transaction only. Root ciphertext staging is a fresh later operation. */
export async function confirmDeviceSetupSource(args: DeviceSetupSourceConfirmInput, handle: unknown): Promise<KnownDeviceSetupSourceBound> {
  let known: KnownDeviceSetupSourceBound | null = null;
  args.scope.check(); args.check(); const { leases } = args, lease = leases.candidate(handle);
  if (!lease?.candidate) failSourceState('state-not-ready');
  const candidate = lease.candidate;
  try {
    return await withDeviceSetupSourceWork(args, async work => {
      const caller = (): void => {
        work.caller();
        if (!known && leases.candidate(handle) !== lease) failSourceState('state-not-ready');
      };
      const current = (): void => { caller(); work.current(); };
      const select = () => work.transcripts.find(value => value.source.journal.ceremony === lease.id && value.source.state.sequence === lease.sequence);
      const selected = select();
      if (!selected || selected.source.state.phase !== 'candidate' || selected.source.state.candidate?.device !== candidate.device
        || selected.source.state.candidate.inner !== candidate.inner) failSourceState('state-not-ready');
      const { journal, state, qr } = selected.source;
      const fresh = await proveDeviceSetupSource({ ...args, reads: work.reads, scope: work.resources, check: caller }); current();
      // A barrier that appeared since issue stops the binding here, before it commits (02 §3).
      refuseErasureHistory(fresh.barriers);
      const plan = prepareDeviceSetupSourceConfirmPlan({ snapshot: args.snapshot, proof: fresh, person: args.person, device: args.device.pubkey,
        target: candidate.device, rng: args.rng, check: current });
      const source = new Proxy(args.source, { get(target, property, receiver) {
        if (property === 'snapshot') return () => plan.before;
        return Reflect.get(target, property, receiver);
      } });
      const prepared = await prepareDeviceSetupSave({ requests: plan.requests, source, rawStore: args.rawStore, reads: work.reads,
        resources: work.resources, check: caller, candidate: args.candidate }); current();
      if (!prepared.ok) failSourceState('state-not-ready');
      const fact = plan.checkCandidate(prepared.snapshot, prepared.events);
      // Project only canonical proposed ordinary rows over a fresh actual read. This is a
      // precommit trial, never durable credit; every provider/read keeps the same budget.
      const projected = new Proxy(args.rawStore, { get(target, property, receiver) {
        if (property === 'readAll') return async () => {
          const method = target.readAll; current(); const rows = await method.call(target); current(); return applyToRows(rows, prepared.write);
        };
        return Reflect.get(target, property, receiver);
      } }) as Store;
      const after = await proveDeviceSetupSource({ ...args, snapshot: prepared.snapshot, rawStore: projected,
        reads: work.reads, scope: work.resources, check: caller }); current();
      refuseErasureHistory(after.barriers);
      plan.checkCandidate({ ...prepared.snapshot, ledger: after.ledger, model: buildModel(after.ledger) }, prepared.events);
      if (after.head !== fresh.head || after.binding !== fresh.binding || after.digest !== fresh.digest
        || JSON.stringify(after.roots.map(root => [root.vault, root.fp])) !== JSON.stringify(fresh.roots.map(root => [root.vault, root.fp]))) failSourceState('state-not-ready');
      await work.maintain(work.now()); current();
      const still = select(); if (!still || still.source.state.phase !== 'candidate') failSourceState('state-not-ready');
      const binding = { fact, head: qr.head, frontier: after.digest }, delivery = { head: after.head, frontier: after.digest };
      const revision = deviceSetupSourceDeliveryRevision(journal, state.candidate!, binding, delivery);
      const text = JSON.stringify({ v: 1, sourceBinding: after.binding, roots: after.roots.map(root => ({ vault: root.vault, fp: root.fp, outgoing: null })) });
      const bytes = utf8(text); let inventory: ReturnType<typeof work.codec.sealProof>;
      try { inventory = work.codec.sealProof(lease.id, 'source', 'inventory', revision, bytes); } finally { bytes.fill(0); }
      const next = work.codec.captureJournal(lease.id, 'source', { ...journal, proofs: [...journal.proofs, inventory.proof],
        state: { ...state, phase: 'bound', binding, delivery } });
      captureDeviceSetupSourceInventory(text, captureDeviceSetupSourceJournal(next, work.codec, current), work.chain, current);
      const journals = work.loaded.journals.map(value => value.journal.ceremony === lease.id ? next : value.journal);
      checkDeviceSetupSourceIndex(work.loaded.index, journals.map(value => captureDeviceSetupSourceJournal(value, work.codec, current)), work.codec, current);
      const meta = { ...inventory.meta, [work.codec.journalName(lease.id, 'source')]: work.codec.sealJournal(lease.id, 'source', next) };
      const proposal = prepareDeviceSetupMetadataWrite({ loaded: work.loaded, index: work.loaded.index, journals, meta, reads: work.reads, codec: work.codec });
      if (prepared.write.blobs || prepared.write.parked || prepared.write.deleted || prepared.write.events?.del || prepared.write.outbox?.del
        || Object.keys(prepared.write.meta ?? {}).some(name => ![META.counter, META.highWater, META.latestRelaySec].includes(name as typeof META.counter))) failSourceState('invalid-local-state');
      const pending = Object.freeze({ kind: 'bound' as const, fact, head: qr.head, frontier: binding.frontier, refold: 'pending' as const });
      const bookkeeping = leases.prepareBound(lease, binding);
      current(); const commit = args.rawStore.commit; current();
      const at = work.now(); current();
      if (at < work.loaded.index.highWater || at >= qr.expiresAt) { await work.maintain(at); failSourceState('state-not-ready'); }
      // Erasure waits on this source until the new device has what was sent, or 24 hours (02 §3): the hold is written with the binding, so no settle sits between them. Its start is on the relay-clamped clock.
      const relay = await work.reads.read(() => { const read = args.rawStore.meta; current(); return read.call(args.rawStore, META.latestRelaySec); }); current();
      const relaySec = relay !== null && /^\d{1,16}$/.test(relay) ? Number(relay) : null;
      const write = { ...prepared.write, meta: { ...prepared.write.meta, ...proposal.meta, [setupErasureHoldName(candidate.device)]: setupErasureHoldValue(at, relaySec) } };
      await commit.call(args.rawStore, write);
      known = pending; // No checks/callbacks between actual success and immutable known durability.
      args.known(pending);
      leases.bound(lease, bookkeeping);
      current();
      prepared.guard.checkCandidate = snapshot => { current(); if (!snapshot) failSourceState('state-not-ready'); plan.checkCandidate(snapshot, prepared.events); };
      prepared.guard.afterAdopt = () => { args.adopted(); current(); };
      await args.refold(prepared.guard); current();
      known = Object.freeze({ ...pending, refold: 'applied' as const }); return known;
    }, 'before-action', 'with-bound');
  } catch (error) { if (known) return known; throw error; }
}
