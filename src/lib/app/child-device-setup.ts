import { newId, PALETTE, type Clock, type DeviceKey, type Locks, type Rng, type Store } from '../core';
import { wireJson } from '../core/events/wire';
import { storeEpochKey } from '../core/keys/keyring';
import type { ChildDeviceSetupProof } from '../core/sync/child-device-setup';
import type { DeviceSetupQr } from '../core/sync/device-setup-qr';
import type { DeviceDb } from './device-db';
import { loadFathom } from './fathom-loader';
import { writeDeviceKey } from './key-names';
import { createProfile, type ProfileRow } from './profiles';
import type { SessionKeyStore } from './runtime-ports';

// Installing a child's new device once its guardian's setup data is proved (spec 01 §7 steps 5–6, 04 §5; M4 task 10). The device gets its own profile, in
// child mode (role `child`, no signer: the child's own sign-in on a phone of their own is not built yet), holding its device key and the delivered epoch keys
// (never a root), the family record chain the code pinned, and the setup data's facts. Then the shell opens it like any profile and its ordinary sync starts:
// later keys and records arrive as wraps to its device key (05 §6), the rest of history by catch-up.

export interface ChildDeviceInstallPorts {
  db: DeviceDb; rng: Rng; clock: Clock; locks: Locks;
  keyStoreFor(profileId: string): SessionKeyStore;
  openStore(device: string): Promise<Store>;
}
export type ChildDeviceInstallResult = { ok: true; profile: ProfileRow } | { ok: false; reason: 'already-here' };

/**
 * Makes the child's profile on this device. Its keys and data come first, the registry row last, so a crash part-way leaves only an unlisted key namespace and
 * database nothing opens (the child's device starts again with a new code). Refused if this device already has a profile for the child.
 */
export async function installChildDevice(ports: ChildDeviceInstallPorts, args: { qr: DeviceSetupQr; device: DeviceKey; proof: ChildDeviceSetupProof }): Promise<ChildDeviceInstallResult> {
  const { qr, device, proof } = args;
  if ((await ports.db.profiles()).some((row) => row.person === proof.child)) return { ok: false, reason: 'already-here' };
  const head = proof.chain.records.at(-1)!, member = head.children.find((child) => child.pubkey === proof.child)!;
  const profileId = newId(ports.rng);
  const ks = ports.keyStoreFor(profileId);
  if (!(await ks.unlockGrace())) { ks.lock(); throw new Error('child device: a new profile\'s KeyStore did not open in grace mode'); }
  try {
    await writeDeviceKey(ks, device);
    // Spec 04 §5: the delivered epoch keys, under the names the key ring loads for a device without the root.
    for (const [tier, epochs] of proof.keys) for (const [epoch, key] of epochs) await storeEpochKey(ks, tier, epoch, key);
    const store = await ports.openStore(device.pubkey);
    try {
      const core = await loadFathom(() => {});
      const fathom = await core.openFathom({ store, keyStore: ks, locks: ports.locks, clock: ports.clock, rng: ports.rng, device, person: proof.child, signer: null });
      try {
        if (!fathom.writable) throw new Error('child device: the new database is held elsewhere');
        await fathom.setFamily({ anchor: qr.anchor, familyId: qr.familyId, records: proof.chain.events });
        await fathom.receive(proof.facts.map((event) => JSON.parse(wireJson(event)) as unknown));
        await fathom.refreshKeys();
      } finally { await fathom.close(); }
    } finally { await store.close(); }
  } finally { ks.lock(); }
  const colour = (PALETTE as readonly string[]).includes(member.colour) ? member.colour : PALETTE[0];
  const profile = await createProfile(ports.db, { rng: ports.rng, clock: ports.clock }, {
    id: profileId, person: proof.child, device: device.pubkey, role: 'child', name: member.name, colour, lock: 'none', setup: null, familyId: qr.familyId, anchor: qr.anchor,
  });
  return { ok: true, profile };
}
