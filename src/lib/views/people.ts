import * as nip19 from 'nostr-tools/nip19';
import { deviceItemId, itemKey, type Snapshot } from '../core';
import { byL, optStr } from './shared';

// People and devices (spec 01 §3, 02 §4, 15 §5). Pure.

/**
 * A short npub for showing (spec 15 §5): the npub's first 12 characters, an ellipsis, then its last 8, exactly as My Signet's
 * Connected Sites shows it. The full npub is `nip19.npubEncode(hex)`.
 */
export function npubShort(pubkeyHex: string): string {
  const npub = nip19.npubEncode(pubkeyHex);
  return `${npub.slice(0, 12)}…${npub.slice(-8)}`;
}

export interface Member {
  pubkey: string;
  npub: string;
  name: string;
  colour: string;
  role: 'guardian' | 'child';
  /** The managing guardian (spec 01 §3). */
  managing: boolean;
  /** `YYYY-MM` for a child; null for a guardian (spec 01 §3). */
  birth: string | null;
}

/** The people in the family record, guardians first then children, in record order (spec 01 §3). */
export function members(snap: Snapshot): Member[] {
  const r = snap.ledger.record;
  return [
    ...r.guardians.map((g): Member => ({ pubkey: g.pubkey, npub: npubShort(g.pubkey), name: g.name, colour: g.colour, role: 'guardian', managing: g.pubkey === r.managing, birth: null })),
    ...r.children.map((c): Member => ({ pubkey: c.pubkey, npub: npubShort(c.pubkey), name: c.name, colour: c.colour, role: 'child', managing: false, birth: c.birth })),
  ];
}

export interface DeviceRow {
  device: string;
  npub: string;
  label: string | null;
  platform: string | null;
  /** The device's own word on its signing session public key (the `device.session` fact, spec 02 §1), when this person's private tier can be read. To name it, `signetName`. */
  session: string | null;
  /** From the settled binding (`model.devices`), never from a folded field: a valid removal makes it `removed` for good (spec 02 §4, 06 §4). */
  status: 'active' | 'removed';
  removedBy: 'identity' | 'device' | null;
  /** The earliest applying cut, `n:batchId`, when removed. */
  cut: string | null;
  selfBound: boolean;
  /** `l` of the binding fact. */
  bindingL: string;
  /** The binding fact's event id: the tie-break for `bindingL` (spec 03 §6). */
  bindingFactId: string;
  /** This is the device the app is running on. */
  isThis: boolean;
}

/** The devices bound to `person`, in the order they were bound (the binding fact's `l`). Devices bound to no one are in `syncPanel().conflicts`. */
export function devices(snap: Snapshot, person: string, thisDevice: string | null = null): DeviceRow[] {
  const rows: DeviceRow[] = [];
  for (const b of snap.model.devices.values()) {
    if (b.person !== person) continue;
    const fields = snap.model.items.get(itemKey(person, deviceItemId(b.device), 'device'))?.result.state?.fields;
    const session = snap.model.items.get(itemKey(person, deviceItemId(b.device), 'device.session'))?.result.state?.fields['session'];
    rows.push({
      session: typeof session === 'string' ? session : null,
      device: b.device,
      npub: npubShort(b.device),
      label: optStr(fields?.label),
      platform: optStr(fields?.platform),
      status: b.cut === null ? 'active' : 'removed',
      removedBy: b.cut === null ? null : b.by,
      cut: b.cut,
      selfBound: b.selfBound,
      bindingL: b.bindingL,
      bindingFactId: b.bindingFactId,
      isThis: b.device === thisDevice,
    });
  }
  return rows.sort((a, c) => byL({ l: a.bindingL, id: a.bindingFactId }, { l: c.bindingL, id: c.bindingFactId }));
}

/**
 * The short npub My Signet lists this device's connection under (spec 02 §1, §4), or null when Fathom cannot say, for the generic line. `ownSession` is this device's own session public key, from its KeyStore.
 * This device reads its KeyStore, never the fold. Another device is named only by what it wrote, and not if that is this device's own value, another live device's or a device key: a stolen device can write the owner's
 * current session key as its own, so that "disconnect" would end the owner's good connection and leave the thief's live (R6). Task 5: a NIP-55 profile has no session value, so it reads as null here; its own line ("Forget Fathom under Apps") branches on that.
 */
export function signetName(rows: readonly DeviceRow[], row: DeviceRow, ownSession: string | null): string | null {
  if (row.isThis) return ownSession === null ? null : npubShort(ownSession);
  const value = row.session;
  if (value === null || value === ownSession) return null;
  if (rows.some((other) => other.device === value || (other.device !== row.device && other.status === 'active' && other.session === value))) return null;
  return npubShort(value);
}
