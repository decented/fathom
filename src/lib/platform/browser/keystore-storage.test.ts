import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { fathomKeystoreStorage, GRACE_STORE, idbGraceSlots, KEYS_DB, openKeysDb, VALUES_STORE, memoryGraceSlots, type StringSlots } from './keystore-storage';

function mapSlots(): StringSlots & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

// fake-indexeddb cannot structured-clone a CryptoKey, so these use a plain stand-in for the handle: they test the plumbing only.
// Real grace mode (a non-extractable key in IndexedDB) is tested in Chromium by M2 Task 21.
const handle = (id: number): CryptoKey => ({ id }) as unknown as CryptoKey;

describe('fathomKeystoreStorage (spec 14 §3)', () => {
  it('passes string slots through under keystore-kit\'s own keys', () => {
    const strings = mapSlots();
    const s = fathomKeystoreStorage({ namespace: 'fathom-p1', strings, grace: memoryGraceSlots() });
    s.setItem('fathom-p1.pin.encryptedKey', 'x');
    expect(strings.map.get('fathom-p1.pin.encryptedKey')).toBe('x');
    expect(s.getItem('fathom-p1.pin.encryptedKey')).toBe('x');
    s.removeItem('fathom-p1.pin.encryptedKey');
    expect(s.getItem('fathom-p1.pin.encryptedKey')).toBeNull();
  });

  it('refuses a slot outside its namespace, so one profile cannot read or clobber another', () => {
    const strings = mapSlots();
    strings.map.set('fathom-p2.method', 'pin');
    const s = fathomKeystoreStorage({ namespace: 'fathom-p1', strings, grace: memoryGraceSlots() });
    expect(() => s.getItem('fathom-p2.method')).toThrow('outside namespace');
    expect(() => s.setItem('fathom-p10.method', 'x')).toThrow('outside namespace');
    expect(() => s.setItem('fathom-p1method', 'x')).toThrow('outside namespace');
    expect(() => s.removeItem('keystore.method')).toThrow('outside namespace');
    expect(strings.map.get('fathom-p2.method')).toBe('pin');
  });

  it('keeps one grace key per namespace (memory slots)', async () => {
    const slots = memoryGraceSlots();
    // The slot comes from the namespace inside fathomKeystoreStorage, so one profile cannot be handed another's.
    const a = fathomKeystoreStorage({ namespace: 'fathom-a', strings: mapSlots(), grace: slots });
    const b = fathomKeystoreStorage({ namespace: 'fathom-b', strings: mapSlots(), grace: slots });
    await a.saveGraceKey(handle(1), 'wa');
    await b.saveGraceKey(handle(2), 'wb');
    expect((await a.getGraceKey())?.wrapped).toBe('wa');
    expect((await b.getGraceKey())?.wrapped).toBe('wb');
    await a.clearGraceKey();
    expect(await a.getGraceKey()).toBeNull();
    expect((await b.getGraceKey())?.wrapped).toBe('wb');
  });

  it('keepingGrace lets burn() wipe the string slots but not the grace key, and only while it runs', async () => {
    const strings = mapSlots();
    const s = fathomKeystoreStorage({ namespace: 'fathom-a', strings, grace: memoryGraceSlots() });
    await s.saveGraceKey(handle(1), 'wa');
    s.setItem('fathom-a.method', 'grace');
    await s.keepingGrace(async () => {
      s.removeItem('fathom-a.method');
      await s.clearGraceKey();
    });
    expect(strings.map.size).toBe(0);
    expect((await s.getGraceKey())?.wrapped).toBe('wa');
    await s.clearGraceKey();
    expect(await s.getGraceKey()).toBeNull();
  });

  it('keeps one grace key per namespace in the grace store of fathom-keys, and survives a new connection', async () => {
    const idb = new IDBFactory();
    const one = idbGraceSlots(idb);
    await one.slot('fathom-a').save({ handle: handle(1), wrapped: 'wa' });
    await one.slot('fathom-b').save({ handle: handle(2), wrapped: 'wb' });
    const again = idbGraceSlots(idb);
    expect((await again.slot('fathom-a').get())?.wrapped).toBe('wa');
    expect((await again.slot('fathom-b').get())?.wrapped).toBe('wb');
    expect(await again.slot('fathom-c').get()).toBeNull();
    await again.slot('fathom-a').clear();
    expect(await again.slot('fathom-a').get()).toBeNull();
    expect((await again.slot('fathom-b').get())?.wrapped).toBe('wb');
    // One database: grace keys are a second object store beside the sealed values (14 §3).
    expect((await idb.databases()).map((d) => d.name)).toEqual([KEYS_DB]);
    const db = await openKeysDb(idb);
    expect([...db.objectStoreNames].sort()).toEqual([GRACE_STORE, VALUES_STORE]);
    db.close();
  });

  it('rejects an empty namespace', () => {
    expect(() => fathomKeystoreStorage({ namespace: '', strings: mapSlots(), grace: memoryGraceSlots() })).toThrow();
  });
});
