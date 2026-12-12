import type { ProfileSession } from '../../app/runtime';
import type { ProfileRow } from '../../app/profiles';
import type { Snapshot } from '../../core';

/** The open child's own session is the authority on which epochs its device holds.
 * Keep only opaque access metadata in memory. No event, text, key or viewing history is kept. */
const access = new Map<string, { device: string; record: string; epochs: Set<string> }>();

export function watchLocalAudience(session: ProfileSession): () => void {
  const profile = session.profile;
  if (session.closed || profile.role !== 'child') return () => {};
  function update(snap: Snapshot | null): void {
    if (session.closed) return;
    access.delete(profile.id);
    if (!snap) return;
    const core = session.fathom();
    const epochs = new Set<string>();
    for (const fact of snap.ledger.facts.values()) {
      if (fact.tierName === 'audience' && core.canReadEpoch(fact.tierId, fact.epochId)) epochs.add(fact.tierId + '/' + fact.epochId);
    }
    access.set(profile.id, { device: profile.device, record: snap.ledger.record.eventId, epochs });
  }
  update(session.snapshot());
  return session.subscribeSnapshot(update);
}

export function localAudienceReady(snap: Snapshot, profile: ProfileRow, ids: readonly string[]): boolean {
  const known = access.get(profile.id);
  if (!known || profile.role !== 'child' || known.device !== profile.device || known.record !== snap.ledger.record.eventId || !ids.length) return false;
  return ids.every(id => {
    const fact = snap.ledger.facts.get(id);
    return !!fact && fact.tierName === 'audience' && known.epochs.has(fact.tierId + '/' + fact.epochId);
  });
}
