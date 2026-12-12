import { describe, expect, it } from 'vitest';
import type { EpochAccess } from './readership';
import { calendarAccess } from './audience-access';
import { addFollow, readCommunities, setCopyLink, stopFollowing } from './communities';
import { memoryDeviceDb } from './device-db-memory';
import { copyFollowAllowance, FOLLOW_WALK_ALLOWANCE, followWalkAllowance, rememberCopyFollows } from './walk-allowances';
import type { Snapshot } from '../core';

// The allowance a copy draws on is its follow's, found from the guardian's device-local copy links; the copy's fact names no follow.
const F1 = '1'.repeat(32), F2 = '2'.repeat(32);

describe('the walk allowance of a copy\'s follow', () => {
  it('a follow\'s allowance is one budget for the app run; a copy is matched to it by its owner and item', () => {
    rememberCopyFollows('p1', [{ owner: 'fam', event: 'a', follow: F1 }, { owner: 'fam', event: 'b', follow: F2 }]);
    expect(copyFollowAllowance('p1', { owner: 'fam', id: 'a' })).toBe(followWalkAllowance(F1));
    expect(copyFollowAllowance('p1', { owner: 'fam', id: 'b' })).toBe(followWalkAllowance(F2));
    expect(followWalkAllowance(F1)).not.toBe(followWalkAllowance(F2));
    expect(followWalkAllowance(F1).remaining).toBeLessThanOrEqual(FOLLOW_WALK_ALLOWANCE);
    // A copy with no link, or another owner's item with the same id, is not matched (the views then use the shared allowance of copies).
    expect(copyFollowAllowance('p1', { owner: 'fam', id: 'c' })).toBeUndefined();
    expect(copyFollowAllowance('p1', { owner: 'other', id: 'a' })).toBeUndefined();
    rememberCopyFollows('p1', []);
    expect(copyFollowAllowance('p1', { owner: 'fam', id: 'a' })).toBeUndefined();
  });

  it('the calendar views get it through `calendarAccess`', () => {
    rememberCopyFollows('p1', [{ owner: 'fam', event: 'a', follow: F1 }]);
    const access = calendarAccess({} as Snapshot, {} as EpochAccess, 'p1');
    expect(access.copyWalkAllowance?.({ owner: 'fam', id: 'a' })).toBe(followWalkAllowance(F1));
    expect(access.copyWalkAllowance?.({ owner: 'fam', id: 'x' })).toBeUndefined();
    rememberCopyFollows('p1', []);
  });

  it('reading or writing the saved copy links remembers them (Today and reminders read them when they open)', async () => {
    const db = memoryDeviceDb();
    const added = await addFollow(db, 'p1', { publisher: 'ab'.repeat(32), identifier: 'club', relays: ['wss://r.example'] }, 1_800_000_000);
    if (!added.ok) throw new Error('follow');
    const link = { owner: 'fam', event: 'e1', follow: added.follow.id, address: `31922:${'ab'.repeat(32)}:e1`, seenId: 'f'.repeat(64), seenAt: 1 };
    expect(await setCopyLink(db, 'p1', link)).toBe(true);
    expect(copyFollowAllowance('p1', { owner: 'fam', id: 'e1' })).toBe(followWalkAllowance(added.follow.id));
    rememberCopyFollows('p1', []);
    await readCommunities(db, 'p1');
    expect(copyFollowAllowance('p1', { owner: 'fam', id: 'e1' })).toBe(followWalkAllowance(added.follow.id));
    // Unfollowing deletes the links, so the copy is no longer matched.
    await stopFollowing(db, 'p1', added.follow.id);
    expect(copyFollowAllowance('p1', { owner: 'fam', id: 'e1' })).toBeUndefined();
  });

  it('the links are kept per profile: reading another profile\'s links does not empty this one\'s', async () => {
    const db = memoryDeviceDb();
    const added = await addFollow(db, 'pA', { publisher: 'ab'.repeat(32), identifier: 'club', relays: ['wss://r.example'] }, 1_800_000_000);
    if (!added.ok) throw new Error('follow');
    await setCopyLink(db, 'pA', { owner: 'fam', event: 'e1', follow: added.follow.id, address: `31922:${'ab'.repeat(32)}:e1`, seenId: 'f'.repeat(64), seenAt: 1 });
    const a = calendarAccess({} as Snapshot, {} as EpochAccess, 'pA'), b = calendarAccess({} as Snapshot, {} as EpochAccess, 'pB');
    await readCommunities(db, 'pA');
    expect(a.copyWalkAllowance?.({ owner: 'fam', id: 'e1' })).toBe(followWalkAllowance(added.follow.id));
    await readCommunities(db, 'pB'); // another profile, with no links
    expect(a.copyWalkAllowance?.({ owner: 'fam', id: 'e1' })).toBe(followWalkAllowance(added.follow.id));
    expect(b.copyWalkAllowance?.({ owner: 'fam', id: 'e1' })).toBeUndefined();
    await stopFollowing(db, 'pA', added.follow.id);
  });
});
