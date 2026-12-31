import type { LookOperation, LookResult } from '../../app/look-for-sync';
import type { ProfileSession } from '../../app/runtime';

/** "Look for it now" (spec 05 §1): one look at a time for the open session. It goes on while the person is on another screen, and ends with the session. */
class SyncLook {
  looking = $state(false);
  found = $state<LookResult | null>(null);
  private op: LookOperation | null = null;
  private of: object | null = null;
  /** The family record this device held when the look ended. */
  private record: string | null = null;

  /** Another session: what an earlier one found says nothing about it. */
  watch(session: object | null): void {
    if (session === this.of) return;
    this.of = session; this.op = null; this.looking = false; this.found = null;
  }
  /** What the last look of this session found, as long as it holds: "on" while the newest version has sync on, anything else until there is another version. */
  holds(session: object | null, newest: { eventId: string; storage: { mode: number } } | null): LookResult | null {
    if (!this.found || session !== this.of) return null;
    return (this.found.kind === 'looked' && this.found.sync === 'on' ? newest?.storage.mode !== 1 : newest?.eventId === this.record) ? this.found : null;
  }
  press(session: Pick<ProfileSession, 'closed' | 'lookForSync' | 'snapshot'> | null): void {
    if (!session || session.closed || this.looking) return;
    this.watch(session);
    const op = session.lookForSync();
    this.op = op; this.looking = true; this.found = null;
    const ended = (result: LookResult): void => { if (this.op === op) { this.record = session.snapshot()?.ledger.record.eventId ?? null; this.found = result; } };
    void op.result.then(ended, () => ended({ kind: 'refused', reason: 'not-now' }))
      .finally(() => { if (this.op === op) { this.op = null; this.looking = false; } });
  }
  stop(): void { this.op?.cancel(); }
}
export const syncLook = new SyncLook();
