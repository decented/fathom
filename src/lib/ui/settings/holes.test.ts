import { describe, expect, it } from 'vitest';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { carriedSettingKeys, holesDoneKey } from '../../app/device-db';
import { holesToShow, markHolesDone, readHolesDone } from './holes';

// Settings, Devices: the line about items a recovery cut from a retired device (spec 15 §4) has a Done. Done is kept on this device, for the profile, per retired device and per count.

const A = 'aa'.repeat(32), B = 'bb'.repeat(32);

describe('the retired-device line in Settings, Devices', () => {
  it('shows every device while nothing has been dismissed', () => {
    expect(holesToShow([{ device: A, count: 5 }, { device: B, count: 2 }], {})).toEqual([{ device: A, count: 5 }, { device: B, count: 2 }]);
  });

  it('Done hides what was shown, per device: another device still shows', async () => {
    const db = memoryDeviceDb();
    const shown = [{ device: A, count: 5 }, { device: B, count: 2 }];
    await markHolesDone(db, 'p1', [shown[0]!]);
    const done = await readHolesDone(db, 'p1');
    expect(holesToShow(shown, done)).toEqual([{ device: B, count: 2 }]);
  });

  it('shows again when the count grows, and not when it stays or falls', async () => {
    const db = memoryDeviceDb();
    await markHolesDone(db, 'p1', [{ device: A, count: 5 }]);
    const done = await readHolesDone(db, 'p1');
    expect(holesToShow([{ device: A, count: 5 }], done)).toEqual([]);
    expect(holesToShow([{ device: A, count: 3 }], done)).toEqual([]);
    expect(holesToShow([{ device: A, count: 6 }], done)).toEqual([{ device: A, count: 6 }]);
  });

  it('keeps the highest count dismissed, so a smaller Done later cannot bring an old count back', async () => {
    const db = memoryDeviceDb();
    await markHolesDone(db, 'p1', [{ device: A, count: 5 }]);
    await markHolesDone(db, 'p1', [{ device: A, count: 3 }]);
    expect(await readHolesDone(db, 'p1')).toEqual({ [A]: 5 });
  });

  it('is per profile, and anything unreadable counts as nothing dismissed', async () => {
    const db = memoryDeviceDb();
    await markHolesDone(db, 'p1', [{ device: A, count: 5 }]);
    expect(await readHolesDone(db, 'p2')).toEqual({});
    await db.putSetting(holesDoneKey('p3'), 'not json');
    expect(await readHolesDone(db, 'p3')).toEqual({});
    await db.putSetting(holesDoneKey('p3'), JSON.stringify({ [A]: 'many', [B]: -1, x: 4 }));
    expect(await readHolesDone(db, 'p3')).toEqual({});
  });

  it('a re-key carries it to the new profile', () => {
    expect(carriedSettingKeys).toContain(holesDoneKey);
  });
});
