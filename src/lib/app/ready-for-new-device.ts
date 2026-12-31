import type { Clock, Snapshot } from '../core';
import { listedDevice, removedHere } from '../core/bindings/signer-only';
import type { VaultEntry } from '../core/family/record';
import { copiedNotes, isNote } from '../core/keys/root-notes';
import { foldedConfigItems } from '../core/keys/vault-configs';
import type { SaveRequest } from '../core/pipeline/save';
import { peekDeviceRemoval } from './device-removal';
import { rootsOwedFor } from './roots-after-restore';
import type { ProfileSession } from './runtime';
import type { SessionHost, Timers } from './runtime-ports';

// Before a second device of a guardian is set up by camera (spec 02 §3 "Settings another guardian wrote"): the new device takes the children's settings from the devices it can attribute, its person's own. Where
// those that hold are another guardian's, this device writes them once more itself. In the ordinary app, before the set-up opens: that stops the sync this waits for.

/** Why no code is asked for yet. `not-yet` has no words of its own. */
export type NotReady = 'still-reading' | 'removal-unfinished' | 'unread-guardian' | 'removal-pending' | 'scope-too-large' | 'not-listed' | 'not-yet';
const WAIT_SEC = 120, AGAIN_MS = 1000, WRITES_MAX = 3;
/** One check of a large family can take longer than the wait on a slow phone. Where something changed meanwhile, that alone is no reason to give up: so often it looks, whatever the time. */
const LOOKS_MIN = 3;

/** Why the settings of these vaults can't be relied on yet, where something would be written again or left out. */
function unsettled(snap: Snapshot, person: string, covered: readonly VaultEntry[]): NotReady | null {
  const { ledger } = snap, { record } = ledger;
  for (const { pubkey } of record.guardians) if (rootsOwedFor(snap, pubkey).some((owed) => covered.some((v) => v.vaultId === owed.vaultId))) return pubkey === person ? 'removal-pending' : 'removal-unfinished';
  // Listed devices only: otherwise anyone who once had a key could hold this up for good.
  const theirs = new Set(record.guardians.flatMap((g) => record.devices[g.pubkey] ?? []).filter((device) => !removedHere(ledger, device)));
  const closed = covered.some((v) => Object.values(v.tiers).some((tier) => [...ledger.unopened(tier)].some((by) => theirs.has(by))));
  return closed || [...theirs].some((device) => ledger.heldFacts(device).some((f) => f.content?.type === 'vault.config' && f.status.kind === 'parked')) ? 'unread-guardian' : null;
}

/** Whose removal the new device couldn't know of yet: one of this person's, or that this device hasn't finished, or another guardian's. */
function unshown({ ledger }: Snapshot, person: string, device: string): NotReady {
  return ledger.devices.get(device)?.person === person || ledger.heldBack?.has(device) || ledger.removals.some((r) => r.device === device && r.signer === person) ? 'removal-pending' : 'removal-unfinished';
}

async function look(host: SessionHost, mayWrite: boolean, signal: AbortSignal): Promise<'ready' | 'again' | 'reading' | 'written' | NotReady> {
  const f = host.fathom(), { person } = host.profile, me = host.device.pubkey, checked = await f.checkDeviceSetupSource({ signal }), snap = f.snapshot();
  if (checked.kind === 'refused' && ['busy', 'stale-scope'].includes(checked.reason)) return 'again';
  const record = snap?.ledger.record; if (!snap || !record) return 'ready';
  const covered = record.vaults.filter((v) => v.pubkey === person || record.children.some((c) => c.pubkey === v.pubkey && c.links.some((l) => l.guardian === person))), read = host.sync?.familyRead().read === true;
  if (checked.kind === 'refused') {
    // The set-up says itself why it gives no code. Only what lies unread here, or a removal that isn't finished, is said more plainly.
    const why = checked.reason === 'state-not-ready' ? unsettled(snap, person, covered) ?? (checked.removed === undefined ? null : unshown(snap, person, checked.removed)) : null;
    return why === null ? 'ready' : read ? why : 'reading';
  }
  if (checked.unproved.length === 0 && !checked.leavesOut) return 'ready';
  // 04 §5 "Facts before sending": else an older setting could be put over a newer one.
  if (!read) return 'reading';
  const why = unsettled(snap, person, covered); if (why) return why;
  if (checked.unproved.length === 0) return 'ready';
  if (!mayWrite) return 'not-yet';
  if (await peekDeviceRemoval(host.keyStore) !== null) return 'removal-pending';
  const here = snap.ledger.devices.get(me), items = foldedConfigItems(snap), requests: SaveRequest[] = [], expectedItems: { vaultOwner: string; item: string; type: 'vault.config'; factIds: readonly string[] | null }[] = [];
  if (here?.person !== person || removedHere(snap.ledger, me) || snap.ledger.conflicts.has(me)) return 'not-yet';
  if (!listedDevice(record, person, me)) return 'not-listed';
  for (const vaultId of checked.unproved) {
    const v = covered.find((x) => x.vaultId === vaultId), at = items.get(vaultId), state = at?.result.state;
    if (!v || v.pubkey === person || !at || !state || !isNote(state.fields['roots']) || !f.writesUnderRoot(vaultId)) return 'not-yet';
    requests.push({ vaultOwner: v.pubkey, tierName: 'keepers', content: { type: 'vault.config', item: at.item, op: 'create', set: { ...state.fields, roots: copiedNotes(snap, v, state.fields['roots'], at.item) } } });
    expectedItems.push({ vaultOwner: v.pubkey, item: at.item, type: 'vault.config', factIds: state.factIds });
  }
  if (signal.aborted) return 'again';
  if (f.snapshot() !== snap) return 'again';
  const saved = await f.saveMany(requests, { expectedItems });
  return saved.ok ? 'written' : saved.reason === 'fact-too-large' ? 'scope-too-large' : 'again';
}

/** Answers once a code can be asked for, or why not; null once `signal` ends it. Nothing is written where the new device can prove what holds, so a second code writes nothing. */
export async function readyForNewDevice(session: Pick<ProfileSession, 'withHost'>, ports: { clock: Clock; timers: Timers }, signal: AbortSignal): Promise<{ ready: true } | { ready: false; reason: NotReady } | null> {
  const until = ports.clock.nowSeconds() + WAIT_SEC;
  for (let writes = 0, looks = 1; !signal.aborted; looks++) {
    const found = await session.withHost((host) => look(host, writes < WRITES_MAX, signal)); if (signal.aborted) return null;
    if (found === 'ready') return { ready: true };
    if (found === 'written') { writes++; continue; }
    if (found !== 'again' && found !== 'reading') return { ready: false, reason: found };
    if (ports.clock.nowSeconds() >= until && (found === 'reading' || looks >= LOOKS_MIN)) return { ready: false, reason: found === 'reading' ? 'still-reading' : 'not-yet' };
    await new Promise<void>((done) => { const cancel = ports.timers.schedule(AGAIN_MS, () => { signal.removeEventListener('abort', end); done(); }), end = (): void => { cancel(); done(); }; signal.addEventListener('abort', end, { once: true }); });
  }
  return null;
}
