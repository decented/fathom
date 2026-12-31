import { removedHere } from '../../core/bindings/signer-only';
import type { Snapshot } from '../../core';

/** Whose words the line takes: a parent's, those of somebody alone with no family, or a child's. */
export type RemovedAs = 'parent' | 'alone' | 'child';

/**
 * Whether the open profile's own device is removed here (02 §4), read from the ledger alone: nothing is asked or sent, so it is known after a reopening and
 * offline. A removal that is still pending or is void doesn't count, and another device's never does.
 */
export function removedAs(snapshot: Snapshot | null, profile: { device: string; role: 'guardian' | 'adult' | 'child' } | null | undefined): RemovedAs | null {
  if (!snapshot || !profile || !removedHere(snapshot.ledger, profile.device)) return null;
  return profile.role === 'child' ? 'child' : profile.role === 'adult' ? 'alone' : 'parent';
}
