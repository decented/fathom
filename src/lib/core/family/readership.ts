import type { FamilyRecord } from './record';

// Who reads which tier (spec 04 §1 readers table, 05 §4 exchange), computed from an accepted family record alone.
// Pure: no roles are cached anywhere, so a record that drops a guardian or a child is the next call's input.

/** `reads`: the person reads the tier. `no`: the record lists the tier and the person is not a reader. `unlisted`: the record doesn't name the tier (usably), so nobody can be judged a reader. */
export type Readership = 'reads' | 'no' | 'unlisted' | 'needs-key';

/** Comes from the actual recipient session, never the source guardian's root-bearing session. */
export interface EpochAccess {
  readonly person: string;
  readonly keyAccessRevision: string;
  canReadEpoch(tierId: string, epochId: string): boolean;
}


/** The vault owner and tier name the record gives a tier id; null when the id is not named exactly once. This is a caution of ours, not a spec rule: spec 04 §1 (tier readers) takes a tier's readers from the one place the record names it, so an id named twice has no single answer and nobody is judged a reader. */
export function tierIn(record: FamilyRecord, tierId: string): { owner: string; name: string } | null {
  let found: { owner: string; name: string } | null = null;
  let seen = 0;
  for (const v of record.vaults) {
    for (const [name, id] of Object.entries(v.tiers)) {
      if (id !== tierId) continue;
      seen++;
      found = { owner: v.pubkey, name };
    }
  }
  return seen === 1 ? found : null;
}

/**
 * Whether a fact in this tier could be a `family` fact, which changes the accepted record (spec 05 §4: "a `family` fact
 * changes who reads what from the next row on"). The authority table (spec 06 §4 family row) puts those facts in an adult's
 * `family` tier, so the exchange splits its delivery after each row in one and reads the record again.
 */
export function mayCarryRecord(record: FamilyRecord, tierId: string): boolean {
  const t = tierIn(record, tierId);
  return t !== null && t.name === 'family' && record.guardians.some((g) => g.pubkey === t.owner);
}

export function readership(record: FamilyRecord, person: string, tierId: string, epochId?: string, access?: EpochAccess): Readership {
  const found = tierIn(record, tierId);
  if (found === null) return 'unlisted';

  const guardian = record.guardians.some((g) => g.pubkey === person);
  const child = record.children.some((c) => c.pubkey === person);
  const ownerIsChild = record.children.some((c) => c.pubkey === found.owner);
  switch (found.name) {
    // spec 04 §1: a child's `own` tier is read by the child and all guardians.
    case 'own':
      return ownerIsChild ? (person === found.owner || guardian ? 'reads' : 'no') : 'unlisted';
    // spec 04 §1: a child's `keepers` tier is read by guardians only.
    case 'keepers':
      return ownerIsChild ? (guardian ? 'reads' : 'no') : 'unlisted';
    // spec 04 §1: an adult's `private` tier is read by the adult only.
    case 'private':
      return ownerIsChild ? 'unlisted' : person === found.owner ? 'reads' : 'no';
    // spec 04 §1: an adult's `family` tier is read by everyone in the family.
    case 'family':
      return ownerIsChild ? 'unlisted' : guardian || child ? 'reads' : 'no';
    // Selected children receive verified epoch keys, not the owner's private config.
    // Old keys authorize old ciphertext only; a tier-level or guardian-root shortcut
    // would wrongly imply access to a future epoch after audience removal.
    default:
      if (ownerIsChild || !record.guardians.some((g) => g.pubkey === found.owner)) return 'unlisted';
      if (guardian) return 'reads';
      if (!child) return 'no';
      if (!epochId || !access || access.person !== person) return 'needs-key';
      return access.canReadEpoch(tierId, epochId) ? 'reads' : 'needs-key';
  }
}

/** Whether `person` reads tier `tierId` by this record (spec 04 §1). */
export function readsTier(record: FamilyRecord, person: string, tierId: string, epochId?: string, access?: EpochAccess): boolean {
  return readership(record, person, tierId, epochId, access) === 'reads';
}
