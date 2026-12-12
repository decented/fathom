import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { inProcessLocks, insecureSeededRng } from '../core/ports';
import { profileKeyStore } from '../platform/browser/keystore';
import { memoryGraceSlots } from '../platform/browser/keystore-storage';
import { androidProfileKeyStore } from '../platform/android/keystore';
import { desktopProfileKeyStore } from '../platform/desktop/keystore';
import { readSignerConnection } from './key-names';
import { runPairAgain } from './pair-again';
import type { SessionSigner } from './runtime-ports';
import shipped from './signer-relays.json' with { type: 'json' };

const PERSON = 'cd'.repeat(32);
const BUNKER = 'bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(shipped[0]!);

function vaultFake() {
  const images = new Map<string, any>();
  let serial = 0;
  const load = async (key: string) => structuredClone(images.get(key) ?? { revision: '0', slots: {}, grace: null });
  const commit = async (key: string, revision: string, slots: any, grace: any) => {
    const current = images.get(key)?.revision ?? '0';
    if (current !== revision) throw Object.assign(new Error('stale'), { name: 'Busy' });
    const image = structuredClone({ revision: (++serial).toString(16).padStart(32, '0'), slots, grace });
    images.set(key, image);
    return { revision: image.revision };
  };
  return {
    android: { load: ({ namespace }: any) => load(namespace), commit: ({ namespace, revision, slots, grace }: any) => commit(namespace, revision, slots, grace), destroy: async () => undefined } as any,
    desktop: { status: async () => ({ keychain: true, profiles: [] }), load: ({ profile }: any) => load(profile), commit: ({ profile, revision, slots, grace }: any) => commit(profile, revision, slots, grace), destroy: async () => undefined } as any,
  };
}

const realPut = IDBObjectStore.prototype.put;
afterEach(() => { IDBObjectStore.prototype.put = realPut; });

/** The profile closes as the runtime's close does (abort, then lock) in the moment after the IDB write of `signer` was issued and before it commits. */
async function walk(open: () => any) {
  const ks = open();
  expect(await ks.unlockGrace()).toBe(true);
  let closed = false, logouts = 0, closes = 0, fired = 0;
  const stop = new AbortController();
  IDBObjectStore.prototype.put = function (this: any, v: any, k: any) {
    const r = realPut.call(this, v, k);
    if (JSON.stringify(k).includes('signer')) { fired++; stop.abort(); closed = true; ks.lock(); }
    return r;
  } as any;
  let errorName: unknown = null;
  const spied = { get: (n: string) => ks.get(n), delete: (n: string) => ks.delete(n), put: (n: string, b: Uint8Array) => ks.put(n, b).catch((e: any) => { errorName = e?.name; throw e; }) };
  const signer = { pubkey: PERSON, logout: async () => { logouts++; }, close: () => { closes++; } } as unknown as SessionSigner;
  let client = '';
  const r = await runPairAgain(
    { ks: spied as any, rng: insecureSeededRng('probe'), person: PERSON, stillOpen: () => !closed && !ks.isLocked(), attach: () => { throw new Error('attached'); } },
    { pair: async (key) => { client = key.pubkey; return { signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => undefined },
    stop.signal,
  );
  IDBObjectStore.prototype.put = realPut;
  const again = open();
  expect(await again.unlockGrace()).toBe(true);
  const conn = await readSignerConnection(again);
  const out = { fired, putError: errorName, result: (r as any).reason ?? 'ok', error: (r as any).error, logouts, closes, nextOpen: conn.kind, storedClientIsMine: conn.kind === 'connected' ? conn.client.pubkey === client : null };
  again.lock();
  return out;
}

// A native put has no trailing lock check, so Locked means nothing was stored (spec 01 §2): a profile closing during the put lets it land, and the attempt ends closed.
describe('a profile closing inside the write of signer, real KeyStores', () => {
  it('android', async () => {
    const idb = new IDBFactory(), locks = inProcessLocks(), v = vaultFake();
    const out = await walk(() => androidProfileKeyStore({ profileId: 'p', idb, locks, vault: v.android }));
    // The write stored the link and the profile closed around it: no logout, and the next open finds the link with its key.
    expect(out).toMatchObject({ fired: 1, putError: null, result: 'closed', logouts: 0, closes: 1, nextOpen: 'connected', storedClientIsMine: true });
  });
  it('desktop', async () => {
    const idb = new IDBFactory(), locks = inProcessLocks(), v = vaultFake();
    const out = await walk(() => desktopProfileKeyStore({ profileId: 'p', idb, locks, vault: v.desktop }));
    expect(out).toMatchObject({ fired: 1, putError: null, result: 'closed', logouts: 0, closes: 1, nextOpen: 'connected', storedClientIsMine: true });
  });
  it('browser, control', async () => {
    const idb = new IDBFactory(), locks = inProcessLocks();
    const strings = new Map<string, string>();
    const slots = { getItem: (n: string) => strings.get(n) ?? null, setItem: (n: string, x: string) => void strings.set(n, x), removeItem: (n: string) => void strings.delete(n) };
    const grace = memoryGraceSlots();
    const out = await walk(() => profileKeyStore({ profileId: 'p', idb, locks, strings: slots as any, grace, rp: { rpId: 'localhost', rpName: 'Fathom' } }));
    expect(out).toMatchObject({ fired: 1, putError: null, result: 'closed', logouts: 0, closes: 1, nextOpen: 'connected', storedClientIsMine: true });
  });
});
