import { deviceItemId, itemKey, type SaveRequest, type Snapshot } from '../../core';

// What Settings saves (spec 06 §4, 13 §3, 15 §5). Pure: these build the `SaveRequest`s, the screens hand them to `Fathom.save`.

/** The tier a person's own settings and device facts sit in: a child's `own`, an adult's `private` (settings) or `family` (device), spec 06 §4 / authority. */
const isChild = (snap: Snapshot, person: string): boolean => snap.ledger.record.children.some((c) => c.pubkey === person);

/** The person's existing `settings` item, if any: the first live one by id (the same rule as the runtime's style reader). */
export function settingsItem(snap: Snapshot, person: string): string | null {
  for (const key of [...snap.model.items.keys()].sort()) {
    const it = snap.model.items.get(key)!;
    if (it.type !== 'settings' || it.vaultOwner !== person) continue;
    const st = it.result.state;
    if (st && !st.tombstoned) return it.item;
  }
  return null;
}

/**
 * The person's style (spec 13 §3), saved as a field of their `settings` fact: an edit of the item they have, else a create (a child's profile starts with
 * none; the runtime reads `captain` for it until one exists). Null when nothing would change.
 */
export function styleRequest(snap: Snapshot, person: string, style: string, newItem: () => string): SaveRequest | null {
  const item = settingsItem(snap, person);
  const tierName = isChild(snap, person) ? 'own' : 'private';
  if (item === null) return { vaultOwner: person, tierName, content: { type: 'settings', item: newItem(), op: 'create', set: { style } } };
  const current = snap.model.items.get(itemKey(person, item, 'settings'))?.result.state?.fields['style'];
  if (current === style) return null;
  return { vaultOwner: person, tierName, content: { type: 'settings', item, op: 'edit', set: { style } } };
}

/** Spec 06 §4: a device's label is 1-64 characters. */
export const DEVICE_LABEL_MAX = 64;

/** Renaming this device (plan Task 8 "renaming the device"): an edit of its `device` fact's label, in the widest tier the person writes (family; a child's own). */
export function renameDeviceRequest(snap: Snapshot, person: string, device: string, label: string): SaveRequest | null {
  const name = label.trim();
  if (name.length < 1 || name.length > DEVICE_LABEL_MAX) return null;
  const current = snap.model.items.get(itemKey(person, deviceItemId(device), 'device'))?.result.state?.fields['label'];
  if (current === name) return null;
  return { vaultOwner: person, tierName: isChild(snap, person) ? 'own' : 'family', content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { label: name } } };
}
