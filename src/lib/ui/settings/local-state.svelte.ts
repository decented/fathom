import type { Snapshot } from '../../core';
import type { LeftRelay, ProfileSession } from '../../app/runtime';
import type { SyncStatusState } from '../../app/sync-status';
import { shell } from '../shell/shell.svelte';
import { statusForProfile } from './status-for-profile';

/** Bind local-only observers to the actual open session, never the person-space switcher.
 * Ownership guards also hide the previous profile before Svelte runs effect cleanup.
 */
export function localSettingsState(queue: boolean | (() => boolean) = false): { readonly snapshot: Snapshot | null; readonly status: SyncStatusState; readonly leftRelays: readonly LeftRelay[]; refresh(): void } {
  let owner = $state.raw<ProfileSession | null>(null);
  let snapshot = $state.raw<Snapshot | null>(null);
  let status = $state.raw<SyncStatusState>({ kind: 'closed' });
  let left = $state.raw<readonly LeftRelay[]>([]);
  const open = $derived(shell.snap.session);
  const wanted = $derived(typeof queue === 'function' ? queue() : queue);
  $effect(() => {
    const session = open, queue = wanted;
    let alive = true;
    owner = session; snapshot = session?.snapshot() ?? null;
    status = queue ? session?.syncStatus() ?? { kind: 'closed' } : { kind: 'closed' };
    left = session?.leftRelays() ?? [];
    if (!session) return;
    // The relays a switch left come from the head record and from sealed notes that are read after it, so they are read again on either change.
    const readLeft = (): void => { if (alive) left = session.leftRelays(); };
    const offLeft = session.subscribeLeftRelays(readLeft);
    const offSnapshot = session.subscribeSnapshot((value) => { if (alive) { snapshot = value; readLeft(); } });
    const offStatus = queue ? session.subscribeSyncStatus((value) => { if (alive) status = value; }) : () => {};
    return () => { alive = false; offLeft(); offSnapshot(); offStatus(); };
  });
  return {
    get snapshot() { return owner === shell.snap.session ? snapshot : null; },
    get leftRelays() { return owner === shell.snap.session ? left : []; },
    get status() { return statusForProfile(status, owner, shell.snap.session, owner === shell.snap.session ? snapshot?.ledger.record.eventId ?? null : null); },
    refresh() { shell.snap.session?.refreshSyncStatus(); },
  };
}
