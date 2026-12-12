import type { FamilyRecord, KeyStore, Snapshot, VerifiedEvent } from '../core';
import { type ChildPorts, ask, liveFathom, readRecordSlot, type RecordSlot, runGuarded, signAndSaveVersion, trackedFlow } from './child-profile';
import { CorruptValue, listDeviceName, readSealedJson, writeSealedJson } from './key-names';
import { nextRecord } from './records';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

// Listing a member's new device (spec 02 §2 "Recovery also removes the key it replaces"; 01 §3 `devices`; M2 plan Task 10 fixes).
//
// A restore or a re-key binds a NEW device key to a person and removes the key it replaces, but only the managing guardian signs record versions. When the person
// is the managing guardian, the re-key signs the version itself as the last step of the recovery (rekey.ts: the recovery is the confirmation). Otherwise the
// managing guardian's profile notices a bound device of a member that the accepted record does not list, and offers to list it: the person confirms in Fathom
// (spec 01 §2), then one record version adds the key to `devices[person]`. Keys already listed stay listed, removed ones too (they are kept for history).
// Being listed binds nothing (02 §2): the list is only the family's directory of keys to fetch facts from.

/** One bound device of a member that the accepted record does not list. */
export interface ListableDevice {
  person: string;
  /** The member's name in the record. */
  name: string;
  device: string;
}

/**
 * A device a `devices` hello offers for listing (spec 02 §2, 06 §5 (d); M4 task 11b): another device of a member, or the member's own new device (self-binding),
 * told the managing guardian's identity. The device may not be bound here yet (its `device` fact is sealed under the member's tier), so the offer carries the
 * hello's evidence. `id` is the hello's inner event: a declined offer is not asked again for that hello, and a new hello is a new offer. Kept in memory by the
 * Runtime; the hello's wrap stays unsettled while its offer is pending, so a reload brings it back.
 */
export interface DeviceOffer extends ListableDevice { id: string; declined: boolean; evidence?: { deviceFact: VerifiedEvent; batch: VerifiedEvent } }
export type DeviceOffers = Map<string, DeviceOffer>;

/**
 * Whether a hello's offer still stands against what this device holds now (spec 02 §2): the member is in the record, the record does not list the device yet, the
 * member's identity has not removed it, its binding is not contested, and a binding held here is the member's own and not removed. An offer is judged when its hello
 * is, but the person's confirmation can come long after; knowledge arriving meanwhile ends it (a stale offer is never confirmed or signed).
 */
export function offerStands(snap: Snapshot, record: FamilyRecord, offer: DeviceOffer): boolean {
  if (![...record.guardians, ...record.children].some((m) => m.pubkey === offer.person)) return false;
  if ((record.devices[offer.person] ?? []).includes(offer.device)) return false;
  if (snap.ledger.identityCuts(offer.device, offer.person).length > 0 || snap.ledger.conflicts.has(offer.device)) return false;
  const bound = snap.ledger.devices.get(offer.device);
  return !bound || (bound.person === offer.person && bound.by === null);
}

/** The offers that still stand (`offerStands`; declined or not: `nextToList` decides). */
function liveOffers(snap: Snapshot, record: FamilyRecord, offers: DeviceOffers | undefined): ListableDevice[] {
  if (!offers) return [];
  const names = new Map([...record.guardians, ...record.children].map((m) => [m.pubkey, m.name]));
  return [...offers.values()].filter((o) => offerStands(snap, record, o)).map((o) => ({ person: o.person, name: names.get(o.person)!, device: o.device }));
}

/**
 * The devices the accepted record should list and does not: bound to a member of the record (a guardian or a child), not removed, not in `devices[person]`.
 * Pure: from the snapshot. Sorted by person then device, so every run takes them in the same order.
 */
export function devicesToList(snap: Snapshot, record: FamilyRecord): ListableDevice[] {
  const names = new Map([...record.guardians, ...record.children].map((m) => [m.pubkey, m.name]));
  const out: ListableDevice[] = [];
  for (const [device, b] of snap.ledger.devices) {
    if (b.by !== null) continue;
    const name = names.get(b.person);
    if (name === undefined || (record.devices[b.person] ?? []).includes(device)) continue;
    out.push({ person: b.person, name, device });
  }
  return out.sort((a, b) => (a.person === b.person ? (a.device < b.device ? -1 : 1) : a.person < b.person ? -1 : 1));
}

/**
 * The content of the next record version that lists `device` for `person`, and keeps `keep` listed too if it is not (spec 02 §2: the key a recovery replaced stays
 * listed as removed, for history, 01 §3). Every key already listed stays; nothing is ever dropped from `devices`.
 */
export function listingContent(prev: VerifiedEvent | null, record: FamilyRecord, person: string, device: string, keep: readonly string[] = []): string {
  const listed = record.devices[person] ?? [];
  const next = [...listed, ...keep.filter((k) => !listed.includes(k) && k !== device), ...(listed.includes(device) ? [] : [device])];
  return nextRecord(prev, { devices: { ...record.devices, [person]: next } });
}

/** A record slot kept sealed in a KeyStore under `name` (spec 01 §4: a repeated request is the same event). `get` is current; `put` writes before it returns. */
export async function sealedSlot(ks: KeyStore, name: string): Promise<{ get(): RecordSlot | null; put(s: RecordSlot): Promise<void>; clear(): Promise<void> }> {
  const raw = await readSealedJson(ks, name);
  let cur: RecordSlot | null = null;
  if (raw !== null) {
    if (raw['v'] !== 1) throw new CorruptValue(name);
    cur = readRecordSlot(raw['record']);
  }
  return {
    get: () => cur,
    async put(s) {
      cur = s;
      await writeSealedJson(ks, name, { v: 1, record: { ...s } });
    },
    async clear() {
      cur = null;
      await ks.delete(name);
    },
  };
}

export type ListDevicePorts = Pick<ChildPorts, 'clock' | 'confirm' | 'checkpoint' | 'onError'>;

/** Attests a listed self-bound device of another guardian (core `attestGuardianDevice`), against the record version that listed it. Best effort: the hello that
 * carried the evidence is judged again on its next try (device-hello.ts), which attests too. */
export async function attestListed(host: Pick<SessionHost, 'fathom' | 'profile'>, signal: AbortSignal, listed: string, member: string, evidence: { deviceFact: VerifiedEvent; batch: VerifiedEvent }): Promise<void> {
  const f = liveFathom(host, signal), head = f.snapshot()?.records.at(-1);
  if (!head || head.eventId !== listed || member === host.profile.person) return;
  await f.attestGuardianDevice({ expectedRecord: head.eventId, member, deviceFact: evidence.deviceFact, batch: evidence.batch });
}

const FLOW = 'list-device';

/**
 * The managing guardian's profile lists the devices members bound that the record does not list (spec 02 §2). For each, one at a time: the person is asked in
 * Fathom (`list-device`, spec 01 §2), then one record version is signed and its `family` fact saved. A device the person declines is not asked about again in this
 * session (`declined` is the session's). Only the managing guardian's profile acts; for anyone else it is a no-op. Returns `done` when nothing is left to list,
 * `waiting` while the signer is asleep or the session closes (nothing counted), `refused` for a refusal shown once.
 */
export function runListDevices(host: SessionHost, ports: ListDevicePorts, signal: AbortSignal, declined: Set<string>, offers?: DeviceOffers): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, FLOW, signal, (s) => runGuarded(() => listAll(host, ports, s, declined, offers), ports, s));
}

/** The next device to ask about: a bound device the record does not list, or one a `devices` hello offers (spec 02 §2), not declined. */
function nextToList(snap: Snapshot, record: FamilyRecord, declined: ReadonlySet<string>, offers: DeviceOffers | undefined): ListableDevice | undefined {
  const seen = new Set<string>();
  // A device a hello offers is declined for that hello only; any other, for the session.
  const asked = (device: string): boolean => { const offer = offers?.get(device); return offer ? offer.declined : declined.has(device); };
  return [...devicesToList(snap, record), ...liveOffers(snap, record, offers)].filter((d) => !asked(d.device) && !seen.has(d.device) && !!seen.add(d.device))[0];
}

/** Whether there is anything for `runListDevices` to do: this profile's person manages the family and a member's bound device is unlisted and not declined. */
export function hasDevicesToList(snap: Snapshot | null, person: string, declined: ReadonlySet<string>, offers?: DeviceOffers): boolean {
  const record = snap?.records.at(-1);
  if (!snap || !record || (record.handoverTo ?? record.managing) !== person) return false;
  return nextToList(snap, record, declined, offers) !== undefined;
}

async function listAll(host: SessionHost, ports: ListDevicePorts, signal: AbortSignal, declined: Set<string>, offers: DeviceOffers | undefined): Promise<PendingOutcome> {
  for (let n = 0; n < 64; n++) {
    const f = liveFathom(host, signal);
    const snap = f.snapshot();
    const record = snap?.records.at(-1);
    if (!snap || !record || (record.handoverTo ?? record.managing) !== host.profile.person) return { status: 'done' };
    // An offer the world has moved past (its device removed or contested, listed since) is dropped, not asked about.
    if (offers) for (const [device, offer] of offers) if (!offerStands(snap, record, offer)) offers.delete(device);
    const next = nextToList(snap, record, declined, offers);
    if (next === undefined) return { status: 'done' };
    const slotName = listDeviceName(next.device);
    const slot = await sealedSlot(host.keyStore, slotName);
    // The device is judged again just before the person is asked, and again just before the version is signed: the confirmation can take as long as the person does.
    const stands = (): boolean => {
      const fresh = liveFathom(host, signal).snapshot(), current = fresh?.records.at(-1);
      if (!fresh || !current || (current.handoverTo ?? current.managing) !== host.profile.person) return false;
      const offer = offers?.get(next.device);
      return devicesToList(fresh, current).some((d) => d.device === next.device) || (offer !== undefined && offerStands(fresh, current, offer));
    };
    const drop = async (): Promise<void> => {
      offers?.delete(next.device);
      if (slot.get()?.wire === null) await slot.clear();
    };
    if (!stands()) { await drop(); continue; }
    // spec 01 §2: a record version after first run is confirmed in Fathom first, naming the change. A template kept for the next version was confirmed before.
    const kept = slot.get();
    if (kept === null || kept.version !== record.version + 1) {
      const yes = await ask(ports.confirm({ kind: 'list-device', name: next.name, person: next.person, device: next.device }, signal), signal);
      if (!yes) {
        // A dialog dismissed because the session closed answers "no" too: that is not the person declining (the confirmation contract, confirm.ts).
        if (signal.aborted) return { status: 'waiting', cause: 'working' };
        // A hello's offer is declined for that hello only: a new hello from the member's device is asked again.
        const offer = offers?.get(next.device);
        if (offer) offer.declined = true; else declined.add(next.device);
        continue;
      }
    }
    if (!stands()) { await drop(); continue; }
    const signed = await signAndSaveVersion(host, ports, signal, slot, (prev, rec) => listingContent(prev, rec, next.person, next.device), 'list-device');
    await slot.clear();
    // M4 task 11c, the two-step join step 3: another guardian's self-bound device, now listed, is attested from its hello's evidence, so this device's `family`
    // tier reaches it before its binding can fold here. The core judges the evidence again; a refusal only means the ordinary fan-out waits for the binding.
    const evidence = offers?.get(next.device)?.evidence;
    if (evidence) await attestListed(host, signal, signed.id, next.person, evidence);
    offers?.delete(next.device);
    await ports.checkpoint?.('after-effect:list-device');
  }
  return { status: 'done' };
}
