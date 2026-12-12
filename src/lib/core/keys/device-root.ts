import { removalNamedDevices, signerOnlyDevices } from '../bindings/signer-only';
import type { FamilyRecord, VaultEntry } from '../family/record';
import type { Snapshot } from '../pipeline/rebuild';

// Confirmed device root locks after a re-root (spec 04 §4 "Confirmed device root lock", 04 §6, 06 §6): the re-rooting device sends the new root to each of the
// person's other bound, live devices, addressed to the device key (`p`) and citing its exact binding (`e`), and a receiving device installs it without its signer.
// These helpers only decide; building, opening and storing are the session's (session.ts `storeRerootLocks`, `acceptDeviceRootEnvelope`).

/** Whether `person` holds roots of the vault (04 §4 "Who holds roots"): its adult owner, or a guardian the record lists for a child's vault. */
export function holdsRootOf(record: FamilyRecord, entry: VaultEntry, person: string): boolean {
  if (entry.pubkey === person) return !record.children.some((c) => c.pubkey === person);
  return record.children.some((c) => c.pubkey === entry.pubkey) && record.guardians.some((g) => g.pubkey === person);
}

/** A device bound, and not removed or contested, to `person` (02 §2, §4), with the binding a device delivery cites (06 §6 `e`). */
export function liveBinding(snapshot: Snapshot, device: string, person: string): { device: string; binding: string } | null {
  const b = snapshot.ledger.devices.get(device);
  if (!b || b.person !== person || b.cut !== null || snapshot.ledger.conflicts.has(device)) return null;
  return { device, binding: b.bindingFactId };
}

/**
 * The devices a re-root's new root is delivered to (04 §4, §6): every other bound, live device of `person`, never `self` and never one in `exclude` (the device being
 * removed, whose removal may not yet have reached the ledger). Sorted, so a repeat chooses the same set.
 */
export function deviceRootRecipients(snapshot: Snapshot, person: string, self: string, exclude: readonly string[]): { device: string; binding: string }[] {
  const out: { device: string; binding: string }[] = [], signerOnly = signerOnlyDevices(snapshot.ledger), removing = removalNamedDevices(snapshot.ledger);
  for (const b of snapshot.ledger.devices.values()) {
    // A signer-only profile holds no roots (02 §3, M4 task 10): no device root lock goes to it. Nor to a device a pending or in-effect removal names (a void one names none).
    if (b.device === self || exclude.includes(b.device) || signerOnly.has(b.device) || removing.has(b.device)) continue;
    const live = liveBinding(snapshot, b.device, person);
    if (live) out.push(live);
  }
  return out.sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
}

/**
 * The devices `deviceRootRecipients` leaves out only because a pending or in-effect removal names them (04 §6): bound, live, not `self`, not in `exclude`, not
 * signer-only. A void removal names none, so such a device is a recipient again later (`restageWithheldRerootLocks`).
 */
export function withheldRootDevices(snapshot: Snapshot, person: string, self: string, exclude: readonly string[]): string[] {
  const signerOnly = signerOnlyDevices(snapshot.ledger), removing = removalNamedDevices(snapshot.ledger);
  return [...snapshot.ledger.devices.values()]
    .filter((b) => b.device !== self && !exclude.includes(b.device) && !signerOnly.has(b.device) && removing.has(b.device) && liveBinding(snapshot, b.device, person) !== null)
    .map((b) => b.device).sort();
}

export type DeviceRootVerdict =
  | { ok: true; vaultId: string }
  | { ok: false; reason: 'not-for-this-device' | 'unknown-vault' | 'not-a-root-holder' | 'sender-not-a-root-holder' | 'not-current' | 'signer-only' };

/**
 * Whether an opened device root delivery may be installed as a vault's current root (04 §4 "Accepting a delivery", 06 §6 "Roots, by fingerprint"):
 *  - it cites this device's own current binding (`e`), and this device is bound, live and its person holds roots of the vault;
 *  - the sender is bound, and not removed or contested, to a root holder of that vault (a removed device can push nothing);
 *  - the root's fingerprint is the record's `root_fp` or the successor the accepted `vault.config` names (`successorFp`). Anything else is `not-current`: the
 *    delivery may simply have arrived before the config or record that names it, so the caller keeps it and tries again later.
 *  - `signer-only`, judged first: this device is marked signer-only (02 §3, M4 task 10) and holds no roots. Final: the caller discards it, before anything is
 *    compared with or written to the KeyStore (the conversion deleted the roots, so an old delivery would otherwise be taken as new).
 */
export function judgeDeviceRoot(args: {
  snapshot: Snapshot;
  device: string;
  person: string;
  sender: string;
  /** The binding a device delivery cites; null for an identity root lock opened through the signer (04 §3, 05 §6), which cites none. */
  recipientBinding: string | null;
  vaultId: string;
  rootFp: string;
  successorFp: string | null;
}): DeviceRootVerdict {
  const { snapshot, device, person, sender, recipientBinding, vaultId, rootFp, successorFp } = args;
  const record = snapshot.records.at(-1);
  if (!record) return { ok: false, reason: 'unknown-vault' };
  if (signerOnlyDevices(snapshot.ledger).has(device)) return { ok: false, reason: 'signer-only' };
  const me = liveBinding(snapshot, device, person);
  if (!me || recipientBinding !== null && me.binding !== recipientBinding) return { ok: false, reason: 'not-for-this-device' };
  const entry = record.vaults.find((v) => v.vaultId === vaultId);
  if (!entry) return { ok: false, reason: 'unknown-vault' };
  if (!holdsRootOf(record, entry, person)) return { ok: false, reason: 'not-a-root-holder' };
  const from = snapshot.ledger.devices.get(sender);
  if (sender === device || !from || !liveBinding(snapshot, sender, from.person) || !holdsRootOf(record, entry, from.person)) return { ok: false, reason: 'sender-not-a-root-holder' };
  if (rootFp !== entry.rootFp && rootFp !== successorFp) return { ok: false, reason: 'not-current' };
  return { ok: true, vaultId };
}

/** What the managing guardian's device makes of an opened "root" hello (06 §5 (c)). `sender-not-a-root-holder`, `root-not-named` and `root-not-held` may change
 * (a binding, the successor note or the root's own lock can still arrive), so the caller keeps the hello and tries again; the others are final. */
export type RootHelloVerdict =
  | { ok: true; vaultId: string; rootFp: string; n: number }
  | { ok: false; reason: 'not-managing' | 'unknown-vault' | 'already-listed' | 'not-newer' | 'sender-not-a-root-holder' | 'root-not-named' | 'root-not-held' };

/**
 * Whether an opened root hello asks this person, as the managing guardian (the hand-over target while one is pending, 01 §3), to put a vault's new fingerprint in the
 * next record version (06 §5 (c)): the sender is a device bound, and not removed or contested, to a root holder of that vault (a child's device never is), and `n` is
 * higher than the record's `root_n`. When this person holds roots of the vault too (a guardian, for a child's vault), the hello must also name exactly the root the
 * accepted `vault.config` successor note names (`successorFp`, with its count `successorN`), and this device must hold that root (`holdsRoot`): the record never
 * lists a root no guardian device can open, and a replayed hello for a root a later re-root replaced is refused. For a vault this person holds no roots of (another
 * guardian's own), the config is unreadable here (06 §6: root holders only), so the sender rule alone decides. `already-listed` (the record names the root) and
 * `not-newer` make a repeat do nothing. A non-managing guardian's device just accepts the hello (`not-managing`).
 */
export function judgeRootHello(snapshot: Snapshot, person: string, hello: { vaultId: string; rootFp: string; n: number; from: string },
  config: { successorFp: string | null; successorN: number | null; holdsRoot: boolean } = { successorFp: null, successorN: null, holdsRoot: false }): RootHelloVerdict {
  const record = snapshot.ledger.record;
  if ((record.handoverTo ?? record.managing) !== person) return { ok: false, reason: 'not-managing' };
  const entry = record.vaults.find((v) => v.vaultId === hello.vaultId);
  if (!entry) return { ok: false, reason: 'unknown-vault' };
  if (entry.rootFp === hello.rootFp) return { ok: false, reason: 'already-listed' };
  if (hello.n <= entry.rootN) return { ok: false, reason: 'not-newer' };
  const from = snapshot.ledger.devices.get(hello.from);
  if (!from || !liveBinding(snapshot, hello.from, from.person) || !holdsRootOf(record, entry, from.person)) return { ok: false, reason: 'sender-not-a-root-holder' };
  if (holdsRootOf(record, entry, person)) {
    if (config.successorFp !== hello.rootFp || config.successorN !== hello.n) return { ok: false, reason: 'root-not-named' };
    if (!config.holdsRoot) return { ok: false, reason: 'root-not-held' };
  }
  return { ok: true, vaultId: hello.vaultId, rootFp: hello.rootFp, n: hello.n };
}
