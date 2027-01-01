import { HEX32, HEX64 } from '../bytes';
import { MAX_LISTED_DEVICES } from './device-room';
import { type VerifiedEvent, type VerifyCache, verifySignedEvent } from '../events/event';
import type { FamilyView } from '../facts/authority';
import { isPlainObject } from '../facts/content';
import { rootNumberFits } from '../keys/ring-metadata';

export const KIND_FAMILY_RECORD = 4464;
export const KIND_GUARDIAN_LINK = 4465;
// spec 01 §3: one of eight palette entries (decided here).
export const PALETTE = ['blue', 'green', 'purple', 'orange', 'pink', 'red', 'teal', 'yellow'] as const;

export interface GuardianLink {
  child: string;
  guardian: string;
  familyId: string;
  eventId: string;
}

export type Storage =
  | { mode: 1 }
  | { mode: 2; relays: string[]; media: string[] }
  | { mode: 3; relay: string; media: string; self: string };

export interface FamilyMember {
  pubkey: string;
  name: string;
  colour: string;
}

export interface ChildMember extends FamilyMember {
  birth: string;
  links: GuardianLink[];
}

export interface VaultEntry {
  pubkey: string;
  vaultId: string;
  rootFp: string;
  rootN: number;
  tiers: Record<string, string>;
}

export interface FamilyRecord {
  eventId: string;
  author: string;
  familyId: string;
  version: number;
  storage: Storage;
  managing: string;
  handoverTo: string | null;
  guardians: FamilyMember[];
  children: ChildMember[];
  vaults: VaultEntry[];
  devices: Record<string, string[]>;
  legacyKeys: string[];
}

/** spec 05 §1 (M4 task 11b): the accepted head is the version that switched the family from mode 2 back to mode 1, the one version a farewell publishes. */
export function farewellRecord(records: readonly { storage: Storage }[]): boolean {
  return records.at(-1)?.storage.mode === 1 && records.at(-2)?.storage.mode === 2;
}

/** spec 05 §1: the servers of the last accepted version with sync on, where the newest has it off. Null while sync is on, and where it never was. */
export function syncBefore(records: readonly { storage: Storage }[]): Extract<Storage, { mode: 2 }> | null {
  if (records.at(-1)?.storage.mode !== 1) return null;
  const last = [...records].reverse().find((record) => record.storage.mode === 2)?.storage;
  return last?.mode === 2 ? last : null;
}

/** spec 05 §1: the version that turned sync on again after it had been on and off; null when sync is off, or was never off since it was first turned on. */
export function syncAgain(records: readonly { eventId: string; storage: Storage }[]): string | null {
  const off = records.map((record) => record.storage.mode).lastIndexOf(1);
  return off >= 0 && off < records.length - 1 && records.slice(0, off).some((record) => record.storage.mode === 2) ? records[off + 1]!.eventId : null;
}

const isKey = (x: unknown): x is string => typeof x === 'string' && HEX64.test(x);
const isName = (x: unknown): x is string => typeof x === 'string' && x.length >= 1 && x.length <= 40;
const isColour = (x: unknown): x is string => typeof x === 'string' && (PALETTE as readonly string[]).includes(x);
const isVersion = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 1;
const BIRTH_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/;

// spec 01 §3 (guardian link): signed by the child, content empty, tags exactly p, app, family.
export function parseGuardianLink(raw: unknown, familyId: string, cache?: VerifyCache): GuardianLink | null {
  const ev = verifySignedEvent(raw, cache);
  if (!ev || ev.kind !== KIND_GUARDIAN_LINK || ev.content !== '' || ev.tags.length !== 3) return null;
  const [p, app, fam] = ev.tags;
  if (!p || p.length !== 2 || p[0] !== 'p' || !isKey(p[1])) return null;
  if (!app || app.length !== 2 || app[0] !== 'app' || app[1] !== 'fathom') return null;
  if (!fam || fam.length !== 2 || fam[0] !== 'family' || fam[1] !== familyId) return null;
  return { child: ev.pubkey, guardian: p[1], familyId, eventId: ev.id };
}

// spec 01 §3 (storage): at most 16 relays and 16 media servers (decided here); mode 1, or mode 2 with wss relays and https media, or mode 3 with relay, media and the pinned self key.
function parseStorage(x: unknown): Storage | null {
  if (!isPlainObject(x)) return null;
  const wss = (u: unknown) => typeof u === 'string' && /^wss:\/\/[^\s]+$/.test(u) && u.length <= 256;
  const https = (u: unknown) => typeof u === 'string' && /^https:\/\/[^\s]+$/.test(u) && u.length <= 256;
  if (x.mode === 1) return { mode: 1 };
  if (x.mode === 2 && Array.isArray(x.relays) && Array.isArray(x.media) && x.relays.length <= 16 && x.media.length <= 16 && x.relays.every(wss) && x.media.every(https)) {
    return { mode: 2, relays: [...x.relays] as string[], media: [...x.media] as string[] };
  }
  if (x.mode === 3 && wss(x.relay) && https(x.media) && isKey(x.self)) {
    return { mode: 3, relay: x.relay as string, media: x.media as string, self: x.self };
  }
  return null;
}

// spec 01 §3 (guardians, children): { pubkey, name, colour }; names 1-40 characters, colour from the palette (decided here).
function parseMember(x: unknown): FamilyMember | null {
  if (!isPlainObject(x) || !isKey(x.pubkey) || !isName(x.name) || !isColour(x.colour)) return null;
  return { pubkey: x.pubkey, name: x.name, colour: x.colour };
}

function parseKeyList(x: unknown, most = 32): string[] | null {
  if (x === undefined) return [];
  // at most 32 keys per list (decided here), and 64 devices a person.
  return Array.isArray(x) && x.length <= most && x.every(isKey) ? [...x] : null;
}

/** Parse a kind-4464 family record (spec 01 §3). Returns null on any malformed field; invalid guardian links are dropped. */
export function parseFamilyRecord(ev: VerifiedEvent, cache?: VerifyCache): FamilyRecord | null {
  if (ev.kind !== KIND_FAMILY_RECORD) return null;
  let c: unknown;
  try {
    c = JSON.parse(ev.content);
  } catch {
    return null;
  }
  // spec 01 §3: content is JSON with v: 1, a 16-byte hex family_id and an integer version >= 1.
  if (!isPlainObject(c) || c.v !== 1) return null;
  if (typeof c.family_id !== 'string' || !HEX32.test(c.family_id) || !isVersion(c.version)) return null;
  const familyId = c.family_id;
  // spec 01 §3 (managing): must equal the event's author.
  if (c.managing !== ev.pubkey) return null;
  // spec 01 §3 (handover_to): optional key of the next managing guardian.
  const handoverTo = c.handover_to === undefined ? null : isKey(c.handover_to) ? c.handover_to : undefined;
  if (handoverTo === undefined) return null;
  const storage = parseStorage(c.storage);
  if (!storage) return null;

  // spec 01 §3 (guardians): at most 16 (decided here); includes the managing guardian.
  if (!Array.isArray(c.guardians) || c.guardians.length < 1 || c.guardians.length > 16) return null;
  const guardians: FamilyMember[] = [];
  for (const g of c.guardians) {
    const m = parseMember(g);
    if (!m) return null;
    guardians.push(m);
  }
  if (!guardians.some((g) => g.pubkey === ev.pubkey)) return null;

  // spec 01 §3 (children): at most 16 (decided here); birth is YYYY-MM; links keep only valid kind-4465 events from listed guardians.
  if (!Array.isArray(c.children) || c.children.length > 16) return null;
  const children: ChildMember[] = [];
  for (const ch of c.children) {
    const m = parseMember(ch);
    if (!m || !isPlainObject(ch) || typeof ch.birth !== 'string' || !BIRTH_RE.test(ch.birth) || !Array.isArray(ch.links)) return null;
    // at most 32 raw links per child (decided here); one link per (child, guardian), the lower event id wins.
    if (ch.links.length > 32) return null;
    const byGuardian = new Map<string, GuardianLink>();
    for (const raw of ch.links) {
      const l = parseGuardianLink(raw, familyId, cache);
      if (!l || l.child !== m.pubkey || !guardians.some((g) => g.pubkey === l.guardian)) continue;
      const seen = byGuardian.get(l.guardian);
      if (!seen || l.eventId < seen.eventId) byGuardian.set(l.guardian, l);
    }
    children.push({ ...m, birth: ch.birth, links: [...byGuardian.values()] });
  }

  // spec 01 §3: each person appears once, as a guardian or a child.
  const members = new Set([...guardians, ...children].map((m) => m.pubkey));
  if (members.size !== guardians.length + children.length) return null;

  // spec 01 §3 (vaults): per member { pubkey, vault_id, root_fp, root_n, tiers }.
  // at most 32 vault entries (decided here).
  if (!Array.isArray(c.vaults) || c.vaults.length > 32) return null;
  const vaults: VaultEntry[] = [];
  for (const v of c.vaults) {
    if (!isPlainObject(v) || !isKey(v.pubkey) || !members.has(v.pubkey)) return null;
    if (typeof v.vault_id !== 'string' || !HEX32.test(v.vault_id) || !isKey(v.root_fp) || !isVersion(v.root_n) || !isPlainObject(v.tiers)) return null;
    const tiers: Record<string, string> = {};
    for (const [name, id] of Object.entries(v.tiers)) {
      if (typeof id !== 'string' || !HEX32.test(id) || name.length === 0 || name.length > 40 || name === '__proto__') return null;
      tiers[name] = id;
    }
    vaults.push({ pubkey: v.pubkey, vaultId: v.vault_id, rootFp: v.root_fp, rootN: v.root_n, tiers });
  }

  // spec 01 §3 (devices): per family member, a list of device keys.
  const devices: Record<string, string[]> = {};
  if (c.devices !== undefined) {
    if (!isPlainObject(c.devices)) return null;
    for (const [member, list] of Object.entries(c.devices)) {
      const keys = parseKeyList(list, MAX_LISTED_DEVICES);
      if (!members.has(member) || !keys) return null;
      devices[member] = keys;
    }
  }
  // spec 01 §3 (legacy_keys): device keys bound in modes 1-2 at the switch to mode 3.
  const legacyKeys = parseKeyList(c.legacy_keys);
  if (!legacyKeys) return null;

  return {
    eventId: ev.id,
    author: ev.pubkey,
    familyId,
    version: c.version,
    storage,
    managing: ev.pubkey,
    handoverTo,
    guardians,
    children,
    vaults,
    devices,
    legacyKeys,
  };
}

/** Up to here a root's number counts as it was signed (spec 01 §3 "A root's number"): far above any that is reached by counting, and far enough below the highest there is. */
const ROOT_NUMBER_LIMIT = 2 ** 40;
/**
 * The same versions with the number that counts for each vault's root (spec 01 §3 "A root's number"): the one signed, but where it lies above the limit and over 1,000 above the one that counted before it, the same
 * root keeps its number and another gets the next. Any lower one stays as signed, since the notes in the vault's configuration were written beside it: lowered, it would let the note of an older root count as a newer one's.
 * Only a vault's first root has number 1; another one signed with it has 2.
 */
function countedNumbers(chain: readonly FamilyRecord[]): FamilyRecord[] {
  const before = new Map<string, VaultEntry>(), first = new Map<string, string>();
  return chain.map((record) => {
    const vaults = record.vaults.map((v) => {
      const was = before.get(v.vaultId), n = was?.rootN ?? 0;
      if (v.rootN === 1 && (first.get(v.vaultId) ?? v.rootFp) !== v.rootFp) return { ...v, rootN: 2 };
      return v.rootN <= ROOT_NUMBER_LIMIT || v.rootN <= n || rootNumberFits(v.rootN, n) ? v : { ...v, rootN: was?.rootFp === v.rootFp ? n : n + 1 };
    });
    for (const v of vaults) if (!first.has(v.vaultId)) first.set(v.vaultId, v.rootFp);
    for (const v of [...vaults].reverse()) before.set(v.vaultId, v); // of two entries for one vault the first is the one that is read
    return vaults.every((v, i) => v === record.vaults[i]) ? record : { ...record, vaults };
  });
}

/**
 * The accepted chain of record versions, oldest first (spec 01 §3): start at the earliest version signed by the
 * anchor; each next version must be signed by the previous version's `handover_to`, else by its managing guardian.
 * Same-version tie: the lower event id wins. Stops at the first missing version. A chain never crosses families;
 * with `familyId` given, only that family's records are considered.
 *
 * spec 01 §3 "The accepted chain only grows": `held` is what the device already holds (its seed and stored chain). The
 * chain starts at the lowest anchor-signed version among `held`, so a carrier of an older version, or a chain with a gap
 * where the held one has none, never replaces or shortens it, and a device seeded after version 1 starts from the seed.
 * Only when `held` has no anchor-signed record (a device with no seed yet, so `[]`) does the start come from all the records.
 * `held` is required, and a subset of `records`: a caller with nothing held passes `[]`.
 *
 * The versions come with the root numbers that count (`countedNumbers`): what asks for a vault's root goes by these, never by a version parsed alone.
 */
export function resolveFamilyRecord(records: readonly FamilyRecord[], anchor: string, familyId: string | undefined, held: readonly FamilyRecord[]): FamilyRecord[] {
  const inFamily = (r: FamilyRecord): boolean => r.author === anchor && (familyId === undefined || r.familyId === familyId);
  const byVersion = (a: FamilyRecord, b: FamilyRecord): number => a.version - b.version || (a.eventId < b.eventId ? -1 : 1);
  // spec 01 §3: the first version a device accepts is signed by the trust anchor; ties go to the lower event id.
  const heldFloor = held.filter(inFamily).sort(byVersion)[0];
  // `held` is part of `records` (the rebuild takes it from them), so the lowest held version is always among them.
  const first = (heldFloor ? records.filter((r) => inFamily(r) && r.version === heldFloor.version && r.familyId === heldFloor.familyId) : records.filter(inFamily)).sort(byVersion)[0];
  if (!first) return [];
  const chain: FamilyRecord[] = [first];
  for (;;) {
    const prev = chain[chain.length - 1]!;
    // spec 01 §3: the next version is signed by handover_to when set, else by the current managing guardian.
    const signer = prev.handoverTo ?? prev.managing;
    const next = records
      .filter((r) => r.version === prev.version + 1 && r.author === signer && r.familyId === prev.familyId)
      .sort((a, b) => (a.eventId < b.eventId ? -1 : 1))[0];
    if (!next) return countedNumbers(chain);
    chain.push(next);
  }
}

export function familyViewOf(r: FamilyRecord): FamilyView {
  return {
    managing: r.managing,
    guardians: new Set(r.guardians.map((g) => g.pubkey)),
    children: new Set(r.children.map((c) => c.pubkey)),
  };
}

/**
 * The guardians `person`'s devices lock each child's current root to (spec 04 §3, the child root lock sweep): every other guardian the record lists, never a
 * child. A guardian who does not manage leaves out the managing guardian and one the record's hand-over names: they hold every child's root already (from adding
 * the child, from the managing guardian's own sweep, and from each co-guardian's re-root, whose locks go to every guardian with a vault), and a copy to the
 * managing guardian would only be opened through their signer on each of their devices.
 */
export function childRootLockTargets(r: FamilyRecord, person: string): string[] {
  const managed = r.managing === person;
  return r.guardians.map((g) => g.pubkey).filter((g) => g !== person && !r.children.some((c) => c.pubkey === g)
    && (managed || (g !== r.managing && g !== r.handoverTo)));
}

export function linkedGuardians(r: FamilyRecord, child: string): ReadonlySet<string> {
  const c = r.children.find((x) => x.pubkey === child);
  return new Set(c ? c.links.map((l) => l.guardian) : []);
}

// spec 02 §2, §4 rule 7; 03 §4: who signs for a person (batches and identity removals): the person, and for a child
// also every guardian with a 4465 link from the child in this record.
export function allowedSigners(r: FamilyRecord, person: string): ReadonlySet<string> {
  return r.children.some((c) => c.pubkey === person) ? new Set([person, ...linkedGuardians(r, person)]) : new Set([person]);
}
