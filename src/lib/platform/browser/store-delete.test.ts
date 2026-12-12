import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { dbName } from '../../core';
import { openIdbStore } from '../idb/idb-store';
import { deleteIdbStore } from './store-delete';

const DEVICE = 'ab'.repeat(32);
const names = async (f: IDBFactory): Promise<string[]> => (await f.databases()).map((d) => d.name!);

describe('deleteIdbStore (spec 01 §4 Remove, 05 §4)', () => {
  it('deletes the profile database by name and leaves the others', async () => {
    const factory = new IDBFactory();
    const mine = await openIdbStore({ factory, devicePubkey: DEVICE });
    const other = await openIdbStore({ factory, devicePubkey: 'cd'.repeat(32) });
    expect(await names(factory)).toContain(dbName(DEVICE));
    await mine.close();
    await deleteIdbStore({ factory, devicePubkey: DEVICE });
    expect(await names(factory)).toEqual([dbName('cd'.repeat(32))]);
    await other.close();
    await deleteIdbStore({ factory, devicePubkey: DEVICE }); // nothing there: fine
  });
});
