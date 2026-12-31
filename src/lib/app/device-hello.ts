import { HEX64 } from '../core';
import { batchHash, parseBatch } from '../core/batches/batch';
import { type VerifiedEvent, verifySignedEvent } from '../core/events/event';
import { allowedSigners } from '../core/family/record';
import { parseWire } from '../core/events/wire';
import { isPlainObject } from '../core/facts/content';
import { liveFathom, runGuarded } from './child-profile';
import { listDeviceName } from './key-names';
import { attestListed, type DeviceOffers, sealedSlot } from './list-device';
import type { SessionHost } from './runtime-ports';
import type { WrapDependency } from './wrap-router';

/** What the managing guardian's device made of a `devices` hello (06 §5 (d)). `done`: the record lists the device, the person declined this hello's offer, or the hello
 * is not one this device acts on (not managing, not a `devices` hello, a sender or device bound to someone else or removed); `waiting`: knowledge this device does not
 * hold yet may change the answer, with `on` naming what the inbox waits on (spec 05 §6: the wrap is judged again at the next pass once that changes): the sending
 * device or the new device is not bound here yet (the inbox's `sender` dependency, with the member's vault), or the old devices' identity removals have not arrived
 * (`removals`: they come as facts, with no new record version); or the offer to list the device is waiting for the person (spec 02 §2: the confirmation is in
 * Fathom), and with no `on` the inbox waits on the accepted record. A self-binding device that takes the place of removed ones and isn't bound here waits on `removals` with its offer too:
 * its facts are fetched meanwhile, and after a reopening, which forgets the offer, the hello is read again. */
export type DeviceHelloOutcome = { status: 'done' } | { status: 'waiting'; on?: WrapDependency };

/** A read `devices` hello. `selfBinding`: the self-binding form (spec 02 §2, 06 §5 (d)), the device's own `device` fact and the identity batch covering it. */
export interface DevicesHello { id: string; sender: string; member: string; add: string; selfBinding?: { deviceFact: VerifiedEvent; batch: VerifiedEvent } }

const signedOf = (raw: unknown): VerifiedEvent | null => {
  try { return verifySignedEvent(parseWire(JSON.stringify(raw))); } catch { return null; }
};

/**
 * The `devices` hello's signed inner event, one `p` tag (the managing guardian's identity), signed by `from`: `{ kind: "devices", member, add: [device] }` after a
 * camera flow (the sender is another device of the member), or with `device_fact` and `batch` from a self-binding device (the sender is the added device itself):
 * then `device_fact` must be a kind-4460 fact signed by that device and `batch` a kind-4461 batch for that device whose hashes cover the fact's id. Whose
 * identity signed the batch is the caller's to judge (`listHelloDevice`).
 */
export function readDevicesHello(inner: string, from: string): DevicesHello | null {
  const event = verifySignedEvent(parseWire(inner));
  if (!event || event.kind !== 4467 || event.pubkey !== from || event.tags.length !== 1 || event.tags[0]![0] !== 'p') return null;
  let value: unknown;
  try { value = JSON.parse(event.content); } catch { return null; }
  if (!isPlainObject(value) || value['kind'] !== 'devices') return null;
  const member = value['member'], add = value['add'], keys = Object.keys(value).length;
  if (typeof member !== 'string' || !HEX64.test(member) || !Array.isArray(add) || add.length !== 1 || typeof add[0] !== 'string' || !HEX64.test(add[0])) return null;
  if (add[0] === member) return null;
  if (keys === 3) return add[0] === event.pubkey ? null : { id: event.id, sender: event.pubkey, member, add: add[0] };
  if (keys !== 5 || add[0] !== event.pubkey || !Object.hasOwn(value, 'device_fact') || !Object.hasOwn(value, 'batch')) return null;
  const deviceFact = signedOf(value['device_fact']), batchEvent = signedOf(value['batch']);
  const batch = batchEvent ? parseBatch(batchEvent) : null;
  if (!deviceFact || deviceFact.kind !== 4460 || deviceFact.pubkey !== add[0] || !batch || batch.device !== add[0]
    || !batch.hashes.includes(batchHash(batch.salt, deviceFact.id))) return null;
  return { id: event.id, sender: event.pubkey, member, add: add[0], selfBinding: { deviceFact, batch: batchEvent! } };
}

/**
 * Whether the record lets `member` bind a device to itself now (spec 02 §2), judged on the accepted chain and the ledger this device holds. `allowed`: the record
 * has never listed a device for them (a first device, an invited guardian's included), or every device it lists for them has been removed by their identity
 * (recovery). `unknown`: a device it lists for them has no identity removal here yet, and one may still arrive. `refused`: an earlier version listed a device for
 * them and none is listed now; no later knowledge changes that.
 */
export function selfBindingStatus(snap: { records: readonly { devices: Record<string, string[]> }[]; ledger: { identityCuts(device: string, person: string): readonly string[] } }, member: string): 'allowed' | 'unknown' | 'refused' {
  const listed = snap.records.at(-1)?.devices[member] ?? [];
  if (listed.length > 0) return listed.every(device => snap.ledger.identityCuts(device, member).length > 0) ? 'allowed' : 'unknown';
  return snap.records.every(record => (record.devices[member] ?? []).length === 0) ? 'allowed' : 'refused';
}

/**
 * The managing guardian's handling of a `devices` hello (spec 06 §5 (d), 02 §2-3; M4 tasks 6 and 11b): a device of a member bound a new device (the camera flow), or
 * the new device bound itself (self-binding), and tells the managing guardian's identity. This judges the hello, and never signs: a device of a member who is
 * not the managing guardian is listed only after the person confirms in Fathom (spec 02 §2, 01 §2), so a hello that stands becomes an offer (`offers`, shown by the
 * list-device flow, `list-device.ts`) and the hello waits until the record lists the device or the person declines it. A decline is for that hello; a new
 * hello is a new offer. Accepted only when the hello's inner event is signed by a device bound, and not removed, to that member, and the new device is bound, and not
 * removed, to that member too (its `device` fact reached this device: being listed binds nothing, 02 §2); or, for a self-binding device whose fact this device
 * cannot read, when the hello's evidence stands (the batch is signed by an identity allowed for the member, and the record lets the member self-bind).
 */
export async function listHelloDevice(host: SessionHost, onError: (error: unknown) => void, signal: AbortSignal, hello: DevicesHello, offers: DeviceOffers, offered: () => void): Promise<DeviceHelloOutcome> {
  let outcome: DeviceHelloOutcome = { status: 'waiting' };
  // A closed session or a missing writer lock waits; the hello is judged again.
  const guarded = await runGuarded(async () => { outcome = await judge(host, signal, hello, offers, offered); return { status: 'done' }; }, { onError }, signal);
  return guarded.status === 'done' ? outcome : { status: 'waiting' };
}

/** The hello is settled. Its own offer ends with it, so a stale offer does not survive to be confirmed; the person's decline of this very hello stays, which keeps the hello from being offered again, and another hello's offer is that hello's to judge (the list-device flow checks any offer again before it asks). */
function settle(offers: DeviceOffers, hello: DevicesHello): DeviceHelloOutcome {
  const offer = offers.get(hello.add);
  if (offer?.id === hello.id && !offer.declined) offers.delete(hello.add);
  return { status: 'done' };
}

async function judge(host: SessionHost, signal: AbortSignal, hello: DevicesHello, offers: DeviceOffers, offered: () => void): Promise<DeviceHelloOutcome> {
  const snap = liveFathom(host, signal).snapshot(), record = snap?.records.at(-1);
  if (!snap || !record) return { status: 'waiting' };
  if ((record.handoverTo ?? record.managing) !== host.profile.person) return settle(offers, hello);
  const person = [...record.guardians, ...record.children].find(member => member.pubkey === hello.member);
  if (!person) return settle(offers, hello);
  if ((record.devices[hello.member] ?? []).includes(hello.add)) {
    await (await sealedSlot(host.keyStore, listDeviceName(hello.add))).clear();
    // M4 task 11c: a listed self-bound device of another guardian is attested from this hello's evidence (the two-step join, step 3), whichever of this
    // person's devices listed it; the core refuses anything that does not stand.
    if (hello.selfBinding && record.guardians.some(guardian => guardian.pubkey === hello.member)) await attestListed(host, signal, record.eventId, hello.member, hello.selfBinding);
    return settle(offers, hello);
  }
  // A removal by the member's identity ends the device for good, bound here yet or not.
  if (snap.ledger.identityCuts(hello.add, hello.member).length > 0) return settle(offers, hello);
  // Spec 02 §2, 06 §5 (d), M4 task 11b: a self-binding device. Its `device` fact is sealed under the member's own tier, which this device may not read yet, so the
  // hello's evidence decides: the batch signed by the member's identity covers the fact the device signed, and the record lets the member self-bind. The old devices'
  // identity removals may not have reached this device yet: then the answer waits for them. Being listed binds nothing (02 §2): every device still judges the binding
  // itself once it fetches the device's facts by the key this version lists.
  if (hello.selfBinding) {
    if (!record.guardians.some(guardian => guardian.pubkey === hello.member)) return settle(offers, hello);
    if (!allowedSigners(record, hello.member).has(hello.selfBinding.batch.pubkey)) return settle(offers, hello);
    const status = selfBindingStatus(snap, hello.member);
    if (status === 'refused') return settle(offers, hello);
    if (status === 'unknown') return { status: 'waiting', on: { on: 'removals', member: hello.member } };
    const bound = snap.ledger.devices.get(hello.add);
    if (snap.ledger.conflicts.has(hello.add) || (bound && (bound.person !== hello.member || bound.by !== null))) return settle(offers, hello);
  } else for (const device of [hello.sender, hello.add]) {
    const binding = snap.ledger.devices.get(device);
    if (!binding) {
      const vault = record.vaults.find(entry => entry.pubkey === hello.member);
      return vault ? { status: 'waiting', on: { on: 'sender', device, vaultId: vault.vaultId } } : { status: 'waiting' };
    }
    if (binding.person !== hello.member || binding.by !== null || snap.ledger.conflicts.has(device)) return settle(offers, hello);
  }
  const offer = offers.get(hello.add), asked: DeviceHelloOutcome = hello.selfBinding && hello.member !== host.profile.person && (record.devices[hello.member] ?? []).length > 0 && !snap.ledger.devices.has(hello.add)
    ? { status: 'waiting', on: { on: 'removals', member: hello.member } } : { status: 'waiting' };
  if (offer?.id === hello.id) return offer.declined ? { status: 'done' } : asked;
  offers.set(hello.add, { id: hello.id, person: hello.member, name: person.name, device: hello.add, declined: false, ...(hello.selfBinding ? { evidence: hello.selfBinding } : {}) });
  offered();
  return asked;
}
