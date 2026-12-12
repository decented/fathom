import { deviceItemId, itemKey, type SaveRequest, type Snapshot } from '../core';
import { isSignerOnly } from './signer-only';

// The `device.session` fact (spec 02 §1, 06 §4): the public half of this device's signing session key, so that another of this adult's devices can name the connection in My Signet (02 §4).
// One rule covers first run, device set-up, a new pairing, a restore and a re-key: if this device is bound to the person and live, and the fold differs from the key it is connected with, it writes. Only the device itself ever does
// (authority.ts). In the adult's `private` tier, so a child's device cannot read it. A signer-only profile holds no keys and cannot write: its value goes stale after a new pairing, and the reader falls back to the generic line.

/** The fact this device should write now, or null when it has nothing to say. Pure. */
export function sessionFactToWrite(snap: Snapshot, person: string, device: string, sessionPubkey: string): SaveRequest | null {
  const bound = snap.model.devices.get(device);
  if (bound === undefined || bound.person !== person || bound.cut !== null || isSignerOnly(snap, device)) return null;
  const item = deviceItemId(device);
  const state = snap.model.items.get(itemKey(person, item, 'device.session'))?.result.state;
  if (state?.fields['session'] === sessionPubkey) return null;
  return { vaultOwner: person, tierName: 'private', content: { type: 'device.session', item, op: state ? 'edit' : 'create', set: { session: sessionPubkey } } };
}
