import { setTimeout } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type Family, familyOnRelay, type Phone, save } from '../../../test/fixtures/family-on-relay';
import { sendingOf, syncIndicator } from '../ui/shell/indicator';
import type { SyncStatusState } from './sync-status';

// The header's mark on whole phones (spec 15 §1): it comes to "Up to date" once everything is sent, keys and copies for other devices too, and leaves it while the relay takes nothing.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
/** What the header is told. */
function header(p: Phone): () => string {
  let last: SyncStatusState = { kind: 'closed' }; p.session.subscribeSyncStatus((s) => { last = s; });
  return () => { const s = p.session.state(); return syncIndicator(s.scheduler, s.signerNeedsTap === true, p.session.snapshot()!.ledger.record.storage.mode, s.keysPending === true, sendingOf(last)).kind; };
}
const becomes = async (f: Family, of: () => string, kind: string, most = 60): Promise<string> => { for (let n = 0; n < most && of() !== kind; n++) { await f.pass(1); await setTimeout(60); } return of(); };

describe('the header on a phone with a relay', { timeout: 900_000 }, () => {
  it.each(['mum', 'dad', 'sam'] as const)('says up to date once all is sent, and not while the relay takes nothing (%s)', async (who) => {
    const f = await familyOnRelay(`header ${who}`); open.push(f);
    const p = await f.phone(who), says = header(p), own = f.sc.fx.people[who].pubkey;
    expect(says()).not.toBe('synced');
    expect(await becomes(f, says, 'synced')).toBe('synced');
    f.relay.away.for = () => true; await save(p, own, 1, who === 'sam' ? 'own' : 'family');
    expect(await becomes(f, says, 'unsent', 20)).toBe('unsent'); await f.pass(5); expect(says()).toBe('unsent');
    f.relay.away.for = null;
    expect(await becomes(f, says, 'synced')).toBe('synced');
    expect(f.errors).toEqual([]);
  });
});
