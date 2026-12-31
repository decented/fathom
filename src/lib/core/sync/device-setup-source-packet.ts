import { equalBytes, HEX64, toHex } from '../bytes';
import { trustStored, verifySignedEvent, type VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { KIND_REMOVAL_NOTICE } from '../events/notice-shape';
import { openFact, type KeyLookup } from '../events/seal';
import { parseWire, wireJson } from '../events/wire';
import { parseFamilyRecord } from '../family/record';
import { parseEpochId, rootFingerprint, tierKey } from '../keys/vault';
import { outboxKeyOf, type Store } from '../store/store';
import { captureDeviceSetupIngressBatch, DeviceSetupIngressBatchHeld } from './device-setup-ingress-batch';
import { openDeviceWrapSender } from './device-wrap-sender';
import { openDeviceSetupMessage } from './device-setup-message';
import { prepareDeviceSetupSourceDeliveryBasis } from './device-setup-source-delivery-basis';
import { captureDeviceSetupSourceBarriers, captureDeviceSetupSourceHeld, deviceSetupSourceHeldUnchanged, inspectDeviceSetupSourceHeld } from './device-setup-source-held';
import { PACKET_FACT_TYPES } from './device-setup-history-closure';
import { proveDeviceSetupSource, DeviceSetupSourceProofError } from './device-setup-source-proof';
import { failSourceState, refuseErasureHistory, withDeviceSetupSourceWork, type DeviceSetupSourceInput } from './device-setup-source-work';
import { outboxQuorum, type EndpointCodec } from './outbox';
import { eventProof, namedRoots } from './outbox-session';
import { decodeRerootLocksMarker, rerootLocksMarkerName } from './reroot-locks-marker';
import { wireBytes } from './record-wrap';
import { openDeviceRecordEnvelope } from './device-record-envelope';
import { openDeviceEpochEnvelope } from './device-epoch-envelope';

export interface DeviceSetupSourcePacket {
  readonly kind: 'packet'; readonly fact: string; readonly device: string;
  readonly head: string; readonly frontier: string; readonly wires: readonly string[];
  /** The relays the ceremony's QR named (02 §3): where the packet goes over relays (M4 task 6). Data only. */
  readonly relays: readonly string[];
  /** The packet's index wraps to the new device (`device-setup-index.ts`), added by the native reader that holds the device key; never by this read. */
  readonly index?: readonly string[];
}

/** The endpoint ids of the relays a setup QR names: the ids the outbox keys its receipts by (a spelling of a relay is its alias). Without an endpoint codec the
 * spellings stand as the ids. */
export function setupRelayIds(endpoints: EndpointCodec | undefined, relays: readonly string[]): readonly string[] {
  return endpoints ? endpoints.normalize({ mode: 2, relays: [...relays], media: [] }).relays.map(target => target.id) : [...relays];
}

/** The fact types a setup packet names (02 §3). */

/** Data-only local read. The original retained fact selects a journal, never
 * authority. Reprove source, target and complete root/delivery basis, all bound
 * ciphertext custody and whole closing Store/barrier parity. No maintenance,
 * RNG, staging, signer, publication, ACK, ordinary-ready or remote-complete grant.
 * Unsupported barrier/opaque history HOLDS rather than becoming a favorable
 * packet subset; generalized negative-history transfer remains separate. */
export function readDeviceSetupSourcePacket(args: DeviceSetupSourceInput, fact: string): Promise<DeviceSetupSourcePacket | { readonly kind: 'ignored' }> {
  if (typeof fact !== 'string' || !HEX64.test(fact)) failSourceState('invalid-local-state');
  return withDeviceSetupSourceWork(args, async work => {
    let failed = false, failure: unknown;
    const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
    const current = (): void => { if (failed) throw failure; try { work.current(); } catch (error) { throw latch(error); } };
    current(); if (work.rolledBack(work.now(current))) failSourceState('clock-rollback');
    const selected = work.transcripts.find(value => value.kind === 'bound' && value.source.state.binding!.fact === fact);
    if (!selected || selected.kind !== 'bound') return Object.freeze({ kind: 'ignored' as const });
    // Its device has finished or been removed: this set-up has ended, and the next writing step retires its journal. Nothing here proves or sends.
    if (work.boundFinished(selected.source.state.candidate!.device)) return Object.freeze({ kind: 'ignored' as const });
    const captured: { rows: ReturnType<typeof captureDeviceSetupSourceHeld> | null } = { rows: null };
    const store = new Proxy(args.rawStore, { get(target, property, receiver) {
      if (property === 'readAll') return async () => {
        const read = target.readAll; current(); const raw = await read.call(target); current();
        captured.rows = captureDeviceSetupSourceHeld(raw, current, work.reads.charge); return captured.rows;
      };
      return Reflect.get(target, property, receiver);
    } }) as Store;
    const fresh = await proveDeviceSetupSource({ ...args, rawStore: store, reads: work.reads, scope: work.resources, check: current }); current();
    const plan = prepareDeviceSetupSourceDeliveryBasis({ bound: selected, proof: fresh, currentChain: work.chain, check: current });
    refuseErasureHistory(fresh.barriers);
    if (!captured.rows || plan.changed
      || plan.inventory.roots.some(root => !root.outgoing) || plan.directory.records.some(record => !record.wire)) failSourceState('state-not-ready');
    const bounds = work.transcripts.filter(value => value.kind === 'bound'), rows = captured.rows;
    inspectDeviceSetupSourceHeld({ rows, bounds, barriers: fresh.barriers, check: current });
    const outgoing = new Set(bounds.flatMap(bound => bound.outerIds)), queued = new Set(rows.outbox.map(row => row.id)), allowed = new Map(fresh.plans.map(value => [value.vault, value.owner]));
    const places = new Map<string, { vault: string; owner: string }>();
    for (const record of work.chain.records) for (const vault of record.vaults) for (const tier of Object.values(vault.tiers)) {
      current(); const previous = places.get(tier);
      if (previous && (previous.vault !== vault.vaultId || previous.owner !== vault.pubkey)
        && (allowed.has(previous.vault) || allowed.has(vault.vaultId))) failSourceState('invalid-local-state');
      if (allowed.has(vault.vaultId) && allowed.get(vault.vaultId) !== vault.pubkey) failSourceState('invalid-local-state');
      places.set(tier, { vault: vault.vaultId, owner: vault.pubkey });
    }
    const knownRecords = new Set(work.chain.wires), roots = new Map<string, typeof fresh.roots[number]>();
    for (const root of fresh.roots) {
      current(); const id = root.vault + ':' + root.fp.slice(0, 8);
      if (roots.has(id)) throw new DeviceSetupSourceProofError('key-conflict'); roots.set(id, root);
    }
    const keyFor: KeyLookup = (tier, epoch) => {
      try {
        current(); const place = places.get(tier), parsed = parseEpochId(epoch);
        const root = place && allowed.has(place.vault) && parsed ? roots.get(place.vault + ':' + parsed.fp8) : null;
        if (!root) return null; work.reads.charge(32); current(); return tierKey(toHex(root.bytes), epoch, tier);
      } catch (error) { throw latch(error); }
    };
    // The hold's quorum is the outbox's own rule (`outboxQuorum`) over the QR's relays, by their endpoint ids: an `ok` on a relay no longer configured, or on
    // another spelling of one, does not release it. Without an endpoint codec the QR's spellings stand as the ids.
    const queuedEvents = new Map(rows.outbox.filter(row => row.type === 'event').map(row => [row.ref, row]));
    const qrRelayIds = setupRelayIds(args.endpoints, selected.source.qr.relays);
    const taken = (row: typeof rows.outbox[number]): boolean => outboxQuorum(row.relays ?? {}, qrRelayIds).sent;
    let factBytes = 0;
    const seen = new Map<string, string>(), facts = new Map<string, string>(), barred = new Set(fresh.barriers.filter(row => row.type === 'event').map(row => row.id));
    /** A received wrap to this device that carries no knowledge this proof lacks. Anyone may publish a wrap to a device key and it stays in the store (02 §3), so what holds
     * the packet is who sent it, never only what it is: one stranger's event must not stop this device adding devices. Only a sender with authority can carry knowledge.
     * - A wrap this key cannot open: no receiver here can act on it either.
     * - A record: it authenticates itself, so its sender does not matter. Settled when it is in the accepted chain, or when no guardian the accepted record lists signed it, or when
     *   it lost a tie (`lostTie`). Any other signed by any listed guardian holds, not only the managing one: it may be a newer version from a new managing guardian that this device has not caught up to.
     * - Anything else from a device with no uncut binding in the proof's ledger. A sender whose binding has not arrived counts as a wrap that has not arrived, which the source
     *   can never rule out; and the receivers do not act on it until its binding is here.
     * From a bound sender (M4 task 11c: an adult who is not the managing guardian receives other adults' epoch deliveries before it ever sets up another device): an epoch delivery
     * for a tier of a vault the packet does not cover (another adult's; this proof reads only the person's own vaults). The wraps of a set-up stay in the store for good, on both
     * devices: a new device keeps its index and root deliveries, and an existing device's ordinary lanes read the hello its collector already took. A hello names a key and a one-time
     * code and an index names ids: nothing the new device's install reads. A root delivery tells this device nothing when this proof holds exactly that root. Anything else holds. */
    const receivedSettled = (wire: string): boolean => {
      /** Spec 01 §3: at one version, among one signer's records, the lower event id wins, so while the accepted chain holds this signer's lower id at this version the record can
       * never be accepted, whatever else arrives: it is no version this device is behind on, and its wrap stays in the store for good. Nothing wider: a lower id still holds (it may replace the chain's record and has not been taken yet), as does another signer at the same version (it may follow a version not here yet) or a version the chain has no record of. A record that does not read holds.
       * A lower-id tie at an earlier version that would shrink the chain stays held for good: making one takes the signer's own key, and the hold fails closed. */
      const lostTie = (record: VerifiedEvent): boolean => {
        const parsed = parseFamilyRecord(record); current();
        return parsed !== null && work.chain.records.some(kept => kept.version === parsed.version && kept.author === parsed.author && kept.familyId === parsed.familyId && kept.eventId < parsed.eventId);
      };
      const opened = openDeviceWrapSender(wire, args.device, work.resources, current); current();
      if (opened === null) return true;
      if (opened.inner?.kind === 4464) {
        const record = opened.inner;
        if (knownRecords.has(wireJson(record)) || !fresh.ledger.record.guardians.some(member => member.pubkey === record.pubkey)) return true;
        const signed = verifySignedEvent(record);
        if (signed) return lostTie(signed);
      }
      const binding = fresh.ledger.devices.get(opened.sender);
      if (!binding || (binding.cut ?? null) !== null) return true;
      // Only now is it worth checking that the seal is signed by the sender it names: a forged seal claims nothing.
      if (!opened.sealSigned()) return true;
      try {
        const opened = openDeviceEpochEnvelope(wire, args.device, work.resources); current();
        for (const key of opened.keys.values()) key.fill(0);
        const place = places.get(opened.tierId);
        return place !== undefined && place.vault === opened.vaultId && !allowed.has(place.vault);
      } catch { current(); }
      try {
        const opened = openDeviceSetupMessage(wire, args.device, work.resources, current); current();
        if (opened.kind === 'index' || opened.kind === 'hello') return true;
        if (opened.kind !== 'root') return false;
        const held = roots.get(opened.vault + ':' + rootFingerprint(toHex(opened.root)).slice(0, 8));
        try { return held !== undefined && equalBytes(held.bytes, opened.root); } finally { opened.root.fill(0); }
      } catch { current(); return false; }
    };
    for (const source of ['events', 'parked'] as const) for (const row of rows[source]) {
      // Spec 05 §4: this device's own store, so the id is recomputed and the signature is not, until a fact is named below. A large family's store takes time enough without it.
      current(); const event = trustStored(parseWire(row.wire)); current();
      if (!event || event.id !== row.id || event.pubkey !== row.author || wireJson(event) !== row.wire) failSourceState('invalid-local-state');
      const previous = seen.get(event.id); if (previous !== undefined && previous !== row.wire) failSourceState('invalid-local-state'); seen.set(event.id, row.wire);
      const tags = event.kind === 4460 ? readFactTags(event) : null;
      // Anyone may publish a kind 4460, and one whose tags do not read stays parked: it reads as nothing and goes nowhere (a stored row that does not read is this device's own problem).
      if (event.kind === 4460 && !tags) { if (source === 'parked') continue; failSourceState('invalid-local-state'); }
      if (source === 'events') {
        const stored = row as typeof rows.events[number];
        if (stored.kind !== event.kind || stored.v !== (tags?.tierId ?? null) || stored.c !== (tags?.counter ?? null)) failSourceState('invalid-local-state');
      }
      // This device's own notices of removals (02 §4) go to the relays; the new device asks for them there.
      if (event.kind === KIND_REMOVAL_NOTICE) continue;
      if (event.kind === 4464) { if (!knownRecords.has(row.wire)) failSourceState('state-not-ready'); continue; }
      // The ceremony's own wraps are added from its inventory and directory below; no other wrap is the new device's to install (M4 task 6). A wrap this
      // device made to send (it has a queue row: a mode-2 device's record envelopes, epoch deliveries, root locks and hellos) holds nothing it does not
      // know; a wrap to anyone but this device key can never be opened here; a wrap to the person's identity is the identity inbox's (05 §6), which acts
      // on it through the record and the key ring this proof reads. A received wrap to this device key from a sender with authority still holds the packet: it may carry unread knowledge.
      if (event.kind === 1059) {
        const recipients = event.tags.filter(tag => tag[0] === 'p').map(tag => tag[1]);
        if (!outgoing.has(event.id) && !queued.has(outboxKeyOf({ type: 'event', ref: event.id })) && recipients.includes(args.device.pubkey)
          && !receivedSettled(row.wire)) failSourceState('unread-wrap');
        continue;
      }
      if (event.kind !== 4460) failSourceState('state-not-ready');
      // The packet names only the facts the new device's install needs (02 §3, M4 task 6): the `device` and `batch` facts, and the `vault.config` facts, which
      // its install proof reads for every root a vault declares (without them a vault with an earlier root fails `history-not-ready`). The rest of history
      // arrives by ordinary catch-up after setup.
      // Those facts go to the relays as themselves, so only what this device's repair may republish is named (05 §5 Repair, `eventProof`): folded or validly
      // pending facts, never a receive-parked, refused, beyond-cut or not-ledger-accepted one.
      if (source === 'parked') continue;
      const place = places.get(tags!.tierId); if (!place) failSourceState('state-not-ready');
      if (!allowed.has(place.vault)) continue;
      if (eventProof(row as typeof rows.events[number] as never, args.snapshot, barred).kind !== 'fact') continue;
      const opened = openFact(event, keyFor); current(); if (!opened.ok) failSourceState('state-not-ready');
      // What the new device couldn't attribute stays out (02 §3), exactly as the proof left it out; it comes by ordinary catch-up.
      if (!PACKET_FACT_TYPES.has(opened.fact.content.type) || fresh.leftOut.has(event.id)) continue;
      // Only what the packet names counts against its budget: a large family's ordinary entries are not sent.
      const size = wireBytes(row.wire); work.reads.charge(size); current(); factBytes += size;
      if (!verifySignedEvent(event)) failSourceState('invalid-local-state');
      // The outbox's root hold (05 §5 "Gift-wrap publication"): a fact this device wrote that names a root it re-rooted to is not published before every
      // queued lock and delivery of that root has reached quorum; a packet that would name one holds instead (sent again once the outbox has sent them).
      const ledgerFact = event.pubkey === args.device.pubkey ? args.snapshot.ledger.facts.get(event.id) : undefined;
      for (const [vault, fp] of ledgerFact ? namedRoots(ledgerFact.content, args.snapshot) : []) {
        current(); const marker = await work.reads.read(() => { const read = args.rawStore.meta; current(); return read.call(args.rawStore, rerootLocksMarkerName(vault, fp)); }); current();
        if (marker !== null && decodeRerootLocksMarker(marker).some(id => { const queued = queuedEvents.get(id); return queued !== undefined && !taken(queued); })) failSourceState('removal-pending');
      }
      facts.set(event.id, row.wire);
    }
    const wires = [...plan.inventory.roots.map(root => root.outgoing!.wire), ...plan.directory.records.map(record => record.wire!),
      ...[...facts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, wire]) => wire)];
    let batch: ReturnType<typeof captureDeviceSetupIngressBatch>;
    try { batch = captureDeviceSetupIngressBatch(wires, current); }
    catch (error) { if (error instanceof DeviceSetupIngressBatchHeld) failSourceState(error.reason === 'scope-too-large' ? 'scope-too-large' : 'invalid-local-state'); throw error; }
    // The facts were charged one by one as they were named, so that a store with too many stops early: here only the deliveries are left. Charged twice they would halve the packet.
    work.reads.charge(batch.bytes - factBytes); current();
    const beforeBarriers = captureDeviceSetupSourceBarriers(fresh.barriers, current);
    const after = captureDeviceSetupSourceHeld(await work.reads.read(() => { const read = args.rawStore.readAll; current(); return read.call(args.rawStore); }), current, work.reads.charge);
    const afterBarriers = captureDeviceSetupSourceBarriers(await work.reads.read(() => { const read = args.rawStore.deletedRows; current(); return read.call(args.rawStore); }), current);
    if (!deviceSetupSourceHeldUnchanged(rows, after, beforeBarriers, afterBarriers, current)) failSourceState('state-not-ready');
    inspectDeviceSetupSourceHeld({ rows: after, bounds, barriers: afterBarriers, check: current }); current();
    return Object.freeze({ kind: 'packet' as const, fact, device: selected.source.state.candidate!.device,
      head: plan.delivery.head, frontier: plan.delivery.frontier, wires: batch.wires, relays: Object.freeze([...selected.source.qr.relays]) });
  }, 'explicit', 'with-bound');
}
