import { deviceItemId, epochIndexName, epochKeyName, itemKey, readRootsIndex, rootKeyName, rootsIndexName, type Snapshot } from '../core';
import { signerOnlyDevices } from '../core/bindings/signer-only';
import { epochBringersName, rootsHeldName } from '../core/keys/epoch-bringers';
import { rootsApart, rootsApartName, rootsReadName } from '../core/keys/roots-read';
import { ownKeysName } from '../core/keys/epoch-own';
import { epochSetName } from '../core/keys/epoch-set';
import { HEX64 } from '../core/bytes';
import type { KeyStore } from '../core/ports';
import { ask, liveFathom, saved, Stop } from './child-profile';
import type { Confirm } from './confirm';
import { CorruptValue, DEVICE_REMOVAL_NAME, readSealedJson } from './key-names';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

const EPOCH_RE = /^e[1-9][0-9]{0,8}-[0-9a-f]{8}$/;
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Whether this device is already marked signer-only (an accepted `signer_only: true` on its `device` fact, 06 §4). */
export const isSignerOnly = (snap: Snapshot | null, device: string): boolean => snap !== null && signerOnlyDevices(snap.ledger).has(device);

/**
 * Whether Fathom offers to make this guardian's profile signer-only (01 §4 "Limits at the switch", 02 §3; M4 task 10, conservative where the spec is open):
 * mode 2; this person is a guardian; this device is bound, live and not yet marked; another device of this person is bound, live and not signer-only (it holds
 * the roots: as built, every full device of the person gets them by device root delivery or its camera set-up); and this device holds a child's profile
 * beside the guardian's (a shared tablet). `childProfilesHere` counts the child profiles in this device's registry.
 */
export function signerOnlyOffer(snap: Snapshot | null, person: string, device: string, childProfilesHere: number): boolean {
  const record = snap?.ledger.record;
  if (!snap || !record || record.storage.mode !== 2 || childProfilesHere < 1 || !record.guardians.some((g) => g.pubkey === person)) return false;
  const marked = signerOnlyDevices(snap.ledger);
  const live = (d: string): boolean => { const b = snap.ledger.devices.get(d); return b !== undefined && b.person === person && b.cut === null && b.cuts.length === 0 && !snap.ledger.conflicts.has(d); };
  if (!live(device) || marked.has(device)) return false;
  return [...snap.ledger.devices.keys()].some((d) => d !== device && live(d) && !marked.has(d));
}

/** The roots a removal under way has made, which aren't among a vault's roots until they are named (04 §6). Read as it is stored: this file loads at the start, and the removal's own code (`device-removal.ts`) doesn't. */
async function rootsBeingMade(ks: KeyStore): Promise<{ vaultId: unknown; fp: string }[]> {
  const raw = await readSealedJson(ks, DEVICE_REMOVAL_NAME).catch((e: unknown) => { if (e instanceof CorruptValue) return null; throw e; }), vaults = raw?.['vaults'];
  return Array.isArray(vaults) ? vaults.flatMap((v: unknown) => (isObject(v) && typeof v['fp'] === 'string' && HEX64.test(v['fp']) ? [{ vaultId: v['vaultId'], fp: v['fp'] }] : [])) : [];
}

/** Every root and tier key this profile's KeyStore may hold for the family's vaults (by the names the record, the configs and the indexes give), deleted. */
async function dropKeys(snap: Snapshot, ks: KeyStore): Promise<void> {
  const made = await rootsBeingMade(ks);
  for (const v of snap.ledger.record.vaults) {
    const fps = new Set([v.rootFp, ...(await readRootsIndex(ks, v.vaultId).catch(() => [] as string[])), ...await rootsApart(ks, v.vaultId), ...made.flatMap((m) => (m.vaultId === v.vaultId ? [m.fp] : []))]);
    const config = snap.model.items.get(itemKey(v.pubkey, v.vaultId, 'vault.config'))?.result.state;
    const roots = config && !config.tombstoned ? config.fields['roots'] : undefined;
    if (isObject(roots)) for (const fp of Object.keys(roots)) fps.add(fp);
    for (const fp of fps) await ks.delete(rootKeyName(v.vaultId, fp));
    await ks.delete(rootsIndexName(v.vaultId));
    await ks.delete(rootsHeldName(v.vaultId));
    await ks.delete(rootsReadName(v.vaultId));
    await ks.delete(rootsApartName(v.vaultId));
    const tiers = config && !config.tombstoned && isObject(config.fields['tiers']) ? config.fields['tiers'] as Record<string, unknown> : {};
    for (const tierId of Object.values(v.tiers)) {
      const epochs = new Set<string>([`e1-${v.rootFp.slice(0, 8)}`]);
      for (const fp of fps) epochs.add(`e1-${fp.slice(0, 8)}`);
      const listed = tiers[tierId];
      if (isObject(listed) && Array.isArray(listed['epochs'])) for (const e of listed['epochs'] as unknown[]) if (isObject(e) && typeof e['id'] === 'string') epochs.add(e['id']);
      const index = await ks.get(epochIndexName(tierId));
      if (index) {
        try { const parsed: unknown = JSON.parse(new TextDecoder().decode(index)); if (Array.isArray(parsed)) for (const e of parsed) if (typeof e === 'string') epochs.add(e); } catch { /* a malformed index names nothing more */ }
        finally { index.fill(0); }
      }
      for (const epoch of epochs) if (EPOCH_RE.test(epoch)) await ks.delete(epochKeyName(tierId, epoch));
      await ks.delete(epochIndexName(tierId));
      await ks.delete(epochSetName(tierId));
      await ks.delete(epochBringersName(tierId));
      await ks.delete(ownKeysName(tierId));
    }
  }
}

/** The ports `convertToSignerOnly` needs. */
export interface SignerOnlyPorts {
  confirm: Confirm;
}

/**
 * Makes this guardian's profile on a shared tablet signer-only (02 §3, 01 §4; M4 task 10): after the guardian confirms in Fathom (01 §2), this device marks
 * its own `device` fact `signer_only: true` (in the guardian's `family` tier, 06 §4), so no device root delivery or epoch delivery is addressed to it any more,
 * then deletes every root and tier key this profile holds and reloads its keys: the profile then reads nothing of the family's and keeps only its signer
 * connection, which the children's profiles on this tablet use for their batches, and their own keys. The marker is asked to be batched at once. Safe to run
 * again: a marker already written is not written twice, and the keys are dropped again. A decline ends as `refused` / `declined`.
 */
export async function convertToSignerOnly(host: SessionHost, ports: SignerOnlyPorts, childProfilesHere: number, signal: AbortSignal): Promise<PendingOutcome> {
  try {
    const f = liveFathom(host, signal);
    const snap = f.snapshot();
    if (!snap) return { status: 'refused', detail: 'no-family' };
    const device = host.profile.device, person = host.profile.person;
    if (!isSignerOnly(snap, device)) {
      if (!signerOnlyOffer(snap, person, device, childProfilesHere)) return { status: 'refused', detail: 'not-offered' };
      const ok = await ask(ports.confirm({ kind: 'signer-only' }, signal), signal);
      if (!ok) return signal.aborted ? { status: 'waiting', cause: 'working' } : { status: 'refused', detail: 'declined' };
      // Judged again on the state after the confirmation: another tablet of this guardian may have converted meanwhile, leaving this device the last full one.
      // (Two devices converting at once, each before seeing the other's marker, can still both convert: 02 §3.)
      const now = liveFathom(host, signal).snapshot();
      if (!now || !signerOnlyOffer(now, person, device, childProfilesHere)) return { status: 'refused', detail: 'not-offered' };
      const item = deviceItemId(device);
      const state = now.model.items.get(itemKey(person, item, 'device'))?.result.state;
      if (state?.fields['signer_only'] !== true) {
        saved(await f.saveMany([{ vaultOwner: person, tierName: 'family', content: { type: 'device', item, op: 'edit', set: { signer_only: true } } }]));
      }
    }
    const after = liveFathom(host, signal).snapshot();
    if (!after) return { status: 'waiting', cause: 'working' };
    await dropKeys(after, host.keyStore);
    await liveFathom(host, signal).refreshKeys();
    const batch = await ask(liveFathom(host, signal).requestBatch(), signal);
    if (batch !== null && batch.state === 'rejected') return { status: 'refused', detail: 'batch-refused' };
    return { status: 'done' };
  } catch (e) {
    if (e instanceof Stop) return e.outcome;
    throw e;
  }
}
