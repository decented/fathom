import { type Clock, parseWire, readRootsIndex, type Rng, rootsIndexName, type Snapshot } from '../core';
import { removedHere } from '../core/bindings/signer-only';
import { utf8 } from '../core/bytes';
import { readFactHeader } from '../core/crypto/fact-cipher';
import { KIND_FACT, readFactTags } from '../core/events/fact-event';
import { isPlainObject } from '../core/facts/content';
import type { VaultEntry } from '../core/family/record';
import { lostRoot } from '../core/keys/lost-root';
import { rootNotes } from '../core/keys/root-notes';
import { rootsApart, rootsApartName } from '../core/keys/roots-read';
import { parseEpochId } from '../core/keys/vault';
import { itemKey } from '../core/model/context';
import { currentCut, DEVICE_REMOVAL_FLOW, madeKnowing, peekDeviceRemoval, type RerootStep, runRemoveDevice } from './device-removal';
import { DEVICE_REMOVAL_NAME, writeSealedJson } from './key-names';
import { removalFacts } from './removal-signature';
import type { PendingOutcome, ProfileSession } from './runtime';
import type { SessionHost } from './runtime-ports';
import { answered, currentRootOf, mayBeKnownSoon, pendingRotations } from './tier-rotation';
import { stillUnheard } from './unread-guardians';

// New roots after a removal that made none (spec 04 §6). A restore and a new sign-in remove the devices they replace by the person's identity, and a removal by hand can be left half-way. The person's vault
// and the children's then stay on roots the removed device has. So a device of the person that is in use takes the removal up where it was left, by itself: the person has said already that the device is gone.
// Read from the accepted facts alone, so it is known after a reopening too, and for a removal made by an earlier version.

/** How long another device of the person, which removed the device itself, has to make the new roots before this one does. */
const THEIRS_FIRST_SEC = 3600;

export interface OwedRoots {
  /** The devices removed, the last one first. */
  devices: { device: string; cut: string; /** When its removal was first made, by the date it has: only for what is said. */ at: number }[];
  vaults: VaultEntry[];
  /** When the last removal of them was made, where only another device of the person that is in use made them. */
  theirs: number | null;
}

/**
 * The vaults whose current root this person's removed devices have, whichever device of the person removed them: the person's own and, for a guardian, every child's, as a removal by hand takes them. A root answers
 * every removal that its maker had written itself before (`madeKnowing`), for as long as it or one with a higher number is the current one. One that the family record had by then answers none, though a first configuration has named it only since.
 */
export function rootsOwed(snap: Snapshot, person: string, me: string): OwedRoots | null {
  const { ledger } = snap, here = ledger.devices.get(me);
  return here?.person !== person || here.cut !== null || ledger.conflicts.has(me) ? null : owedTo(snap, person, me);
}

/** The vaults whose current root doesn't answer a removal of one of this person's devices, by the same rule, asked by a device of anybody's; a removal that only a device signed counts too. */
export const rootsOwedFor = (snap: Snapshot, person: string): readonly VaultEntry[] => owedTo(snap, person, null)?.vaults ?? [];

/**
 * The removed devices that have a key of what this person writes, by the accepted facts (spec 04 §6): one of their own for as long as a vault it had the root of owes the next one, whichever device removed it and
 * makes that; and in a family with sync a child's, until the child's own keys and those of this person's vault that it was sent have moved on without it. Only then does a screen say that a device is removed.
 */
export function stillReading(snap: Snapshot, person: string): ReadonlySet<string> {
  const { record } = snap.ledger, out = new Set(owedTo(snap, person, null)?.devices.map((d) => d.device) ?? []);
  if (record.storage.mode !== 2) return out;
  const children = new Set(record.children.map((c) => c.pubkey));
  // The child's keys are moved by any parent the child has a link to, so all of them are asked; of the other vaults only this person's can be told here.
  for (const g of record.guardians) for (const { entry, removed } of pendingRotations(snap, g.pubkey, () => true)) if (entry.pubkey === person || children.has(entry.pubkey)) for (const device of removed) out.add(device);
  // Nobody moves the keys of a child without a link to any parent.
  for (const child of record.children) {
    const entry = record.vaults.find((v) => v.pubkey === child.pubkey), tier = entry?.tiers['own']; if (!entry || tier === undefined || child.links.some((l) => record.guardians.some((g) => g.pubkey === l.guardian))) continue;
    const done = answered(snap, entry, tier); for (const [device, { person: whose }] of snap.ledger.devices) if (whose === child.pubkey && removedHere(snap.ledger, device) && !done.has(device)) out.add(device);
  }
  return out;
}

function owedTo(snap: Snapshot, person: string, me: string | null): OwedRoots | null {
  const { ledger } = snap, record = snap.records.at(-1);
  if (!record) return null;
  const inUse = (device: string): boolean => ledger.devices.get(device)?.person === person && !removedHere(ledger, device) && !ledger.conflicts.has(device), others = [...ledger.devices.keys()].some((d) => d !== me && inUse(d));
  const removals = [...ledger.devices].flatMap(([device, bound]) => {
    if (device === me || bound.person !== person || ledger.conflicts.has(device) || (me === null ? !removedHere(ledger, device) : ledger.identityCuts(device, person).length === 0)) return [];
    const facts = removalFacts(snap, person, device).filter((f) => f.author !== device).sort((a, b) => (BigInt(a.l) < BigInt(b.l) ? -1 : 1));
    // The identity's removal can be here before the fact of the device that made it (02 §4): then when it was signed is all that is known.
    const at = facts[0]?.createdAt ?? Math.min(...ledger.removals.filter((r) => r.device === device && r.signer === person).map((r) => r.event.created_at));
    return [{ device, cut: bound.cut ?? currentCut(snap, device, person), facts, first: facts[0], at, theirs: facts.length > 0 ? facts.every((f) => f.author !== me && inUse(f.author)) : others }];
  });
  if (removals.length === 0) return null;
  /** For each root the family record has named, the lowest `l` of a fact that brought such a version: from then on it was there, whoever has noted it in the vault's configuration since. */
  const inRecord = new Map<string, bigint>(), versions = new Map(snap.records.map((version) => [version.eventId, version]));
  for (const fact of ledger.facts.values()) {
    const wire = fact.content.type === 'family' ? fact.content.set?.['record'] : undefined, version = isPlainObject(wire) && typeof wire['id'] === 'string' ? versions.get(wire['id']) : undefined, l = BigInt(fact.l);
    for (const { vaultId, rootFp } of version?.vaults ?? []) { const key = `${vaultId}|${rootFp}`; if (l < (inRecord.get(key) ?? l + 1n)) inRecord.set(key, l); }
  }
  const guardian = record.guardians.some((g) => g.pubkey === person), owed = new Set<(typeof removals)[number]>();
  const vaults = record.vaults.filter((v) => v.pubkey === person || guardian && record.children.some((c) => c.pubkey === v.pubkey)).filter((v) => {
    const noted = (snap.model.items.get(itemKey(v.pubkey, v.vaultId, 'vault.config'))?.result.state?.fields['roots'] ?? {}) as Record<string, unknown>;
    // Whose a root is, its number and when it was named go by the note that counts for it: a copy of a removed device's root is that device's still, whoever wrote the copy (04 §6 "A copied note").
    const { first } = rootNotes(snap, v), count = (fp: string): number => (fp === v.rootFp ? v.rootN : first.get(fp)?.n ?? 0), current = currentRootOf(snap, v);
    // One whose note was left out is put back as it was (04 §6), so it counts as the current one here.
    const now = lostRoot(snap, v) ?? { fp: current, n: count(current) }, itself = first.get(now.fp);
    const named = [now.fp, ...Object.keys(noted).filter((fp) => fp !== now.fp && count(fp) < now.n)].flatMap((fp) => { const note = first.get(fp); return note ? [{ ...note, fp, had: inRecord.get(`${v.vaultId}|${fp}`) }] : []; });
    // Any other device, the person's own too, can have made its root before it heard of the removal, and have sent it to the removed one: neither the order of the facts nor a date tells. At worst one root more is made.
    const open = removals.filter((r) => itself?.gone.includes(r.device) === true || !named.some(({ fact: f, fp, gone, had }) => r.first && madeKnowing(f, fp, r.facts) && !(had !== undefined && had <= BigInt(r.first.l)) && !gone.includes(r.device)));
    for (const r of open) owed.add(r);
    return open.length > 0;
  });
  if (vaults.length === 0) return null;
  const devices = [...owed].sort((a, b) => (BigInt(a.first?.l ?? 0) < BigInt(b.first?.l ?? 0) ? 1 : -1));
  return { devices: devices.map(({ device, cut, at }) => ({ device, cut, at })), vaults, theirs: devices.every((r) => r.theirs) ? Math.max(...devices.map((r) => r.at)) : null };
}

/** Writes such a removal down as one that is under way, with new roots owed to these vaults: `runRemoveDevice` goes on from there. `sentFirst`: each is named only once the servers have taken its locks. */
export async function takeUp(host: SessionHost, owed: OwedRoots, vaults: readonly VaultEntry[], sentFirst = false): Promise<void> {
  // The others stay removed by it (`stay`): this device then writes each one's removal before it names a root, so that one root for each vault answers all of them.
  const { device, cut } = owed.devices[0]!, stay = owed.devices.slice(1).map((d) => ({ device: d.device, person: host.profile.person, cut: d.cut })), steps = vaults.map((v): RerootStep => ({ vaultId: v.vaultId, owner: v.pubkey, fp: null, n: 0, locked: false, configured: false, hello: false }));
  await writeSealedJson(host.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device, confirmed: true, vaults: steps, record: null, stay, cut, ...(sentFirst ? { sentFirst: true } : {}) });
}

/**
 * A root that was made and never named leaves its locks in what a backup and the other guardians' phones keep, and a restore puts every root it can open among the vault's roots. There it would hold up every set-up
 * code (02 §3). So once the family's writing has been read, one that nothing names and nothing here lies under, readable or not, is taken off that list and put on another
 * (`rootsApartName`), which is read with as before: it can be named after all, by a version that comes later or by the record, and what is written under it then has to open here.
 */
async function unlistUnnamed(host: SessionHost, snap: Snapshot): Promise<void> {
  // A removal by hand lists its new root before its progress names it, so nothing is taken off beside one. A root that waits (`sentFirst`) is in the progress long before it is listed.
  const making = async (): Promise<readonly RerootStep[] | null> => { const p = await peekDeviceRemoval(host.keyStore); return p === null ? [] : p.sentFirst ? p.vaults : null; }, before = await making();
  if (before === null) return;
  const unnamed: { vaultId: string; fp: string }[] = [];
  for (const v of snap.records.at(-1)!.vaults) {
    const listed = await readRootsIndex(host.keyStore, v.vaultId); if (listed.length < 2) continue;
    const { first } = rootNotes(snap, v), named = (fp: string): boolean => first.has(fp) || snap.records.some((x) => x.vaults.some((e) => e.vaultId === v.vaultId && e.rootFp === fp)) || before.some((m) => m.fp === fp);
    for (const fp of listed) if (!named(fp)) unnamed.push({ vaultId: v.vaultId, fp });
  }
  if (unnamed.length === 0) return;
  const { events, parked } = await host.store.readAll(), used = new Set<string>(), closed = new Set<string>();
  for (const [rows, unread] of [[events, false], [parked, true]] as const) for (const { wire } of rows) {
    const event = parseWire(wire) as Parameters<typeof readFactTags>[0] | null; if (event?.kind !== KIND_FACT) continue;
    try { used.add(parseEpochId(readFactHeader(event.content).epochId)?.fp8 ?? ''); } catch { /* no fact */ }
    // What can't be opened may be the configuration that names it.
    const why = snap.ledger.status.get(event.id); if (unread && why?.kind === 'parked' && why.reason === 'no-key') closed.add(readFactTags(event)?.tierId ?? '');
  }
  for (const v of snap.records.at(-1)!.vaults) {
    const off = new Set(unnamed.filter((x) => x.vaultId === v.vaultId && !used.has(x.fp.slice(0, 8))).map((x) => x.fp)); if (off.size === 0 || Object.values(v.tiers).some((tier) => closed.has(tier))) continue;
    const now = await making(); if (now === null || now.some((m) => m.fp !== null && off.has(m.fp))) return;
    // On the other list first, so that a stop in between leaves it on both.
    await host.keyStore.put(rootsApartName(v.vaultId), utf8(JSON.stringify([...new Set([...await rootsApart(host.keyStore, v.vaultId), ...off])])));
    await host.keyStore.put(rootsIndexName(v.vaultId), utf8(JSON.stringify((await readRootsIndex(host.keyStore, v.vaultId)).filter((fp) => !off.has(fp)))));
  }
}

/**
 * Takes such a removal up where none is under way, once the others take what this device sends: the newest record lists it, and it and every other guardian have found each other (05 §5), so that each has the
 * other's keys before a new root changes what those open. `read`: the family's writing has been read since this device opened, so a root made
 * meanwhile would be known. Answers whether every removal is found to have its new roots.
 */
export async function makeOwedRoots(session: ProfileSession, ports: { clock: Clock; rng: Rng; onError?: (error: unknown) => void }, read: boolean): Promise<boolean> {
  const found = await session.withHost(async (host: SessionHost): Promise<'none' | 'waits' | 'taken'> => {
    const snap = host.fathom().snapshot(), person = host.profile.person, me = host.device.pubkey, here = snap?.ledger.devices.get(me);
    if (!snap || !read || here?.person !== person || here.cut !== null || snap.ledger.conflicts.has(me) || !(snap.records.at(-1)?.devices[person] ?? []).includes(me)) return 'waits';
    const under = await peekDeviceRemoval(host.keyStore);
    await unlistUnnamed(host, snap);
    // Its locks are waited for: looked at again, after a reopening too.
    if (under?.sentFirst) return 'taken';
    const owed = rootsOwed(snap, person, me), now = ports.clock.nowSeconds();
    if (!owed) return 'none';
    const since = owed.theirs === null ? THEIRS_FIRST_SEC : now - owed.theirs;
    if (since >= 0 && since < THEIRS_FIRST_SEC || stillUnheard(snap, person).length > 0 || owed.vaults.some((v) => mayBeKnownSoon(snap, v, { device: me, now, read })) || await peekDeviceRemoval(host.keyStore) !== null) return 'waits';
    await takeUp(host, owed, owed.vaults, true);
    return 'taken';
  });
  if (found === 'taken') session.addHostPending(DEVICE_REMOVAL_FLOW, async (host, signal) => (await peekDeviceRemoval(host.keyStore))?.confirmed === false ? { status: 'waiting', cause: 'working' } /* one the person has just started, and is asked about */ : runRemoveDevice(host, { ...ports, confirm: () => Promise.resolve(false), keysWaiting: (why) => { if (why) session.raiseKeysWaiting(why); } }, signal));
  return found === 'none';
}

/**
 * The next root of the person's own vault, made while a restore finishes (spec 02 §2): where its current root is one the person agreed to go on without, or it can't be told yet which one that is, nothing can be written there, and the managing parent's
 * record version that lists this device is written there. So this one root doesn't wait for that listing, as the others do. Null once the vault can be written, or for a vault that is owed none.
 */
export async function nextRootFirst(host: SessionHost, ports: { clock: Clock; rng: Rng; onError?: (error: unknown) => void }, signal: AbortSignal): Promise<PendingOutcome | null> {
  const f = host.fathom(), snap = f.snapshot(), person = host.profile.person, own = snap?.records.at(-1)?.vaults.find((v) => v.pubkey === person);
  if (!snap || !own || f.writesUnderRoot(own.vaultId)) return null;
  if (await peekDeviceRemoval(host.keyStore) === null) {
    const owed = rootsOwed(snap, person, host.device.pubkey);
    if (!owed?.vaults.some((v) => v.vaultId === own.vaultId)) return null;
    await takeUp(host, owed, [own]);
  }
  const made = await runRemoveDevice(host, { ...ports, confirm: () => Promise.resolve(false) }, signal);
  return made.status === 'done' ? null : made;
}
