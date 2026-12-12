import { batchHash, parseBatch } from '../batches/batch';
import { type VerifiedEvent, verifySignedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { buildDevicesHello } from '../keys/root-lock';
import { liveBinding } from '../keys/device-root';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, Rng } from '../ports';
import { outboxKeyOf, type EventRow, type OutboxRow } from '../store/store';
import { helloMarkerName, helloNamingKey, helloProofName, type HelloProof } from './hello-publication-evidence';
import { wireDigest } from './record-wrap';

export type EnsureDevicesHellosResult =
  | { kind: 'stored'; count: number }
  | { kind: 'refused'; reason: 'not-writer' | 'no-family' | 'stale-record' | 'not-mode2' | 'not-member' | 'sender-not-bound' };

/** The identity batch covering `fact` (spec 02 §2: a self-bound device's `device` fact counts once a batch signed by the identity covers it), from this device's
 * own `batch` facts (06 §4: a batch travels embedded in a `batch` fact, byte for byte). */
export function coveringBatch(snapshot: Snapshot, device: string, factId: string): VerifiedEvent | null {
  for (const fact of snapshot.ledger.facts.values()) {
    if (fact.author !== device || fact.content.type !== 'batch') continue;
    const raw = fact.content.set?.['batch'];
    let event: VerifiedEvent | null = null;
    try { event = verifySignedEvent(parseWire(JSON.stringify(raw))); } catch { event = null; }
    const batch = event ? parseBatch(event) : null;
    if (batch && batch.device === device && batch.hashes.includes(batchHash(batch.salt, factId))) return event;
  }
  return null;
}

/**
 * The `devices` hellos this device owes the managing guardian (spec 06 §5 (d), 02 §2–3; M4 task 11b): for every device bound live to this person that the
 * accepted record does not list yet and whose `device` fact this device wrote (the new device it bound after a camera flow, or itself when it bound itself), one
 * hello to the managing guardian's identity (the hand-over target while one is pending), stored once (a marker per device). A self-binding hello carries the
 * device's own `device` fact and the identity batch covering it. In mode 2, on an adult's device that is not the managing guardian's (the managing guardian lists
 * its own devices directly, 02 §2). Returns the rows to commit; nothing is written here.
 */
export async function planDevicesHellos(args: {
  snapshot: Snapshot; device: DeviceKey; person: string; rng: Rng; clock: Clock;
  marker(name: string): Promise<string | null>; wire(id: string): Promise<string | null>;
}): Promise<{ events: EventRow[]; queue: OutboxRow[]; meta: Record<string, string> } | EnsureDevicesHellosResult> {
  const { snapshot, device, person } = args, record = snapshot.ledger.record;
  if (record.storage.mode !== 2) return { kind: 'refused', reason: 'not-mode2' };
  if (!record.guardians.some(guardian => guardian.pubkey === person)) return { kind: 'refused', reason: 'not-member' };
  const recipient = record.handoverTo ?? record.managing;
  const out = { events: [] as EventRow[], queue: [] as OutboxRow[], meta: {} as Record<string, string> };
  if (recipient === person) return out;
  const sender = liveBinding(snapshot, device.pubkey, person);
  if (!sender) return { kind: 'refused', reason: 'sender-not-bound' };
  const listed = new Set(record.devices[person] ?? []);
  const key = helloNamingKey(device.secretKey);
  try {
    for (const [add, bound] of snapshot.ledger.devices) {
      if (bound.person !== person || listed.has(add) || bound.cut !== null || bound.cuts.length > 0 || snapshot.ledger.conflicts.has(add)) continue;
      if (snapshot.ledger.facts.get(bound.bindingFactId)?.author !== device.pubkey) continue;
      const marker = helloMarkerName(key, person, add);
      if (await args.marker(marker) !== null) continue;
      let selfBinding: { deviceFact: VerifiedEvent; batch: VerifiedEvent } | undefined;
      if (add === device.pubkey) {
        const wire = await args.wire(bound.bindingFactId), fact = wire === null ? null : verifySignedEvent(parseWire(wire));
        const batch = fact ? coveringBatch(snapshot, device.pubkey, fact.id) : null;
        // Without its covering batch the binding would not stand anywhere: nothing to say yet (the batch is asked for at once, 02 §2).
        if (!fact || !batch) continue;
        selfBinding = { deviceFact: fact, batch };
      }
      const wrap = buildDevicesHello({ device, recipient, member: person, add, ...(selfBinding ? { selfBinding } : {}), rng: args.rng, clock: args.clock });
      const wire = wireJson(wrap), now = args.clock.nowSeconds();
      out.events.push({ id: wrap.id, wire, kind: wrap.kind, author: wrap.pubkey, v: null, c: null, authored: false, storedAt: now });
      out.queue.push({ id: outboxKeyOf({ type: 'event', ref: wrap.id }), type: 'event', ref: wrap.id, relays: {}, createdAt: now });
      const proof: HelloProof = { v: 1, tuple: ['devices-hello', 1, record.familyId, person, device.pubkey, recipient, add], wrapId: wrap.id, wireDigest: wireDigest(wire), senderBinding: sender.binding };
      out.meta[helloProofName(key, wrap.id)] = JSON.stringify(proof);
      out.meta[marker] = JSON.stringify(wrap.id);
    }
  } finally { key.fill(0); }
  return out;
}
