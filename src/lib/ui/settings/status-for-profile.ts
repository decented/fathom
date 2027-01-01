import type { SyncStatusState } from '../../app/sync-status';

// In a file of its own: the header is there at every start of the app, and the sync panel's words aren't.

/** A shared family record ID alone cannot identify a profile's private local queue. */
export function statusForProfile(status: SyncStatusState, owner: object | null, current: object | null, recordId: string | null): SyncStatusState {
  if (!current) return { kind: 'closed' };
  if (owner !== current || (status.kind === 'ready' && status.recordId !== recordId)) return { kind: 'loading' };
  return status;
}
