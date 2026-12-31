import { type Held, META, newId, PALETTE, type Clock, type DeviceKey, type Locks, type Rng, type Store } from '../core';
import { wireJson } from '../core/events/wire';
import { giveSetUpKeys } from '../core/keys/epoch-give';
import { tierNameOf } from '../core/keys/ring-metadata';
import { buildLedger } from '../core/model/ledger';
import type { ChildDeviceSetupProof } from '../core/sync/child-device-setup';
import type { DeviceSetupQr } from '../core/sync/device-setup-qr';
import { isChildsProfile, type unlistedChildProfile, vaultFor } from './child-profile';
import type { DeviceDb } from './device-db';
import { readFamilyMaking } from './family-making';
import { loadFathom } from './fathom-loader';
import { writeDeviceKey, writerLockName } from './key-names';
import { createProfile, type ProfileRow, updateProfile } from './profiles';
import type { SessionKeyStore } from './runtime-ports';

// Installing a child's new device once its guardian's setup data is proved (spec 01 §7 steps 5–6, 04 §5; M4 task 10). The device gets its own profile, in
// child mode (role `child`, no signer: the child's own sign-in on a phone of their own is not built yet), holding its device key and the delivered epoch keys
// (never a root), the family record chain the code pinned, and the setup data's facts. Then the shell opens it like any profile and its ordinary sync starts:
// later keys and records arrive as wraps to its device key (05 §6), the rest of history by catch-up.
//
// A phone whose profile of the child was removed from the family can be set up again (01 §7 "The same phone again"). The person is asked first, because the old profile is deleted: after the yes
// the new one is made whole, then one write of the registry puts it in the old one's place, then the old database and keys go. So a stop anywhere leaves the old profile or the new one,
// never neither and never both, and what a stop leaves of the old one is deleted at the next start (`clearReplaced`).

export interface ChildDeviceInstallPorts {
  db: DeviceDb; rng: Rng; clock: Clock; locks: Locks;
  keyStoreFor(profileId: string): SessionKeyStore;
  openStore(device: string): Promise<Store>;
  /** Deletes a profile's database. */
  deleteStore(device: string): Promise<void>;
}
export type ChildDeviceInstallResult = { ok: true; profile: ProfileRow } | { ok: false; reason: 'already-here' }
  /** The child's profile here was removed from the family, by the setup data itself. Nothing was made or deleted: the person is asked, and a yes comes back as `replaces: profiles`. */
  | { ok: false; reason: 'removed-here'; name: string; profiles: readonly string[] }
  /** The profile to be replaced is open elsewhere, in another tab for one. Nothing was made or deleted. */
  | { ok: false; reason: 'open-elsewhere' }
  /** The guardian whose Fathom on this device has a request for this child noted: opening it finishes the request, or clears a note a stop left behind. */
  | { ok: false; reason: 'being-made'; by: string };

/** The family as the setup data shows it: its record, and the devices its facts bind. No profile is open here to ask, so the only removals known are those the facts carry. That is enough:
 * it only decides whether a profile left on this phone is this child's, and whether it was removed, and nothing is sent by it. The device set up here asks for the notices of removals (02 §4) as every phone does once it is open. */
function familyOf(proof: ChildDeviceSetupProof): Pick<Parameters<typeof unlistedChildProfile>[0], 'records'> & { ledger: ReturnType<typeof buildLedger> } {
  const { records } = proof.chain, tiers = new Map(records.at(-1)!.vaults.flatMap((v) => Object.entries(v.tiers).map(([name, id]) => [id, { vaultOwner: v.pubkey, tierName: tierNameOf(name) }] as const)));
  return { records, ledger: buildLedger({ events: proof.facts, removals: [], records, keyFor: (tier, epoch) => proof.keys.get(tier)?.get(epoch)?.slice() ?? null, tierIndex: (id) => tiers.get(id) ?? null }) };
}

/** Whether the setup data shows the child's profile here removed from the family (02 §4). Not `removedHere`, which errs towards removed: a profile is deleted on the strength of this. So a removal counts
 * once it is in effect, on the device's own binding to this child. A device another guardian's set up is not bound in what this guardian's setup data can show: there a removal signed by a guardian who may sign for
 * this child is asked for, of a device the record lists for them. */
function wasRemoved(family: ReturnType<typeof familyOf>, child: string, device: string): boolean {
  const binding = family.ledger.devices.get(device);
  if (binding) return binding.person === child && binding.cut !== null;
  return (family.records.at(-1)!.devices[child] ?? []).includes(device) && family.ledger.identityCuts(device, child).length > 0;
}

/** The profile id each device key's install began with. The database is the key's own, and what it holds is sealed under a key in that namespace: a new one could never open it again. */
const begun = new WeakMap<DeviceKey, string>();

/**
 * Makes the child's profile on this device. Its keys and data come first, the registry row last, so a crash part-way leaves only an unlisted key namespace and
 * database nothing opens. After a failure it can be called again with the same device key, and goes on with the same namespace and database. Refused if this device already has a profile
 * for the child, or is making one. One that was removed from the family is asked about instead; `replaces` names the profiles the person said yes to.
 */
export async function installChildDevice(ports: ChildDeviceInstallPorts, args: { qr: DeviceSetupQr; device: DeviceKey; proof: ChildDeviceSetupProof; replaces?: readonly string[] }): Promise<ChildDeviceInstallResult> {
  const { qr, device, proof } = args;
  const head = proof.chain.records.at(-1)!;
  // A profile an add left when it was given up is no profile of the family's (01 §5), by the one rule for it: neither the record nor a `device` fact in the setup data names its device.
  const theirs = (await ports.db.profiles()).filter((row) => row.person === proof.child && row.role === 'child' && (row.familyId === undefined || row.familyId === qr.familyId)), family = theirs.length > 0 ? familyOf(proof) : null;
  const old = theirs.filter((row) => isChildsProfile(family!, row));
  if (old.some((row) => !wasRemoved(family!, proof.child, row.device))) return { ok: false, reason: 'already-here' };
  // Nor may a profile of theirs be on its way already (15 §3 "One profile per child"). The requests are another profile's, whose sealed progress can't be read here: its note alone counts, also
  // one a stop left with nothing behind it, which only that profile can tell and clear when it is opened. So the answer names it.
  for (const row of await ports.db.profiles()) {
    const flows = row.role === 'child' ? [] : (await readFamilyMaking(ports.db, row.id)) ?? [];
    if (flows.some((f) => f.child === proof.child && f.profile !== null && (f.kind !== 'remove-child' || f.again !== undefined))) return { ok: false, reason: 'being-made', by: row.name };
  }
  const member = head.children.find((child) => child.pubkey === proof.child)!;
  if (old.some((row) => !args.replaces?.includes(row.id))) return { ok: false, reason: 'removed-here', name: member.name, profiles: old.map((row) => row.id) };
  // From here until the old profile is gone nobody else writes in it: held elsewhere, it is open there.
  const leases: Held[] = [];
  try {
    for (const row of old) {
      const lease = await ports.locks.tryHold(writerLockName(row.device));
      if (lease === null) return { ok: false, reason: 'open-elsewhere' };
      leases.push(lease);
    }
    const profile = await makeProfile(ports, { qr, device, proof }, old);
    // The new profile is in its place whatever becomes of this: what is left of the old one can't be opened, and goes at the next start.
    if (old.length > 0) await deleteReplaced(ports, profile).catch(() => {});
    return { ok: true, profile };
  } finally { for (const lease of leases) await lease.release(); }
}

/** Makes the new profile whole, then puts it in the list, in the place of `old`. */
async function makeProfile(ports: ChildDeviceInstallPorts, args: { qr: DeviceSetupQr; device: DeviceKey; proof: ChildDeviceSetupProof }, old: readonly ProfileRow[]): Promise<ProfileRow> {
  const { qr, device, proof } = args, head = proof.chain.records.at(-1)!, member = head.children.find((child) => child.pubkey === proof.child)!;
  const profileId = begun.get(device) ?? newId(ports.rng);
  begun.set(device, profileId);
  const ks = ports.keyStoreFor(profileId);
  if (!(await ks.unlockGrace())) { ks.lock(); throw new Error('child device: a new profile\'s KeyStore did not open in grace mode'); }
  try {
    await writeDeviceKey(ks, device);
    // Spec 04 §5: the delivered epoch keys, under the names the key ring loads for a device without the root, and the device that sent them.
    for (const [tier, epochs] of proof.keys) await giveSetUpKeys(ks, tier, epochs, qr.device);
    const store = await ports.openStore(device.pubkey);
    try {
      const core = await loadFathom(() => {});
      const fathom = await core.openFathom({ store, keyStore: ks, locks: ports.locks, clock: ports.clock, rng: ports.rng, device, person: proof.child, signer: null });
      try {
        if (!fathom.writable) throw new Error('child device: the new database is held elsewhere');
        await fathom.setFamily({ anchor: qr.anchor, familyId: qr.familyId, records: proof.chain.events });
        await fathom.receive(proof.facts.map((event) => JSON.parse(wireJson(event)) as unknown));
        await fathom.refreshKeys();
        const made = old.length > 0 ? fathom.snapshot() : null;
        if (old.length > 0 && (made?.records.at(-1)?.eventId !== head.eventId || made.ledger.devices.get(device.pubkey)?.person !== proof.child)) throw new Error('child device: the new profile does not hold its setup data');
      } finally { await fathom.close(); }
      // On disk before the old profile goes: a strict write puts those before it there too.
      if (old.length > 0) { const familyId = await store.meta(META.familyId); await store.commit({ meta: { [META.familyId]: familyId } }, { durability: 'strict' }); }
    } finally { await store.close(); }
  } finally { ks.lock(); }
  const colour = (PALETTE as readonly string[]).includes(member.colour) ? member.colour : PALETTE[0];
  return createProfile(ports.db, { rng: ports.rng, clock: ports.clock }, {
    id: profileId, person: proof.child, device: device.pubkey, role: 'child', name: member.name, colour, lock: 'none', setup: null, familyId: qr.familyId, anchor: qr.anchor, ...vaultFor(head, proof.child),
    ...(old.length > 0 ? { replaced: old.map(({ id, device }) => ({ id, device })) } : {}),
  });
}

/** Deletes what is left of the profiles this one took the place of, as every removal of a profile does (database, then keys), and notes that it is done. A profile in the list is never touched. The caller
 * holds their writer locks. */
async function deleteReplaced(ports: Pick<ChildDeviceInstallPorts, 'db' | 'keyStoreFor' | 'deleteStore'>, row: ProfileRow): Promise<void> {
  for (const gone of row.replaced ?? []) {
    if ((await ports.db.profiles()).some((p) => p.id === gone.id || p.device === gone.device)) continue;
    await ports.deleteStore(gone.device);
    try { await ports.keyStoreFor(gone.id).destroy(); } catch (e) { if (!(e instanceof Error && e.name === 'Destroyed')) throw e; } // already gone
  }
  await updateProfile(ports.db, row.id, { replaced: [] });
}

/** At the start of the app: finishes a deletion that a stop cut short (`ProfileRow.replaced`). One that is still open in another tab waits for the next start. */
export async function clearReplaced(ports: Pick<ChildDeviceInstallPorts, 'db' | 'locks' | 'keyStoreFor' | 'deleteStore'>): Promise<void> {
  for (const row of await ports.db.profiles()) {
    if (!row.replaced?.length) continue;
    const leases: (Held | null)[] = [];
    try {
      for (const gone of row.replaced) leases.push(await ports.locks.tryHold(writerLockName(gone.device)));
      if (!leases.includes(null)) await deleteReplaced(ports, row);
    } finally { for (const lease of leases) await lease?.release(); }
  }
}

