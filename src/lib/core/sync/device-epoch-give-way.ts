import { listedDevice, provedRemoved } from '../bindings/signer-only';
import type { TierName } from '../facts/authority';
import type { EpochBringers } from '../keys/epoch-bringers';
import { noteBringer } from '../keys/epoch-bringers-note';
import type { EpochSetContext } from '../keys/epoch-set';
import { tierStanding } from '../keys/epoch-standing';
import type { Snapshot } from '../pipeline/rebuild';

// When a delivered key gives way to a different one (spec 04 §5, firm and soft keys). Judged on what this phone has accepted already, never on what the new message opens: that is proved after.

export interface GiveWay {
  /** `counts`: bound and live here, and listed. `removed`: a removal of it counts here, by a binding that can be read. `unknown`: its binding can't be read here or is contested, which the trial settles. */
  readonly sender: 'counts' | 'removed' | 'unknown';
  /** Whether the stored key of an epoch gives way to the sender's different one. */
  givesWay(epoch: string, stored: string): boolean;
  /** Whose device a held message still counts from. */
  counts(device: string): boolean;
  /** Who brought each key once this message is taken in. */
  bringers(keys: ReadonlyMap<string, Uint8Array>, hex: (key: Uint8Array) => string): EpochBringers['from'];
  /** The stored keys that may go for want of room, the first one first. */
  firstToGo(keys: ReadonlyMap<string, string>): string[];
}

export function giveWayRule(args: { snapshot: Snapshot; sender: string; context: EpochSetContext; known: EpochBringers }): GiveWay {
  const { snapshot: { ledger }, sender, context, known } = args, { record } = ledger;
  const standing = tierStanding(ledger, { owner: context.vaultOwner, tierName: context.tierClass as TierName, tierId: context.tierId }, known);
  const listed = (device: string): boolean => Object.keys(record.devices).some((person) => listedDevice(record, person, device));
  const is = standing.counts(sender) ? 'counts' as const : provedRemoved(ledger, sender) ? 'removed' as const : 'unknown' as const;
  return {
    sender: is,
    givesWay: (epoch, stored) => is !== 'removed' && listed(sender) && standing.givesWay(epoch, stored),
    counts: (device) => listed(device) && !provedRemoved(ledger, device),
    bringers(keys, hex) {
      let from = known.from;
      for (const [epoch, key] of keys) from = noteBringer(from, epoch, hex(key), sender, { setUp: false, counts: standing.counts });
      return from;
    },
    firstToGo: standing.firstToGo,
  };
}
