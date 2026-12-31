import { deviceItemId, type Fathom, heldPastChain, type KeyStore, type Snapshot } from '../core';
import { cutBySelf } from '../core/pipeline/standing-cut';
import type { DeletedRow } from '../core/store/store';
import { ask, liveFathom, saved, Stop } from './child-profile';
import { currentCut } from './device-removal';
import { CorruptValue, readSealedJson, removeChildDeviceName, writeSealedJson } from './key-names';
import { removalFacts } from './removal-signature';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

// What a child wrote on a phone of its own stays with the family when that phone is removed (spec 02 §4 "Closed before it is cut"). Such a phone has no signer, so no batch covers its writing until a guardian signs one, and
// the earliest cut of a device wins for good: so a guardian with a link from the child signs closing batches over all that is held of it, and the identity's removal at the last of them, before anything names a cut.
// Loaded only where a child's device is removed.

/** The person's yes to removing a child's device, kept until the family has the removal: a removal that waits for My Signet goes on after a reload, and nobody is asked twice. */
export interface RemovalYes {
  v: 1;
  /** How many items the question said would be hidden. Null: it said that some may be, without knowing how many, so no number is asked about again. */
  told: number | null;
  /** My Signet said no to confirming the writing. `ask`: the person pressed "Remove it anyway" and is asked once more; `yes`: they said yes to that as well. */
  anyway: 'ask' | 'yes' | null;
}

export async function readYes(ks: Pick<KeyStore, 'get'>, device: string): Promise<RemovalYes | null> {
  const o = await readSealedJson(ks as KeyStore, removeChildDeviceName(device)).catch((e: unknown) => (e instanceof CorruptValue ? null : Promise.reject(e))); // one that can't be read is no yes: nothing is cut on it
  if (o === null || !(o['told'] === null || typeof o['told'] === 'number') || !(o['anyway'] === null || o['anyway'] === 'ask' || o['anyway'] === 'yes')) return null;
  return { v: 1, told: o['told'], anyway: o['anyway'] };
}
export const keepYes = (ks: KeyStore, device: string, yes: RemovalYes): Promise<void> => writeSealedJson(ks, removeChildDeviceName(device), { ...yes });

/** The yes has done its work, or it is taken back: with it goes whatever My Signet is still asked for, or has signed and nobody stored. */
export async function endYes(host: SessionHost, device: string, signal: AbortSignal): Promise<void> {
  await liveFathom(host, signal).forgetClosing(host.signer, device, 'all');
  await host.keyStore.delete(removeChildDeviceName(device));
}

/** The children's devices, of those the family knows, whose removal the person said yes to and that isn't finished. */
export async function childDevicesBeingRemoved(ks: Pick<KeyStore, 'get'>, snap: Snapshot | null): Promise<string[]> {
  const children = new Set(snap?.records.at(-1)?.children.map((c) => c.pubkey)), out: string[] = [];
  for (const [device, b] of snap?.ledger.devices ?? []) if (children.has(b.person) && (await readYes(ks, device)) !== null) out.push(device);
  return out.sort();
}

/** "Remove it anyway", once My Signet has said no: the person is asked once more. */
export async function askAnyway(host: Pick<SessionHost, 'keyStore'>, device: string): Promise<void> {
  const yes = await readYes(host.keyStore, device);
  if (yes !== null && yes.anyway === null) await keepYes(host.keyStore, device, { ...yes, anyway: 'ask' });
}

/**
 * How many of the device's items closing batches can't cover (spec 03 §3): those past a counter that is held neither as a fact nor as a deleted row (`deleted`), because a batch's range has no gaps. Counted as
 * `heldPastChain` counts.
 */
export function cannotKeep(snap: Snapshot, deleted: readonly DeletedRow[], device: string, person: string): number {
  const held = new Set<number | null>([...snap.ledger.heldFacts(device).map((f) => f.counter), ...deleted.filter((d) => d.type === 'event' && d.author === device).map((d) => d.c)]);
  let end = snap.ledger.chainFor(device, person).at(-1)?.range[1] ?? 0;
  while (held.has(end + 1)) end++;
  return heldPastChain(snap, device, person, end);
}

/** The cut this device's own removal of `device` names, or null while it has written none. The identity's removal that a closing carries isn't one. */
export function ownCut(snap: Snapshot, person: string, device: string, me: string): string | null {
  for (const f of removalFacts(snap, person, device)) { const cut = f.author === me ? cutBySelf(f.content) : undefined; if (typeof cut === 'string') return cut; }
  return null;
}
/** The cut of a removal that this person's identity signed and that is in effect: what a closing ended with. */
export function signedCut(snap: Snapshot, device: string, person: string): string | null {
  const inEffect = new Set(snap.ledger.devices.get(device)?.cuts.flatMap((c) => (c.by === 'identity' ? [c.cut] : [])));
  return snap.ledger.removals.find((r) => r.device === device && r.signer === person && inEffect.has(r.cut))?.cut ?? null;
}

/** This device's own removal (spec 02 §4). `still`: asked with the write lock held, false saves nothing. False when it was not saved for that. */
export async function writeOwn(f: Fathom, at: { child: string; device: string; cut: string }, still: () => boolean = () => true): Promise<boolean> {
  const r = await f.saveMany([{ vaultOwner: at.child, tierName: 'own', content: { type: 'device', item: deviceItemId(at.device), op: 'edit', set: { removal: { cut: at.cut, by: 'device' } } } }], { still });
  if (!r.ok && r.reason === 'refused' && r.detail === 'stale-item') return false;
  saved(r);
  return true;
}

/**
 * This device's own removal at the last batch known here, for what can't be closed or the person said to drop. What it cuts is looked at under the write lock: a batch, a closing or a removal that came in since the
 * question leaves the chain or the device's cuts otherwise, and then nothing is written, because that cut would be an earlier one. `may`: whether what the cut leaves out is still what the person agreed to.
 */
export function writeOwnAtLast(f: Fathom, snap: Snapshot, at: { child: string; device: string }, may: (now: Snapshot) => boolean): Promise<boolean> {
  const cut = currentCut(snap, at.device, at.child);
  return writeOwn(f, { ...at, cut }, () => {
    const now = f.snapshot(), bound = now?.ledger.devices.get(at.device);
    return now !== null && bound !== undefined && bound.cuts.length === 0 && currentCut(now, at.device, at.child) === cut && may(now);
  });
}

/** Closings that look again for what came in while My Signet was asked. The next still covers all that is held as it begins, but isn't put off by what comes after that: a phone in somebody else's hand that never
 * stops writing can still be removed. */
const LOOKS = 3;
/** And this many more, for a last one that found another batch of the device's own. */
const MOST = 8;

/**
 * Closing batches over everything held of a child's device, and the identity's removal at the last of them (`closeChildDevice`), stored together. The cut once that is done; `again` when what is known of the device changed so that
 * the flow has to look at it anew; `ask` when more can't be kept than the person was told. Stops while My Signet hasn't answered, and when it said no: nothing is cut then.
 */
export async function closeWriting(host: SessionHost, at: { child: string; device: string }, told: number | null, signal: AbortSignal): Promise<{ cut: string } | 'again' | 'ask'> {
  for (let round = 0; round < MOST; round++) {
    const f = liveFathom(host, signal);
    let more = false;
    const beforeStore = async (): Promise<boolean> => {
      const snap = f.snapshot();
      more = told !== null && snap !== null && cannotKeep(snap, await host.store.deletedRows(at.device), at.device, at.child) > told;
      return !more;
    };
    const last = round >= LOOKS;
    if (last) await f.forgetClosing(host.signer, at.device, 'removal'); // it names the batch before what came in since
    const r = await ask(f.closeChildDevice(host.signer, at.device, last ? { beforeStore, dropLater: true } : { beforeStore }), signal);
    if (r.ok) return { cut: r.cut };
    if (more) return 'ask';
    switch (r.reason) {
      case 'more-to-close': continue; // My Signet has answered, and more came in meanwhile: the next round closes over that too
      case 'waiting-for-signer': throw new Stop({ status: 'waiting', cause: 'signer' });
      case 'not-writer':
      case 'no-family':
      case 'recovery-in-progress': throw new Stop({ status: 'waiting', cause: 'working' });
      case 'already-removed':
      case 'not-linked':
      case 'not-a-child-device': return 'again';
      case 'signer-refused': throw new Stop(WRITING_REFUSED);
      case 'child-tier-missing': throw new Stop({ status: 'refused', detail: r.reason }); // without the child's keys this device can't write a removal of its own either
      default: throw new Stop({ status: 'refused', detail: 'child-writing-stuck' });
    }
  }
  throw new Stop({ status: 'waiting', cause: 'working' });
}

/** My Signet said no to confirming what the child wrote on the device: nothing is removed, and the page offers both ways on. */
export const WRITING_REFUSED: PendingOutcome = { status: 'refused', detail: 'child-writing-refused' };
