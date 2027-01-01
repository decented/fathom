import type { FamilyRecord, Fathom, KeyStore, Snapshot, VerifiedEvent } from '../core';
import { batchHash } from '../core/batches/batch';
import { HEX64 } from '../core/bytes';
import { roomForDevice } from '../core/family/device-room';
import { signedOrder } from '../core/sync/hello-keys';
import { type ChildPorts, ask, liveFathom, readRecordSlot, type RecordSlot, runGuarded, signAndSaveVersion, trackedFlow } from './child-profile';
import { CorruptValue, DECLINED_HELLOS_NAME, listDeviceName, readSealedJson, writeSealedJson } from './key-names';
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
 * Runtime; the hello's wrap stays unsettled while its offer is pending, so a reload brings it back. A no is kept (`readDeclinedHellos`), so a reload doesn't undo it.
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

/** Whoever has to list this device, while the accepted record doesn't list it for its person and the device itself is bound live; null otherwise. */
export function waitsForListing(snap: Snapshot, person: string, device: string): { pubkey: string; name: string } | null {
  const record = snap.records.at(-1), bound = snap.ledger.devices.get(device);
  if (!record || record.storage.mode === 1 || bound?.person !== person || bound.cut !== null || (record.devices[person] ?? []).includes(device)) return null;
  const asked = record.guardians.find((g) => g.pubkey === (record.handoverTo ?? record.managing));
  return asked ? { pubkey: asked.pubkey, name: asked.name } : null;
}

/** Whether something is here from the person's `family` tier, by another device than the one asked about, that this device can't open yet: the question says so (02 §2), because it may matter to the answer. */
function unread(snap: Snapshot, asked: ListableDevice): boolean {
  const family = snap.records.at(-1)?.vaults.find((v) => v.pubkey === asked.person)?.tiers.family;
  return family !== undefined && [...snap.ledger.unopened(family)].some((author) => author !== asked.device);
}

/** Whether what added the device was removed since by its person's identity (spec 02 §2): then nobody that counts stands behind it, and the question says so. One that bound itself has nobody else. */
function adderRemoved({ ledger }: Snapshot, { device }: ListableDevice): boolean {
  const bound = ledger.devices.get(device), by = bound && ledger.facts?.get(bound.bindingFactId)?.author, adder = by === undefined || by === device ? undefined : ledger.devices.get(by);
  return adder !== undefined && ledger.identityCuts(by!, adder.person).length > 0;
}

/** The offers that still stand (`offerStands`; declined or not: `toAsk` decides). */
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

/** Hellos kept as declined at most, the last ones: each cost the person one no. One past that is asked about again at worst. */
export const DECLINED_HELLOS_MAX = 64;
/** The hellos the person said no to, on this device: the inbox settles a hello only at a pass after the no, and the app can be closed, or offline, before that. None where the value can't be read. */
export async function readDeclinedHellos(host: Pick<SessionHost, 'keyStore'>): Promise<string[]> {
  const raw = await readSealedJson(host.keyStore, DECLINED_HELLOS_NAME).catch(() => null);
  return raw !== null && raw['v'] === 1 && Array.isArray(raw['ids']) ? (raw['ids'] as unknown[]).filter((id): id is string => typeof id === 'string' && HEX64.test(id)) : [];
}
async function declineHellos(host: Pick<SessionHost, 'keyStore'>, ids: readonly string[]): Promise<void> {
  const before = (await readDeclinedHellos(host)).filter((id) => !ids.includes(id));
  await writeSealedJson(host.keyStore, DECLINED_HELLOS_NAME, { v: 1, ids: [...before, ...ids].slice(-DECLINED_HELLOS_MAX) });
}
/** What the Runtime knows of a device asked about: the hello it is followed for, where its own facts brought the question before that hello did; and it hears of a no once that is kept. */
export interface NoToDevice { messageOf(device: string): string | undefined; ended(device: string): void }

/**
 * The person's answer to `question`, or null where it was taken back: once the device doesn't stand any more (`stands`: its person's identity removed it, nothing binds it here now, or a newer one of
 * theirs comes first), nobody is asked about it, and that is no answer of the person's (spec 02 §2).
 */
async function answerWhile(f: Fathom, stands: () => boolean, signal: AbortSignal, question: (signal: AbortSignal) => Promise<boolean>): Promise<boolean | null> {
  const over = new AbortController(), either = AbortSignal.any([signal, over.signal]);
  const off = f.subscribe((snap) => { if (snap !== null && !signal.aborted && !stands()) over.abort(); });
  try {
    return await ask(question(either), either);
  } catch (e) {
    if (over.signal.aborted && !signal.aborted) return null;
    throw e;
  } finally {
    off();
  }
}

/** Attests a listed self-bound device of another guardian (core `attestGuardianDevice`), against the record version that listed it. Best effort: the hello that
 * carried the evidence is judged again on its next try (device-hello.ts), which attests too. */
export async function attestListed(host: Pick<SessionHost, 'fathom' | 'profile'>, signal: AbortSignal, listed: string, member: string, evidence: { deviceFact: VerifiedEvent; batch: VerifiedEvent }): Promise<void> {
  const f = liveFathom(host, signal), head = f.snapshot()?.records.at(-1);
  if (!head || head.eventId !== listed || member === host.profile.person) return;
  await f.attestGuardianDevice({ expectedRecord: head.eventId, member, deviceFact: evidence.deviceFact, batch: evidence.batch });
}

export const LIST_DEVICE_FLOW = 'list-device';

/**
 * The managing guardian's profile lists the devices members bound that the record does not list (spec 02 §2). For each, one at a time: the person is asked in
 * Fathom (`list-device`, spec 01 §2), then one record version is signed and its `family` fact saved. A device the person declines is not asked about again in this
 * session (`declined` is the session's). Only the managing guardian's profile acts; for anyone else it is a no-op. Returns `done` when nothing is left to list,
 * `waiting` while the signer is asleep or the session closes (nothing counted), `refused` for a refusal shown once.
 */
export function runListDevices(host: SessionHost, ports: ListDevicePorts, signal: AbortSignal, declined: Set<string>, offers?: DeviceOffers, no?: NoToDevice, waiting?: () => boolean): Promise<PendingOutcome> {
  return trackedFlow(host.keyStore, LIST_DEVICE_FLOW, signal, (s) => runGuarded(() => listAll(host, ports, s, declined, offers, no, waiting), ports, s));
}

/** Whether the device bound itself: held here so, or offered with the evidence of it. */
const selfBound = (snap: Snapshot, offers: DeviceOffers | undefined, { device }: ListableDevice): boolean => snap.ledger.devices.get(device)?.selfBound === true || offers?.get(device)?.evidence !== undefined;

/** When a self-bound device joined: the batch the identity signed last of those that cover its own `device` fact. Later work doesn't count, so an old phone still in use doesn't look new. */
function joined(snap: Snapshot, offers: DeviceOffers | undefined, { person, device }: ListableDevice): VerifiedEvent | undefined {
  const evidence = offers?.get(device)?.evidence, fact = snap.ledger.devices.get(device)?.bindingFactId ?? evidence?.deviceFact.id;
  const covering = fact === undefined ? [] : snap.ledger.chainFor(device, person).filter((b) => b.hashes.includes(batchHash(b.salt, fact))).map((b) => b.event);
  return [...(evidence ? [evidence.batch] : []), ...covering].sort(signedOrder).at(-1);
}

/**
 * The devices to ask about, in turn: those the record should list and those a `devices` hello offers (spec 02 §2), not declined. Of one person's, those that
 * bound themselves come first, the newest before the others: once the record lists any other device of the person that isn't removed, one that bound itself doesn't count any more, nor does what it added by
 * camera. A person with none keeps the order, and so do the persons among each other.
 */
function toAsk(snap: Snapshot, record: FamilyRecord, declined: ReadonlySet<string>, offers: DeviceOffers | undefined, room: (device: ListableDevice) => boolean = () => true): ListableDevice[] {
  const seen = new Set<string>();
  // A device a hello offers is declined for that hello only; any other, for the session.
  const asked = (device: string): boolean => { const offer = offers?.get(device); return offer ? offer.declined : declined.has(device); };
  const found = [...devicesToList(snap, record), ...liveOffers(snap, record, offers)].filter((d) => !asked(d.device) && !seen.has(d.device) && !!seen.add(d.device) && room(d));
  for (const person of new Set(found.map((d) => d.person))) {
    const theirs = found.filter((d) => d.person === person), own = theirs.filter((d) => selfBound(snap, offers, d));
    if (own.length === 0 || theirs.length < 2) continue;
    const when = new Map(own.map((d) => [d, joined(snap, offers, d)]));
    // One whose moment is unknown comes after the others.
    const newestFirst = [...own].sort((x, y) => { const a = when.get(x), b = when.get(y); return a && b ? signedOrder(b, a) : Number(!a) - Number(!b); });
    const places = theirs.map((d) => found.indexOf(d)), inTurn = [...newestFirst, ...theirs.filter((d) => !own.includes(d))];
    places.forEach((place, i) => { found[place] = inTurn[i]!; });
  }
  return found;
}

/**
 * Those of `found` to ask about now. While the messages to this person haven't been read since the opening (`waiting`, spec 02 §2), nobody is asked about who has a device that bound itself among them: a newer
 * one's message may be there, and none of that person's others may be listed before it.
 */
function askNow(snap: Snapshot, offers: DeviceOffers | undefined, found: ListableDevice[], waiting: boolean): ListableDevice[] {
  if (!waiting) return found;
  const wait = new Set(found.filter((d) => selfBound(snap, offers, d)).map((d) => d.person));
  return found.filter((d) => !wait.has(d.person));
}

/** Whether there is anything for `runListDevices` to do: this profile's person manages the family and a member's bound device is unlisted, not declined, and to be asked about now (`askNow`). */
export function hasDevicesToList(snap: Snapshot | null, person: string, declined: ReadonlySet<string>, offers?: DeviceOffers, waiting = false): boolean {
  const record = snap?.records.at(-1);
  if (!snap || !record || (record.handoverTo ?? record.managing) !== person) return false;
  return askNow(snap, offers, toAsk(snap, record, declined, offers), waiting).length > 0;
}

async function listAll(host: SessionHost, ports: ListDevicePorts, signal: AbortSignal, declined: Set<string>, offers: DeviceOffers | undefined, no: NoToDevice | undefined, waiting: (() => boolean) | undefined): Promise<PendingOutcome> {
  let full = false, unsaved: string | null = null;
  for (let n = 0; n < 64; n++) {
    const f = liveFathom(host, signal);
    const snap = f.snapshot();
    const record = snap?.records.at(-1);
    if (!snap || !record || (record.handoverTo ?? record.managing) !== host.profile.person) return { status: 'done' };
    // An offer the world has moved past (its device removed or contested, listed since) is dropped, not asked about.
    if (offers) for (const [device, offer] of offers) if (!offerStands(snap, record, offer)) offers.delete(device);
    // One of a person whose list is full isn't asked about: a yes couldn't be kept. The others go on, and it says so once.
    const found = toAsk(snap, record, declined, offers, (device) => { const room = roomForDevice(record, device.person); full ||= !room; return room; }), next = askNow(snap, offers, found, waiting?.() === true)[0];
    if (next === undefined) return full ? { status: 'refused', detail: 'too-many-devices' } : { status: 'done' };
    const slotName = listDeviceName(next.device);
    const slot = await sealedSlot(host.keyStore, slotName);
    // The device is judged again just before the person is asked, and again just before the version is signed: the confirmation can take as long as the person does.
    const known = (): boolean => {
      const fresh = liveFathom(host, signal).snapshot(), current = fresh?.records.at(-1);
      if (!fresh || !current || (current.handoverTo ?? current.managing) !== host.profile.person) return false;
      const offer = offers?.get(next.device);
      return devicesToList(fresh, current).some((d) => d.device === next.device) || (offer !== undefined && offerStands(fresh, current, offer));
    };
    // Nor is one still asked about once a device of the same person has turned up that bound itself and comes first: this one is asked about later.
    const stands = (): boolean => {
      if (!known()) return false;
      const fresh = liveFathom(host, signal).snapshot()!;
      const first = toAsk(fresh, fresh.records.at(-1)!, declined, offers).find((d) => d.person === next.person);
      return first === undefined || first.device === next.device || !selfBound(fresh, offers, first);
    };
    const drop = async (): Promise<void> => {
      if (!known()) offers?.delete(next.device);
      if (slot.get()?.wire === null) await slot.clear();
    };
    if (!stands()) { await drop(); continue; }
    // spec 01 §2: a record version after first run is confirmed in Fathom first, naming the change. A template kept for the next version was confirmed before.
    const kept = slot.get();
    if (kept === null || kept.version !== record.version + 1) {
      const adult = next.person !== host.profile.person && record.guardians.some((g) => g.pubkey === next.person);
      const yes = await answerWhile(f, stands, signal, (s) => ports.confirm({ kind: 'list-device', name: next.name, person: next.person, device: next.device, ...(adult ? { adult: true as const } : {}), ...(unread(snap, next) ? { unread: true as const } : {}), ...(adderRemoved(snap, next) ? { adderRemoved: true as const } : {}), ...(unsaved === next.device ? { unsaved: true as const } : {}) }, s));
      if (yes === null || !yes && !signal.aborted && !stands()) { await drop(); continue; }
      if (!yes) {
        // A dialog dismissed because the session closed answers "no" too: that is not the person declining (the confirmation contract, confirm.ts).
        if (signal.aborted) return { status: 'waiting', cause: 'working' };
        // A hello's offer is declined for that hello only: a new hello from the member's device is asked again.
        const offer = offers?.get(next.device), messages = [...new Set([offer?.id, no?.messageOf(next.device)])].filter((id) => id !== undefined);
        // The no is kept before the question counts as answered. Where that fails the question stays: it is asked once more, saying so, and then the flow stops, so nobody is held in it.
        if (messages.length > 0) {
          try { await declineHellos(host, messages); } catch (e) {
            if (signal.aborted) return { status: 'waiting', cause: 'working' };
            ports.onError?.(e);
            if (unsaved === next.device) return { status: 'refused', detail: 'answer-not-saved' };
            unsaved = next.device;
            continue;
          }
        }
        if (offer) offer.declined = true; else declined.add(next.device);
        no?.ended(next.device);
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
