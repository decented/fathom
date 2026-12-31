import type { VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { Clock, Rng } from '../ports';
import { outboxKeyOf, type EventRow, type OutboxRow } from '../store/store';
import { recordFanoutGuard } from './record-fanout';
import { recordFanoutIntentName, recordFanoutProofName, type RecordFanoutIntent, type RecordFanoutProof, type RecordFanoutRecipient, type RecordFanoutTuple } from './record-fanout-evidence';
import { retainedRecordNamingKey } from './retained-origin-scope';
import { buildRecordWrap, RecordFanoutError, RECORD_CHUNK_MAX_BYTES, recordSourceWire, wireDigest } from './record-wrap';

// Every version of the family record reaches whoever is owed the newest (spec 05 §5). A device takes a version in only after the one before it, and holds keys that show a version it lacks, so one
// that is never sent keeps a phone from everything after it. The newest version is the ordinary fan-out's (record-fanout.ts). Here: whether an older version's copy is still wanted
// (`olderRecordCopy`, for the publication proof and retirement), and the older copies this device still owes (`planOwedRecordVersions`). Both use the fan-out's own sealed intent and proof, with
// the older version named in them. The intent stays once the relays have the copy, and is what says that this device needn't send that version there again.

/**
 * What to do with this device's copy of an accepted version older than the newest: `wanted` still goes out, `gone` never will again. It is gone when the family is no longer in mode 2 (the
 * farewell sends the earlier versions its own way, record-history.ts), when this person doesn't manage the family any more, or when the version isn't in the accepted chain; and when the one it
 * is for is no longer a guardian, or a device no longer listed, removed, or bound again. A binding that can't be read or is contested says nothing: the copy waits.
 */
export function olderRecordCopy(snapshot: Snapshot, tuple: RecordFanoutTuple, senderBinding: string, recipientBinding: string | null): 'wanted' | 'gone' {
  const { ledger, records } = snapshot, record = ledger.record, [, , , recordId, person, sender, role, key] = tuple;
  if (record.storage.mode !== 2 || record.managing !== person || !records.some((value) => value.eventId === recordId)) return 'gone';
  const rebound = (device: string, owner: string, held: string | null): boolean => {
    const binding = ledger.conflicts.has(device) ? undefined : ledger.devices.get(device);
    return binding !== undefined && (binding.person !== owner || binding.cut !== null || binding.cuts.length > 0 || held !== null && binding.bindingFactId !== held);
  };
  if (rebound(sender, person, senderBinding)) return 'gone';
  if (role === 'guardian-identity') return record.guardians.some((guardian) => guardian.pubkey === key) ? 'wanted' : 'gone';
  const owner = [...record.guardians, ...record.children].find((member) => (record.devices[member.pubkey] ?? []).includes(key));
  return owner === undefined || rebound(key, owner.pubkey, recipientBinding) ? 'gone' : 'wanted';
}

/** So many versions right before the one that first lists a device are owed together with it (below). A device that made more without ever sending one, and is then replaced, leaves the others apart. */
const BEFORE_FIRST_LISTED = 4;

/** At most this much is made per call; the caller asks again before each staging round until nothing is owed. */
export interface OwedRecordVersions { events: EventRow[]; queue: OutboxRow[]; meta: Record<string, string> }

/**
 * The copies of older versions this device owes, oldest first. A listed device with a binding that counts gets each version after the one it was set up with that this device hasn't made a copy of:
 * a device that bound itself names that version in its own `device` fact (02 §2); one set up from another device names none, so it gets them all. Never a removed device, nor this one. A guardian's
 * identity, and a listed device whose binding can't be read here, get only what lies after the first version this device did make a copy of for them: no history goes out on those grounds.
 * One version more where this device bound itself in the place of another of its person's (a restore, a new sign-in): the one that first lists it, and so each after it. It tells the others who this
 * device is, and they take in nothing that follows without it, so it mustn't depend on a copy having been made before the next change. It goes to every guardian it names, and to the phone the newest
 * version lists for them, whether or not it lists that phone itself: that one needs it just as much.
 * And the `BEFORE_FIRST_LISTED` right before that one, each to the guardians it names itself and to the same phone of theirs: the device that made them is gone, perhaps before it had sent them, so nobody
 * else can be relied on to. Counted from the version that first lists this device, however old the one is that this device names. Who has them already takes no notice.
 */
export async function planOwedRecordVersions(args: {
  snapshot: Snapshot; chain: readonly VerifiedEvent[]; device: DeviceKey; person: string; rng: Rng; clock: Clock; max: number;
  marker(name: string): Promise<string | null>;
}): Promise<OwedRecordVersions> {
  const { snapshot, chain, device, person } = args, record = snapshot.ledger.record, out: OwedRecordVersions = { events: [], queue: [], meta: {} };
  const older = snapshot.records.slice(0, -1);
  if (record.storage.mode !== 2 || older.length === 0 || args.max <= 0) return out;
  const scope = new OpeningScope();
  try {
    let current: ReturnType<typeof recordFanoutGuard>;
    // A refusal here is the ordinary fan-out's too, which reports it.
    try { current = recordFanoutGuard({ snapshot: () => snapshot, person, device, open: () => true, writable: () => true, scope }, record.eventId); }
    catch (error) { if (error instanceof RecordFanoutError) return out; throw error; }
    const key = retainedRecordNamingKey(device, scope, () => scope.check());
    const tupleOf = (recordId: string, to: Pick<RecordFanoutRecipient, 'role' | 'key'>): RecordFanoutTuple => ['family-record', 1, record.familyId, recordId, person, device.pubkey, to.role, to.key];
    const made = async (recordId: string, to: RecordFanoutRecipient): Promise<boolean> => {
      for (const role of to.role === 'guardian-identity' ? ['guardian-identity'] as const : ['device', 'listed-device'] as const) {
        if (await args.marker(recordFanoutIntentName(key, tupleOf(recordId, { role, key: to.key }))) !== null) return true;
      }
      return false;
    };
    const listedFor = (version: { devices: Readonly<Record<string, readonly string[]>> }, who: string): readonly string[] => version.devices[who] ?? [];
    const names = (version: { guardians: readonly { pubkey: string }[] }, who: string): boolean => version.guardians.some((guardian) => guardian.pubkey === who);
    // Only where the person had a device before: a family's first device, or a joining guardian's, has nobody to tell in this way.
    const own = snapshot.ledger.facts.get(current.senderBinding)?.content.set?.['record_version'], at = snapshot.records.findIndex((version) => listedFor(version, person).includes(device.pubkey));
    // It may be the newest one: that goes out by the ordinary way, and those before it by this.
    const first = typeof own === 'number' && at >= 0 && snapshot.records[at]!.version > own && older.slice(0, at).some((version) => listedFor(version, person).length > 0) ? at : -1;
    const owed: { index: number; to: RecordFanoutRecipient }[] = [];
    for (const to of [...current.recipients, ...current.listed]) {
      if (to.key === device.pubkey) continue;
      const known = to.role === 'device', named = known ? snapshot.ledger.facts.get(to.binding!)?.content.set?.['record_version'] : undefined;
      const owner = to.role === 'guardian-identity' ? to.key : record.guardians.find((guardian) => listedFor(record, guardian.pubkey).includes(to.key))?.pubkey;
      let since = known;
      for (const [index, version] of older.entries()) {
        if (typeof named === 'number' && version.version <= named) continue;
        const before = index < first && index >= first - BEFORE_FIRST_LISTED;
        if (index === first && owner !== undefined && names(version, owner)) since = true;
        // A copy made of one of those says nothing about the next: that one may not name this guardian.
        if (await made(version.eventId, to)) since ||= !before; else if (since || before && owner !== undefined && names(version, owner)) owed.push({ index, to });
      }
    }
    owed.sort((a, b) => a.index - b.index);
    let bytes = 0;
    for (const { index, to } of owed) {
      if (out.events.length >= args.max) break;
      const source = chain[index]!, name = recordFanoutIntentName(key, tupleOf(source.id, to));
      let built: ReturnType<typeof buildRecordWrap>;
      try { built = buildRecordWrap({ record: source, device, recipient: to.key, rng: args.rng, clock: args.clock, scope }); }
      // Too large to send now as it was then: the others still go.
      catch (error) { if (error instanceof RecordFanoutError && (error.reason === 'record-too-large' || error.reason === 'envelope-too-large')) continue; throw error; }
      if (bytes + built.bytes > RECORD_CHUNK_MAX_BYTES) break;
      bytes += built.bytes;
      const id = built.event.id, proofName = recordFanoutProofName(key, id), now = args.clock.nowSeconds(), sourceDigest = wireDigest(recordSourceWire(source)), tuple = tupleOf(source.id, to);
      const intent: RecordFanoutIntent = { v: 1, tuple, sourceDigest, wrapId: id, proofName };
      const proof: RecordFanoutProof = { v: 1, stage: 'staged-no-dispatch', tuple, sourceDigest, wrapId: id, wireDigest: wireDigest(built.wire), senderBinding: current.senderBinding, recipientBinding: to.binding, intentName: name };
      out.events.push({ id, wire: built.wire, kind: 1059, author: built.event.pubkey, v: null, c: null, authored: false, storedAt: now });
      out.queue.push({ id: outboxKeyOf({ type: 'event', ref: id }), type: 'event', ref: id, relays: {}, createdAt: now });
      out.meta[name] = JSON.stringify(intent); out.meta[proofName] = JSON.stringify(proof);
    }
    return out;
  } finally { scope.cancel(); }
}
