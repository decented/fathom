import {
  type EventTemplate,
  HEX32,
  HEX64,
  type IdentitySigner,
  itemKey,
  KIND_FAMILY_RECORD,
  KIND_GUARDIAN_LINK,
  type KeyStore,
  META,
  parseFamilyRecord,
  parseWire,
  readSealedMeta,
  type SaveRequest,
  type Snapshot,
  type Storage,
  type Store,
  type VaultEntry,
  type VerifiedEvent,
  verifySignedEvent,
  wireJson,
} from '../core';

// Builders for the family record and the facts first run saves (spec 01 §3-4, 06 §4 `family`, 06 §6 `vault.config`; M2 plan Task 8).
// Pure: no signer is asked here except through the `IdentitySigner` that `signRecord` is given.

export interface RecordMember {
  pubkey: string;
  name: string;
  colour: string;
}

export interface RecordChild extends RecordMember {
  birth: string;
  /** The child's kind-4465 "my guardian is G" events, verbatim (spec 01 §3). */
  links: readonly unknown[];
}

/**
 * What a record version changes (spec 01 §3). For the first version (`prev` null) `familyId`, `managing`, `guardians` and `vaults`
 * are required; the rest default to mode 1 storage, no children, no devices. For a later version every field left out is carried over
 * from `prev` unchanged, so a later task names only what its change touches.
 */
export interface RecordChange {
  familyId?: string;
  storage?: Storage;
  managing?: string;
  /** `null` clears it (spec 01 §3 `handover_to`). */
  handoverTo?: string | null;
  guardians?: readonly RecordMember[];
  children?: readonly RecordChild[];
  vaults?: readonly VaultEntry[];
  /** Per member, their device keys (spec 01 §3 `devices`). */
  devices?: Readonly<Record<string, readonly string[]>>;
  legacyKeys?: readonly string[];
}

/** The record content as it travels (spec 01 §3: snake_case JSON, `v: 1`). Only the fields Fathom writes. */
interface WireRecord {
  v: 1;
  family_id: string;
  version: number;
  storage: unknown;
  managing: string;
  handover_to?: string;
  legacy_keys?: string[];
  guardians: unknown[];
  children: unknown[];
  vaults: unknown[];
  devices?: Record<string, string[]>;
}

const wireVault = (v: VaultEntry): unknown => ({ pubkey: v.pubkey, vault_id: v.vaultId, root_fp: v.rootFp, root_n: v.rootN, tiers: { ...v.tiers } });
const wireMember = (m: RecordMember): unknown => ({ pubkey: m.pubkey, name: m.name, colour: m.colour });
const wireChild = (c: RecordChild): unknown => ({ ...(wireMember(c) as object), birth: c.birth, links: [...c.links] });

function badRecord(why: string): Error {
  return Object.assign(new Error(`record: ${why}`), { name: 'BadRecord' });
}

/**
 * The content of the next record version (spec 01 §3: `version` is +1 on every change), as JSON text in a fixed key order so the same
 * change always gives the same text. `prev` is the signed event of the version being changed, not its parsed form: guardian links are kept
 * verbatim from it. Throws `BadRecord` when `prev` is not a family record, or the change would not parse as one.
 */
export function nextRecord(prev: VerifiedEvent | null, change: RecordChange): string {
  let base: WireRecord;
  if (prev === null) {
    if (change.familyId === undefined || change.managing === undefined || change.guardians === undefined || change.vaults === undefined) {
      throw badRecord('the first version needs familyId, managing, guardians and vaults');
    }
    base = { v: 1, family_id: change.familyId, version: 0, storage: { mode: 1 }, managing: change.managing, guardians: [], children: [], vaults: [] };
  } else {
    if (parseFamilyRecord(prev) === null) throw badRecord('prev is not a family record');
    const c = JSON.parse(prev.content) as WireRecord;
    if (change.familyId !== undefined && change.familyId !== c.family_id) throw badRecord('the family id is fixed for the family\'s life (spec 01 §3)');
    base = {
      v: 1,
      family_id: c.family_id,
      version: c.version,
      storage: c.storage,
      managing: c.managing,
      ...(c.handover_to !== undefined ? { handover_to: c.handover_to } : {}),
      ...(c.legacy_keys !== undefined ? { legacy_keys: c.legacy_keys } : {}),
      guardians: c.guardians,
      children: c.children,
      vaults: c.vaults,
      ...(c.devices !== undefined ? { devices: c.devices } : {}),
    };
  }
  const out: WireRecord = {
    v: 1,
    family_id: base.family_id,
    version: base.version + 1,
    storage: change.storage ?? base.storage,
    managing: change.managing ?? base.managing,
    guardians: change.guardians ? change.guardians.map(wireMember) : base.guardians,
    children: change.children ? change.children.map(wireChild) : base.children,
    vaults: change.vaults ? change.vaults.map(wireVault) : base.vaults,
  };
  const handover = change.handoverTo === undefined ? base.handover_to : (change.handoverTo ?? undefined);
  if (handover !== undefined) out.handover_to = handover;
  const legacy = change.legacyKeys ? [...change.legacyKeys] : base.legacy_keys;
  if (legacy !== undefined && legacy.length > 0) out.legacy_keys = legacy;
  const devices = change.devices ? Object.fromEntries(Object.entries(change.devices).map(([m, keys]) => [m, [...keys]])) : base.devices;
  if (devices !== undefined && Object.keys(devices).length > 0) out.devices = devices;
  // Fixed key order for the text (spec 01 §3 lists the fields in this order).
  const text = JSON.stringify({
    v: out.v,
    family_id: out.family_id,
    version: out.version,
    storage: out.storage,
    managing: out.managing,
    ...(out.handover_to !== undefined ? { handover_to: out.handover_to } : {}),
    ...(out.legacy_keys !== undefined ? { legacy_keys: out.legacy_keys } : {}),
    guardians: out.guardians,
    children: out.children,
    vaults: out.vaults,
    ...(out.devices !== undefined ? { devices: out.devices } : {}),
  });
  // The text must be a record every receiver accepts (spec 01 §3), so a bad change fails here and not after a signer prompt.
  if (parseUnsigned(text) === null) throw badRecord('the change does not make a valid family record');
  return text;
}

/**
 * `parseFamilyRecord` wants a verified event, and a record is only verified once it is signed. Parsing the content alone needs a stand-in
 * author that is the record's own `managing`, so the author rule (spec 01 §3: `managing` equals the event's author) holds by construction.
 */
function parseUnsigned(text: string): unknown {
  let c: { managing?: unknown };
  try {
    c = JSON.parse(text) as { managing?: unknown };
  } catch {
    return null;
  }
  if (typeof c.managing !== 'string' || !HEX64.test(c.managing)) return null;
  const standIn = { id: '0'.repeat(64), pubkey: c.managing, created_at: 0, kind: KIND_FAMILY_RECORD, tags: [], content: text, sig: '0'.repeat(128) } as unknown as VerifiedEvent;
  return parseFamilyRecord(standIn);
}

/**
 * Has `signer` sign the record text as a kind-4464 event and checks what comes back before anyone relies on it (spec 01 §3): a valid
 * signature, kind 4464, no tags, exactly the text asked for, signed by the signer's own key, and a record every receiver parses. The
 * signer's errors pass through unchanged (their names are the adapter's, 14 §3); a wrong answer is `BadSignature`.
 */
export async function signRecord(signer: IdentitySigner, json: string, createdAt: number): Promise<VerifiedEvent> {
  const template: EventTemplate = { kind: KIND_FAMILY_RECORD, created_at: createdAt, tags: [], content: json };
  const raw = await signer.signEvent(template);
  const ev = verifySignedEvent(raw);
  const bad = (why: string): Error => Object.assign(new Error(`the signer returned a record that cannot be used: ${why}`), { name: 'BadSignature' });
  if (!ev) throw bad('the signature or id is wrong');
  if (ev.kind !== KIND_FAMILY_RECORD || ev.tags.length !== 0 || ev.content !== json || ev.created_at !== createdAt) throw bad('it is not the event that was asked for');
  if (ev.pubkey !== signer.pubkey) throw bad('it is signed by another key');
  if (parseFamilyRecord(ev) === null) throw bad('it is not a valid family record');
  return ev;
}

/**
 * The `family` fact that keeps a record version durably (spec 06 §4: the signed 4464 verbatim, in the managing guardian's `family` tier;
 * 01 §4). One item per family, its id the family id: version 1 creates it and every later version edits it. The embedded event is the
 * wire form, byte for byte what was signed.
 */
export function familyFact(recordEvent: VerifiedEvent): SaveRequest {
  const record = parseFamilyRecord(recordEvent);
  if (record === null) throw badRecord('not a family record');
  return {
    vaultOwner: record.managing,
    tierName: 'family',
    content: { type: 'family', item: record.familyId, op: record.version === 1 ? 'create' : 'edit', set: { record: JSON.parse(wireJson(recordEvent)) as unknown } },
  };
}

/** `e<n>-<first 8 hex of the root's fingerprint>` (spec 04 §1): the first epoch of a root, nameable without the root. */
const epochOf = (n: number, rootFp: string): string => `e${n}-${rootFp.slice(0, 8)}`;

/**
 * The `vault.config` fact (spec 06 §6): the vault's roots (the current one, `n` counting from 1) and, per tier, its name, members and the
 * epochs of that root. An adult's config lives in `private`, a child's in `keepers` (06 §4). `members` lists each tier's members by tier
 * name (a tier left out has the vault's owner alone). One item per vault, its id the vault id (06 §4: root holders keep it).
 */
export function vaultConfigFact(entry: VaultEntry, members: Readonly<Record<string, readonly string[]>>, rootFp: string, createdIso: string): SaveRequest {
  if (!HEX32.test(entry.vaultId) || !HEX64.test(rootFp)) throw badRecord('vault id or root fingerprint is malformed');
  const tiers: Record<string, unknown> = {};
  for (const [name, tierId] of Object.entries(entry.tiers)) {
    tiers[tierId] = { name, members: [...(members[name] ?? [entry.pubkey])], epochs: [{ id: epochOf(1, rootFp), root_fp: rootFp }] };
  }
  return {
    vaultOwner: entry.pubkey,
    tierName: Object.hasOwn(entry.tiers, 'keepers') ? 'keepers' : 'private',
    content: {
      type: 'vault.config',
      item: entry.vaultId,
      op: 'create',
      set: { vault: entry.vaultId, roots: { [rootFp]: { created: createdIso, current: true, n: entry.rootN } }, tiers },
    },
  };
}

/**
 * The signed 4464 the accepted chain ends with, read from the `family` fact that carries it (spec 06 §4: the signed record verbatim). Null when
 * no family fact carries that exact accepted event yet (for example, a seed record). A losing same-version record in the CRDT's latest field does not hide the accepted one.
 */
export function latestRecordEvent(snap: Snapshot): VerifiedEvent | null {
  const rec = snap.records.at(-1);
  if (!rec) return null;
  const st = snap.model.items.get(itemKey(rec.managing, rec.familyId, 'family'))?.result.state;
  if (st && !st.tombstoned) {
    const ev = verifySignedEvent(st.fields['record']);
    if (ev !== null && ev.id === rec.eventId) return ev;
  }
  // A same-version tie is settled by the signed record id, while the family item's CRDT field can still show a later carrier of the losing record. Find the
  // accepted event among its original facts rather than treating that valid accepted chain as missing. Never rebuild a record from parsed link objects.
  for (const fact of snap.ledger.facts.values()) {
    if (fact.content.type !== 'family' || fact.content.item !== rec.familyId) continue;
    const ev = verifySignedEvent(fact.content.set?.['record']);
    if (ev !== null && ev.id === rec.eventId) return ev;
  }
  return null;
}

/**
 * The children of a signed record as they travel, guardian links verbatim (spec 01 §3: `links` holds the child's 4465 events as signed). A later
 * version carries these unchanged: the parsed `GuardianLink`s of a `FamilyRecord` are not the events and must never be put back on the wire.
 */
export function childrenOnWire(prev: VerifiedEvent): RecordChild[] {
  if (parseFamilyRecord(prev) === null) throw badRecord('prev is not a family record');
  const c = JSON.parse(prev.content) as { children: { pubkey: string; name: string; colour: string; birth: string; links: unknown[] }[] };
  return c.children.map((x) => ({ pubkey: x.pubkey, name: x.name, colour: x.colour, birth: x.birth, links: [...x.links] }));
}

/** The kind-4465 template "my guardian is G" for a child's signer (spec 01 §3): content empty, tags `p`, `app`, `family`. */
export function guardianLinkTemplate(args: { guardian: string; familyId: string; createdAt: number }): EventTemplate {
  return {
    kind: KIND_GUARDIAN_LINK,
    created_at: args.createdAt,
    tags: [
      ['p', args.guardian],
      ['app', 'fathom'],
      ['family', args.familyId],
    ],
    content: '',
  };
}

/**
 * The accepted chain of record versions, oldest first, as the signed events this profile trusts (the sealed `meta` `records` value, spec 05 §4, §9: the chain
 * byte for byte), cut to the versions the snapshot's chain holds. A profile that is handed a record directly (a new child profile, spec 15 §3) is given the WHOLE
 * chain, not only its last version: the `family` facts it takes afterwards carry the earlier versions, and a chain that starts at the version it was given would be
 * pulled back to the earliest one it meets, judging later rows by a record that does not yet list it (spec 05 §4 "a `family` fact changes who reads what from the
 * next row on"). Falls back to the last version alone when the sealed chain cannot be read in full.
 */
export async function acceptedRecordChain(store: Store, keyStore: KeyStore, snap: Snapshot): Promise<VerifiedEvent[]> {
  const want = new Set(snap.records.map((r) => r.eventId));
  const out = new Map<string, VerifiedEvent>();
  const text = await readSealedMeta(store, keyStore, META.records);
  if (text !== null) {
    let wires: unknown;
    try {
      wires = JSON.parse(text);
    } catch {
      wires = [];
    }
    if (Array.isArray(wires)) {
      for (const w of wires) {
        if (typeof w !== 'string') continue;
        const ev = verifySignedEvent(parseWire(w));
        if (ev && want.has(ev.id)) out.set(ev.id, ev);
      }
    }
  }
  const last = latestRecordEvent(snap);
  if (last) out.set(last.id, last);
  return snap.records.map((r) => out.get(r.eventId)).filter((e): e is VerifiedEvent => e !== undefined);
}
