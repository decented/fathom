import { listedDevice, removalNamedDevices, removedHere, signerOnlyDevices } from '../bindings/signer-only';
import type { FamilyRecord, VaultEntry } from '../family/record';
import type { Snapshot } from '../pipeline/rebuild';
import { rootNumberFits } from './ring-metadata';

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
  if (!b || b.person !== person || removedHere(snapshot.ledger, device) || snapshot.ledger.conflicts.has(device)) return null;
  return { device, binding: b.bindingFactId };
}

/**
 * The devices a re-root's new root is delivered to (04 §4, §6): every other bound, live device of `person` that the accepted record lists for them (04 §5), never `self` and never one in `exclude` (the device being
 * removed, whose removal may not yet have reached the ledger). None while the record doesn't list `self`: such a device sends no roots to devices yet. Sorted, so a repeat chooses the same set.
 */
export function deviceRootRecipients(snapshot: Snapshot, person: string, self: string, exclude: readonly string[]): { device: string; binding: string }[] {
  const out: { device: string; binding: string }[] = [], signerOnly = signerOnlyDevices(snapshot.ledger), removing = removalNamedDevices(snapshot.ledger);
  if (!listedDevice(snapshot.ledger.record, person, self)) return out;
  for (const b of snapshot.ledger.devices.values()) {
    // A signer-only profile holds no roots (02 §3, M4 task 10): no device root lock goes to it. Nor to a device a pending or in-effect removal names (a void one names none).
    if (b.device === self || exclude.includes(b.device) || signerOnly.has(b.device) || removing.has(b.device)) continue;
    const live = liveBinding(snapshot, b.device, person);
    if (live && listedDevice(snapshot.ledger.record, person, b.device)) out.push(live);
  }
  return out.sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
}

/**
 * The devices `deviceRootRecipients` leaves out only for now (04 §5, §6): bound, live, not `self`, not in `exclude`, not signer-only, but not listed yet, named by a pending or in-effect
 * removal, or anybody while `self` isn't listed. Once listed, or once the removal turns out void, such a device is a recipient again (`restageWithheldRerootLocks`).
 */
export function withheldRootDevices(snapshot: Snapshot, person: string, self: string, exclude: readonly string[]): string[] {
  const signerOnly = signerOnlyDevices(snapshot.ledger), removing = removalNamedDevices(snapshot.ledger), unlisted = !listedDevice(snapshot.ledger.record, person, self);
  return [...snapshot.ledger.devices.values()]
    .filter((b) => b.device !== self && !exclude.includes(b.device) && !signerOnly.has(b.device) && liveBinding(snapshot, b.device, person) !== null && (unlisted || removing.has(b.device) || !listedDevice(snapshot.ledger.record, person, b.device)))
    .map((b) => b.device).sort();
}

export type DeviceRootVerdict =
  | { ok: true; vaultId: string }
  | { ok: false; reason: 'not-for-this-device' | 'unknown-vault' | 'not-a-root-holder' | 'sender-not-a-root-holder' | 'sender-not-listed' | 'not-current' | 'signer-only' };

/**
 * Whether an opened device root delivery may be installed as a vault's current root (04 §4 "Accepting a delivery", 06 §6 "Roots, by fingerprint"):
 *  - it cites this device's own current binding (`e`), and this device is bound, live and its person holds roots of the vault;
 *    An identity root lock on a restored device whose recovery has not run needs no binding (`restoring`), and for a child's vault one with exactly the record's `root_fp` is taken whoever sent it;
 *  - the sender is bound, and not removed or contested, to a root holder of that vault (a removed device can push nothing);
 *  - the accepted record lists the sender for its person (04 §5). `sender-not-listed` isn't final: the caller keeps the delivery until a yes to that device arrives;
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
  /** A restore is finishing on this device (spec 02 §2, 04 §4). */
  restoring?: boolean;
  /** The root is the sender's own, by a version it wrote itself (`judgeRemovedRoot`): neither its removal nor which root is current matters then. */
  own?: boolean;
}): DeviceRootVerdict {
  const { snapshot, device, person, sender, recipientBinding, vaultId, rootFp, successorFp } = args;
  const record = snapshot.records.at(-1);
  if (!record) return { ok: false, reason: 'unknown-vault' };
  if (signerOnlyDevices(snapshot.ledger).has(device)) return { ok: false, reason: 'signer-only' };
  const me = liveBinding(snapshot, device, person);
  // A restored device has no binding until its recovery, and the recovery needs the current root, so an identity lock is judged without one then. The person's own signer opened it here, and
  // the fingerprint is judged as ever; the sender is too, except for the record's own root of a child's vault (below). A device that is cut, contested or another person's is still refused.
  const fresh = args.restoring === true && recipientBinding === null && !snapshot.ledger.devices.has(device) && !snapshot.ledger.conflicts.has(device);
  if (!fresh && (!me || recipientBinding !== null && me.binding !== recipientBinding)) return { ok: false, reason: 'not-for-this-device' };
  const entry = record.vaults.find((v) => v.vaultId === vaultId);
  if (!entry) return { ok: false, reason: 'unknown-vault' };
  if (!holdsRootOf(record, entry, person)) return { ok: false, reason: 'not-a-root-holder' };
  // A child's vault: the managing guardian holds its roots as well, and names one in the record only after seeing the configuration's note and holding it (`judgeRootHello`). The bytes hash to that name, so who
  // sent them adds nothing; and this device may know no sender before its recovery is done, which needs the root. For an adult's own vault the record can go by the sender of a hello alone, so it proves nothing.
  if (fresh && rootFp === entry.rootFp && record.children.some((c) => c.pubkey === entry.pubkey) && holdsRootOf(record, entry, record.managing)) return { ok: true, vaultId };
  const from = snapshot.ledger.devices.get(sender);
  const counts = from !== undefined && (args.own === true ? !snapshot.ledger.conflicts.has(sender) : liveBinding(snapshot, sender, from.person) !== null);
  if (sender === device || !from || !counts || !holdsRootOf(record, entry, from.person)) return { ok: false, reason: 'sender-not-a-root-holder' };
  if (!listedDevice(record, from.person, sender)) return { ok: false, reason: 'sender-not-listed' };
  if (args.own !== true && rootFp !== entry.rootFp && rootFp !== successorFp) return { ok: false, reason: 'not-current' };
  return { ok: true, vaultId };
}

/** What the managing guardian's device makes of an opened "root" hello (06 §5 (c)). `sender-not-a-root-holder`, `sender-not-listed`, `root-not-named` and
 * `root-not-held` may change (a binding, the yes to the device, the successor note or the root's own lock can still arrive), so the caller keeps the hello and tries again; the others are final. */
export type RootHelloVerdict =
  | { ok: true; vaultId: string; rootFp: string; n: number }
  | { ok: false; reason: 'not-managing' | 'unknown-vault' | 'already-listed' | 'not-newer' | 'too-high' | 'sender-not-a-root-holder' | 'sender-not-listed' | 'root-not-named' | 'root-not-held' };

/**
 * Whether an opened root hello asks this person, as the managing guardian (the hand-over target while one is pending, 01 §3), to put a vault's new fingerprint in the
 * next record version (06 §5 (c)): the sender is a device bound, and not removed or contested, to a root holder of that vault (a child's device never is), and `n` is
 * higher than the record's `root_n`, by at most 1,000. When this person holds roots of the vault too (a guardian, for a child's vault), the hello must also name exactly the root the
 * accepted `vault.config` successor note names (`successorFp`, with its count `successorN`), and this device must hold that root (`holdsRoot`): the record never
 * lists a root no guardian device can open, and a replayed hello for a root a later re-root replaced is refused. For a vault this person holds no roots of (another
 * guardian's own), the config is unreadable here (06 §6: root holders only), so the sender rule alone decides. `already-listed` (the record names the root) and
 * `not-newer` make a repeat do nothing; `too-high` is a number no device counts (04 §6 "Which root notes count"), so it never comes into the record, where none could follow it. A non-managing guardian's device just accepts the hello (`not-managing`).
 */
export function judgeRootHello(snapshot: Snapshot, person: string, hello: { vaultId: string; rootFp: string; n: number; from: string },
  config: { successorFp: string | null; successorN: number | null; holdsRoot: boolean } = { successorFp: null, successorN: null, holdsRoot: false }): RootHelloVerdict {
  const record = snapshot.ledger.record;
  if ((record.handoverTo ?? record.managing) !== person) return { ok: false, reason: 'not-managing' };
  const entry = record.vaults.find((v) => v.vaultId === hello.vaultId);
  if (!entry) return { ok: false, reason: 'unknown-vault' };
  if (entry.rootFp === hello.rootFp) return { ok: false, reason: 'already-listed' };
  if (hello.n <= entry.rootN) return { ok: false, reason: 'not-newer' };
  if (!rootNumberFits(hello.n, entry.rootN)) return { ok: false, reason: 'too-high' };
  const from = snapshot.ledger.devices.get(hello.from);
  if (!from || !liveBinding(snapshot, hello.from, from.person) || !holdsRootOf(record, entry, from.person)) return { ok: false, reason: 'sender-not-a-root-holder' };
  // No phone takes a root from a device the record doesn't list (04 §5), so one from it would only hold the family up.
  if (!listedDevice(record, from.person, hello.from)) return { ok: false, reason: 'sender-not-listed' };
  if (holdsRootOf(record, entry, person)) {
    if (config.successorFp !== hello.rootFp || config.successorN !== hello.n) return { ok: false, reason: 'root-not-named' };
    if (!config.holdsRoot) return { ok: false, reason: 'root-not-held' };
  }
  return { ok: true, vaultId: hello.vaultId, rootFp: hello.rootFp, n: hello.n };
}
