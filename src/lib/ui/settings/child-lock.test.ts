import { describe, expect, it } from 'vitest';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { allowChildLockChange, childLockSelfKey, childMayChangeLock } from './child-lock';

describe("a child's own lock (spec 15 §3)", () => {
  it('is off by default, is on only for the child a guardian allowed, and can be taken back', async () => {
    const db = memoryDeviceDb();
    expect(await childMayChangeLock(db, 'sam-p')).toBe(false);
    await allowChildLockChange(db, 'sam-p', true);
    expect(await db.setting(childLockSelfKey('sam-p'))).toBe('1');
    expect(await childMayChangeLock(db, 'sam-p')).toBe(true);
    expect(await childMayChangeLock(db, 'ada-p')).toBe(false); // per child profile
    await allowChildLockChange(db, 'sam-p', false);
    expect(await db.setting('child-lock-self:sam-p')).toBeNull();
    expect(await childMayChangeLock(db, 'sam-p')).toBe(false);
  });
});
