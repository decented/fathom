import { liveEpochBinding } from '../bindings/live-binding';
import { listedDevice, removedHere } from '../bindings/signer-only';
import type { TierName } from '../facts/authority';
import type { FamilyRecord } from '../family/record';
import type { Ledger } from '../model/ledger';
import { broughtBy, type EpochBringers } from './epoch-bringers';
import { tierNameOf } from './ring-metadata';
import { parseEpochId } from './vault';

// Firm and soft keys (spec 04 §5). A device without a tier's root can't tell a right key from one that somebody made up: honest devices never disagree about a key, since it is worked out from the
// root, the epoch and the tier, but only a holder of the root can check that. So a key stands as long as somebody stands behind it. Everything here is judged on what this device has accepted, at
// every use: a removal, a listing or a binding can change it at any time.

/** Whose devices may send a tier: the vault owner's, or for a child's own tier those of the guardians with a link from the child. */
export function tierSenders(record: FamilyRecord, owner: string, tierName: TierName): readonly string[] {
  return tierName === 'own' ? (record.children.find((child) => child.pubkey === owner)?.links ?? []).map((link) => link.guardian) : [owner];
}

/** Per tier and epoch: whose accepted facts opened there. Worked out once for each ledger. */
type Authors = ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
const written = new WeakMap<Ledger, Authors>();
function authorsOf(ledger: Ledger): Authors {
  const known = written.get(ledger); if (known) return known;
  const out = new Map<string, Map<string, Set<string>>>();
  for (const { id, author, tierId, epochId } of ledger.facts.values()) {
    // What opened with a key kept for this device's own facts alone says nothing of the one stored.
    if (ledger.ownApart.has(id)) continue;
    let tier = out.get(tierId); if (!tier) out.set(tierId, tier = new Map());
    let epoch = tier.get(epochId); if (!epoch) tier.set(epochId, epoch = new Set());
    epoch.add(author);
  }
  written.set(ledger, out); return out;
}

export interface TierStanding {
  /** A device that stands behind the keys it sends: bound and live here, listed, and one of those that may send this tier. */
  counts(device: string): boolean;
  /** One that brought the key counts, or something such a device wrote opens with it. `key` is the stored one, as hex. */
  firm(epoch: string, key: string): boolean;
  /** Whether a different key may take its place: it is soft, and none that brought it is only contested, which a removal settles and nothing else. */
  givesWay(epoch: string, key: string): boolean;
  /** The soft ones of `keys`, the first to go first. */
  firstToGo(keys: ReadonlyMap<string, string>): string[];
}

export function tierStanding(ledger: Ledger, tier: { owner: string; tierName: TierName; tierId: string }, known: EpochBringers): TierStanding {
  const { record } = ledger, persons = tierSenders(record, tier.owner, tier.tierName), here = authorsOf(ledger).get(tier.tierId);
  const counts = (device: string): boolean => persons.some((person) => listedDevice(record, person, device) && liveEpochBinding(ledger, device, person) !== null);
  const firm = (epoch: string, key: string): boolean => (broughtBy(known, epoch, key)?.devices ?? []).some(counts) || [...here?.get(epoch) ?? []].some(counts);
  const contested = (device: string): boolean => ledger.conflicts.has(device) && !removedHere(ledger, device);
  return {
    counts, firm,
    givesWay: (epoch, key) => !firm(epoch, key) && !(broughtBy(known, epoch, key)?.devices ?? []).some(contested),
    firstToGo(keys) {
      const soft = [...keys].filter(([epoch, key]) => !firm(epoch, key)), brought = new Map<string, number>();
      const by = (epoch: string, key: string): readonly string[] => broughtBy(known, epoch, key)?.devices ?? [''];
      for (const [epoch, key] of soft) for (const device of by(epoch, key)) brought.set(device, (brought.get(device) ?? 0) + 1);
      // Those nothing accepted lies under, then what came from the device that brought the most of them, so that one with many made-up names loses those before another's few; the highest number first.
      const rank = soft.map(([epoch, key]) => ({ epoch, used: here?.has(epoch) === true, share: Math.min(...by(epoch, key).map((device) => brought.get(device)!)), n: parseEpochId(epoch)?.n ?? 0 }));
      return rank.sort((a, b) => Number(a.used) - Number(b.used) || b.share - a.share || b.n - a.n || (a.epoch < b.epoch ? 1 : -1)).map(({ epoch }) => epoch);
    },
  };
}

/** Whose devices a tier's keys are waited for from, where nothing can be written there now (spec 04 §6): the name of that person, or, where theirs is a new phone that the managing guardian hasn't said
 * yes to, that guardian's too. `by` is null where that guardian is the one who asks. Null where the record has no such tier of theirs, as nothing is waited for then.
 * `own`: the vault is the asking person's own and so are those devices, so another device of theirs has the keys. Not for a child's vault, where either parent's can have them. */
export interface KeyWait { readonly name: string; readonly own?: true; readonly newPhone: { readonly by: string | null } | null }

export function keyWait(ledger: Ledger, tier: { owner: string; tierName: TierName; tierId?: string }, viewer: string | null): KeyWait | null {
  const { owner, tierName, tierId } = tier, tiers = Object.entries(ledger.record.vaults.find((vault) => vault.pubkey === owner)?.tiers ?? {});
  if (!tiers.some(([label, id]) => (tierId === undefined ? label === tierName : id === tierId && tierNameOf(label) === tierName))) return null;
  const { record } = ledger, name = (person: string): string | null => record.guardians.find((member) => member.pubkey === person)?.name ?? null, senders = tierSenders(record, owner, tierName);
  const from = senders.includes(record.managing) ? record.managing : senders[0], whose = from === undefined ? null : name(from);
  if (from === undefined || whose === null) return null;
  const live = [...ledger.devices.keys()].filter((device) => liveEpochBinding(ledger, device, from) !== null), manager = name(record.managing);
  const waits = live.length > 0 && !live.some((device) => listedDevice(record, from, device)) && from !== record.managing && manager !== null;
  return { name: whose, ...(owner === viewer && from === viewer ? { own: true as const } : {}), newPhone: waits ? { by: viewer === record.managing ? null : manager } : null };
}
