import { HEX64, utf8 } from '../bytes';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import { parseWire } from '../events/wire';
import type { Clock, Rng } from '../ports';
import { outboxKeyOf, type EventRow, type OutboxRow, type Store } from '../store/store';
import { DEVICE_SETUP_INDEX_META_NAME } from '../keys/meta-seal';
import { captureDeviceSetupSourceBoundTranscript } from './device-setup-source-bound-transcript';
import { prepareDeviceSetupSourceDeliveryBasis } from './device-setup-source-delivery-basis';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged, inspectDeviceSetupSourceHeld } from './device-setup-source-held';
import { buildDeviceSetupRoot } from './device-setup-message';
import { checkDeviceSetupSourceIndex, captureDeviceSetupSourceJournal } from './device-setup-source-journal';
import { proveDeviceSetupSource } from './device-setup-source-proof';
import { prepareDeviceSetupMetadataWrite } from './device-setup-store';
import { failSourceState, withDeviceSetupSourceWork, type DeviceSetupSourceInput } from './device-setup-source-work';
import { buildRecordWrap, wireDigest } from './record-wrap';

export interface KnownDeviceSetupSourceStaged {
  readonly kind: 'staged'; readonly fact: string; readonly head: string; readonly frontier: string;
  readonly added: number; readonly retained: number; readonly pending: number;
}
type StageInput = DeviceSetupSourceInput & { known(result: KnownDeviceSetupSourceStaged): void };
function wipe(value: unknown): void {
  if (value instanceof Uint8Array) { try { Uint8Array.prototype.fill.call(value, 0); } catch { /* detached provider bytes */ } }
}

/** Local blocked ciphertext only. The caller owns the actual native writer and all physical
 * drains. A binding fact selects one retained journal; it grants no current authority. */
export async function stageDeviceSetupSource(args: StageInput, fact: string, maxWraps: number): Promise<KnownDeviceSetupSourceStaged | { kind: 'ignored' }> {
  if (!HEX64.test(fact) || !Number.isSafeInteger(maxWraps) || maxWraps < 1 || maxWraps > 32) failSourceState('invalid-local-state');
  let known: KnownDeviceSetupSourceStaged | null = null;
  try {
    return await withDeviceSetupSourceWork(args, async work => {
      const current = work.current;
      const select = () => work.transcripts.find(value => value.kind === 'bound' && value.source.state.binding!.fact === fact);
      if (!select()) return { kind: 'ignored' as const };
      await work.maintain(work.now()); current();
      // Retired just now: its device has finished or been removed, so this set-up has ended, the same answer as a journal already gone.
      const selected = select(); if (!selected) return { kind: 'ignored' as const }; if (selected.kind !== 'bound') failSourceState('state-not-ready');
      const closingRead = args.rawStore.readAll; current(); const closingDeleted = args.rawStore.deletedRows; current();
      let captured: ReturnType<typeof captureDeviceSetupSourceHeld> | null = null;
      const store = new Proxy(args.rawStore, { get(target, property, receiver) {
        if (property === 'readAll') return async () => {
          const method = target.readAll; current(); const raw = await method.call(target); current();
          captured = captureDeviceSetupSourceHeld(raw, current, work.reads.charge); return captured;
        };
        return Reflect.get(target, property, receiver);
      } }) as Store;
      const prove = () => proveDeviceSetupSource({ ...args, rawStore: store, reads: work.reads, scope: work.resources, check: work.caller });
      const fresh = await prove(); current();
      const plan = prepareDeviceSetupSourceDeliveryBasis({ bound: selected, proof: fresh, currentChain: work.chain, check: current });
      const bounds = work.transcripts.filter(value => value.kind === 'bound');
      if (!captured) failSourceState('invalid-local-state');
      const held = inspectDeviceSetupSourceHeld({ rows: captured, bounds, barriers: fresh.barriers, check: current });
      const closeProof = async (proof: Awaited<ReturnType<typeof prove>>, observed: ReturnType<typeof captureDeviceSetupSourceHeld>) => {
        const barriers = captureDeviceSetupSourceBarriers(proof.barriers, current);
        const rows = captureDeviceSetupSourceHeld(await work.reads.read(() => { current(); return closingRead.call(args.rawStore); }), current, work.reads.charge);
        const finalBarriers = captureDeviceSetupSourceBarriers(await work.reads.read(() => { current(); return closingDeleted.call(args.rawStore); }), current);
        current(); if (!deviceSetupSourceHeldUnchanged(observed, rows, barriers, finalBarriers, current)) failSourceState('state-not-ready');
        return inspectDeviceSetupSourceHeld({ rows, bounds, barriers: finalBarriers, check: current });
      };
      // The ceremony no longer stages a `{ kind: "directory" }` hello (M4 task 11c): the managing guardian reads the `devices` hello the identity lane sends
      // (`ensureDevicesHellos`, task 11b), and nothing ever published or read this one. One a retained journal still holds (staged before) is retired here, with
      // its queue row, and that journal's directory slot is rewritten without it: the selected journal's on this pass (its fresh basis has none when the
      // basis changed, so the old one is among the prior ids), every other bound journal's alongside it.
      const legacy = bounds.filter(bound => bound.source.state.binding!.fact !== fact && bound.directory?.hello);
      const helloId = (wire: string): string => { current(); const event = verifySignedEvent(parseWire(wire)); if (!event) failSourceState('invalid-local-state'); return event.id; };
      const retiring = [...plan.priorOuterIds, ...(!plan.changed && plan.directory.hello ? [helloId(plan.directory.hello.wire)] : []),
        ...legacy.map(bound => helloId(bound.directory!.hello!.wire))];
      const retirement = held.retirement(retiring);
      const roots = plan.inventory.roots.map(root => ({ ...root }));
      const records = plan.directory.records.map(record => ({ ...record }));
      let rootBytes = 0, recordBytes = 0;
      const events: EventRow[] = [], queues: OutboxRow[] = [];
      const rng: Rng = { bytes(size) {
        current(); if (size !== 4 && size !== 32) failSourceState('invalid-local-state');
        const method = args.rng.bytes; current(); const raw: unknown = method.call(args.rng, size);
        let owned: Uint8Array | null = null;
        try {
          current(); if (!(raw instanceof Uint8Array)) failSourceState('invalid-local-state');
          const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(raw) as number;
          if (length !== size) failSourceState('invalid-local-state');
          owned = new Uint8Array(size); Uint8Array.prototype.set.call(owned, raw); current();
          const result = owned; work.resources.defer(() => { wipe(result); }); owned = null; return result;
        } finally {
          wipe(raw); wipe(owned);
        }
      } };
      const clock: Clock = { nowSeconds: () => work.now() };
      const ports = { device: args.device, rng, clock, scope: work.resources, check: current };
      const put = (built: { event: VerifiedEvent; wire: string }): void => {
        current(); held.assertUnused(built.event.id); const at = work.now();
        events.push({ id: built.event.id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: at });
        queues.push({ id: outboxKeyOf({ type: 'event', ref: built.event.id }), type: 'event', ref: built.event.id, relays: {}, createdAt: at });
      };
      for (let index = 0; index < roots.length && events.length < maxWraps; index++) {
        const row = roots[index]!; if (row.outgoing) continue;
        const root = fresh.roots[index]; if (!root || root.vault !== row.vault || root.fp !== row.fp) failSourceState('state-not-ready');
        const built = buildDeviceSetupRoot({ ...ports, recipient: selected.source.state.candidate!.device,
          vault: row.vault, root: root.bytes, recipientBinding: fact }); current();
        if (built.bytes > 1024 * 1024 - rootBytes) break;
        put(built); rootBytes += built.bytes; row.outgoing = { inner: built.inner.id, wire: built.wire };
      }
      for (let index = 0; index < records.length && events.length < maxWraps; index++) {
        const row = records[index]!; if (row.wire) continue;
        const built = buildRecordWrap({ ...ports, recipient: selected.source.state.candidate!.device, record: plan.chain.events[index]! }); current();
        if (built.bytes > 2 * 1024 * 1024 - recordBytes) break;
        put(built); recordBytes += built.bytes; row.wire = built.wire;
      }
      const retained = roots.filter(row => row.outgoing).length + records.filter(row => row.wire).length;
      const result = Object.freeze({ kind: 'staged' as const, fact, head: plan.delivery.head, frontier: plan.delivery.frontier,
        added: events.length, retained, pending: roots.length + records.length - retained });
      if (!events.length && !plan.changed && !retiring.length) { await closeProof(fresh, captured); current(); return result; }
      const { journal, state } = selected.source, meta: Record<string, string | null> = Object.create(null);
      const proofsOf = (ceremony: string) => new Map(work.loaded.journals.find(value => value.journal.ceremony === ceremony)!.proofs);
      const proofs = [...journal.proofs], proofBytes = proofsOf(journal.ceremony);
      const replaceIn = (ceremony: string, proofs: typeof journal.proofs[number][], proofBytes: Map<string, Uint8Array>,
        slot: 'inventory' | 'directory' | 'extensions', text: string, revision: string): void => {
        current(); const previous = proofs.find(value => value.slot === slot), bytes = utf8(text);
        try {
          if (previous && previous.revision === revision && previous.bytes === bytes.length && previous.digest === wireDigest(text)) return;
          if (previous) {
            proofs.splice(proofs.indexOf(previous), 1);
            for (let index = 0; index < previous.chunks; index++) meta[work.codec.proofName(ceremony, 'source', previous, index)] = null;
          }
          const sealed = work.codec.sealProof(ceremony, 'source', slot, revision, bytes);
          proofs.push(sealed.proof); Object.assign(meta, sealed.meta);
          const owned = new Uint8Array(bytes); work.resources.defer(() => { owned.fill(0); }); proofBytes.set(slot, owned);
        } finally { bytes.fill(0); }
      };
      const replace = (slot: 'inventory' | 'directory' | 'extensions', text: string, revision: string): void => replaceIn(journal.ceremony, proofs, proofBytes, slot, text, revision);
      replace('inventory', JSON.stringify({ ...plan.inventory, roots }), plan.revision);
      replace('directory', JSON.stringify({ v: 1, records, hello: null }), plan.revision);
      if (plan.extensions.length) replace('extensions', JSON.stringify(plan.extensions), plan.delivery.head);
      const next = work.codec.captureJournal(journal.ceremony, 'source', { ...journal, proofs: proofs.sort((a, b) => a.slot < b.slot ? -1 : 1), state: { ...state, delivery: plan.delivery } });
      captureDeviceSetupSourceBoundTranscript({ stored: { journal: next, proofs: proofBytes }, device: args.device, codec: work.codec, scope: work.resources, check: current });
      // Every other retained journal holding a legacy hello: the same journal, its directory slot rewritten without the hello under its own revision.
      const rewritten = new Map<string, typeof next>([[journal.ceremony, next]]);
      for (const bound of legacy) {
        const other = bound.source.journal, otherProofs = [...other.proofs], otherBytes = proofsOf(other.ceremony);
        const slot = otherProofs.find(value => value.slot === 'directory'); if (!slot) failSourceState('invalid-local-state');
        replaceIn(other.ceremony, otherProofs, otherBytes, 'directory', JSON.stringify({ v: 1, records: bound.directory!.records, hello: null }), slot.revision);
        const updated = work.codec.captureJournal(other.ceremony, 'source', { ...other, proofs: otherProofs.sort((a, b) => a.slot < b.slot ? -1 : 1) });
        captureDeviceSetupSourceBoundTranscript({ stored: { journal: updated, proofs: otherBytes }, device: args.device, codec: work.codec, scope: work.resources, check: current });
        meta[work.codec.journalName(other.ceremony, 'source')] = work.codec.sealJournal(other.ceremony, 'source', updated);
        rewritten.set(other.ceremony, updated);
      }
      const at = work.now(); if (at < work.loaded.index.highWater) { await work.maintain(at); failSourceState('clock-rollback'); }
      const index = work.codec.captureIndex({ ...work.loaded.index, highWater: Math.max(work.loaded.index.highWater, at) });
      const journals = work.loaded.journals.map(value => rewritten.get(value.journal.ceremony) ?? value.journal);
      checkDeviceSetupSourceIndex(index, journals.map(value => captureDeviceSetupSourceJournal(value, work.codec, current)), work.codec, current);
      meta[DEVICE_SETUP_INDEX_META_NAME] = work.codec.sealIndex(index);
      meta[work.codec.journalName(journal.ceremony, 'source')] = work.codec.sealJournal(journal.ceremony, 'source', next);
      const proposal = prepareDeviceSetupMetadataWrite({ loaded: work.loaded, index, journals, meta, reads: work.reads, codec: work.codec });
      const commit = args.rawStore.commit; current(); const committedAt = work.now();
      if (committedAt < index.highWater) { await work.maintain(committedAt); failSourceState('clock-rollback'); }
      // Reprove current authority AND exact old ciphertext ownership after every builder and
      // metadata/method/clock callback. No existing proof alone authorizes retry or deletion.
      const final = await prove(); current();
      const finalBasis = prepareDeviceSetupSourceDeliveryBasis({ bound: selected, proof: final, currentChain: work.chain, check: current });
      if (finalBasis.revision !== plan.revision || !captured) failSourceState('state-not-ready');
      const finalHeld = await closeProof(final, captured); current();
      finalHeld.retirement(retiring); for (const event of events) finalHeld.assertUnused(event.id);
      current();
      await commit.call(args.rawStore, { events: { ...retirement.events, put: events }, outbox: { ...retirement.outbox, put: queues }, meta: proposal.meta });
      known = result; args.known(result); return result;
    }, 'explicit', 'with-bound');
  } catch (error) { if (known) return known; throw error; }
}
