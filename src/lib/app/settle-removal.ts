import type { Clock, Rng, Snapshot } from '../core';
import { isPlainObject } from '../core/facts/content';
import { rootNotes } from '../core/keys/root-notes';
import { afterRemoval } from './after-removal';
import { DEVICE_REMOVAL_FLOW, onlyNoteLost, peekDeviceRemoval, type RerootStep, rootStands, runRemoveDevice } from './device-removal';
import { DEVICE_REMOVAL_NAME, writeSealedJson } from './key-names';
import { removalFacts } from './removal-signature';
import type { ProfileSession } from './runtime';
import type { SessionHost } from './runtime-ports';
import { currentRootOf } from './tier-rotation';

// A removal that ended made new roots. Another parent's phone, which hadn't heard of them, can name a root of its own afterwards, and of two only one is current (spec 04 §6): the other one's removed
// device may hold it. So while the page still names somebody who hasn't caught up, the removal looks again whenever something comes in, and goes on by itself where its root no longer stands.

/** The removals this device made whose new roots no longer stand, with the vaults it has to give the next one. Read from the ledger alone, so it is known after a reopening too. */
export function lostRoots(snap: Snapshot, person: string, me: string): { device: string; cut: string; vaults: RerootStep[] } | null {
  const record = snap.records.at(-1), guardian = record?.guardians.some((g) => g.pubkey === person) === true;
  if (!record) return null;
  // The removals this device made: without one there is nothing to look through the facts for.
  const removals = [...snap.ledger.devices].flatMap(([device, bound]) => {
    const mine = bound.person === person && bound.cut !== null ? removalFacts(snap, person, device).find((f) => f.author === me) : undefined, removal = mine?.content.set?.['removal'];
    return mine && isPlainObject(removal) && typeof removal['cut'] === 'string' ? [{ device, cut: removal['cut'], l: BigInt(mine.l) }] : [];
  });
  if (removals.length === 0) return null;
  const vaults = record.vaults.filter((v) => v.pubkey === person || guardian && record.children.some((c) => c.pubkey === v.pubkey));
  /** The newest root this device made for each vault, with the `l` of the fact that named it, and the devices behind the one that is current now. A note it only copied says whose that root is (04 §6). */
  const made = vaults.flatMap((v) => {
    let best: { step: RerootStep; l: bigint } | null = null; const notes = rootNotes(snap, v);
    for (const f of snap.ledger.facts.values()) {
      if (f.author !== me || f.content.type !== 'vault.config' || f.vaultOwner !== v.pubkey || f.content.item !== v.vaultId || !isPlainObject(f.content.set?.['roots'])) continue;
      for (const [fp, info] of Object.entries(f.content.set['roots'])) {
        const first = notes.first.get(fp);
        if (!isPlainObject(info) || !first || first.n <= (best?.step.n ?? 1) || first.fact.id !== f.id || first.by.some((d) => d !== me)) continue;
        best = { step: { vaultId: v.vaultId, owner: v.pubkey, fp, n: first.n, locked: false, configured: false, hello: false }, l: BigInt(f.l) };
      }
    }
    return best !== null && !rootStands(snap, best.step) && !onlyNoteLost(snap, best.step) ? [{ ...best, now: notes.first.get(currentRootOf(snap, v))?.by ?? [] }] : [];
  });
  if (made.length === 0) return null;
  for (const { device, cut, l } of removals) {
    const lost = made.filter((m) => m.l > l);
    if (lost.length === 0) continue;
    // With everybody caught up nothing is left to answer, but for a root of the removed device itself, which another phone's copy can have brought back.
    const left = afterRemoval(snap, device, me);
    if (lost.some((m) => m.now.includes(device)) || left.behind.length + left.quiet.length + left.unknown.length > 0) return { device, cut, vaults: lost.map(({ step }) => ({ ...step, fp: null, n: 0 })) };
  }
  return null;
}

/** Takes such a removal up again, where none is under way: the person said yes to it already. */
export async function settleRemoval(session: ProfileSession, ports: { clock: Clock; rng: Rng; onError?: (error: unknown) => void }): Promise<void> {
  const taken = await session.withHost(async (host: SessionHost) => {
    const snap = host.fathom().snapshot(), lost = snap && lostRoots(snap, host.profile.person, host.device.pubkey);
    if (!lost || await peekDeviceRemoval(host.keyStore) !== null) return false;
    await writeSealedJson(host.keyStore, DEVICE_REMOVAL_NAME, { v: 1, device: lost.device, confirmed: true, vaults: lost.vaults, record: null, stay: [], cut: lost.cut });
    return true;
  });
  if (taken) session.addHostPending(DEVICE_REMOVAL_FLOW, (host, signal) => runRemoveDevice(host, { ...ports, confirm: () => Promise.resolve(false) }, signal));
}
