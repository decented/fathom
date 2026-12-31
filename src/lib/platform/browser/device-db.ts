import { type DeviceDb, type ExchangeRow, type NewExchangeRow } from '../../app/device-db';
import { stepAside } from '../idb/step-aside';
import type { ProfileRow } from '../../app/profiles';
import { assertNoDeviceSetupMarker, captureProfilePatch, type ProfileInsert } from '../../app/device-db';

// IndexedDB `fathom-device` (spec 05 §4): the profile registry, device settings and the exchange between profiles, plus a
// BroadcastChannel that announces new rows to other tabs. The factory and the channel are parameters; the `indexedDB` and
// `BroadcastChannel` globals are only used by `openBrowserDeviceDb`, so tests run on fake-indexeddb and an in-memory channel.

export const DEVICE_DB_NAME = 'fathom-device';
export const EXCHANGE_CHANNEL = 'fathom-exchange';
const VERSION = 2;

/** The part of BroadcastChannel this adapter uses. */
export interface ChannelPort {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

/** Resolves when the transaction has committed (durable). */
function committed(tx: IDBTransaction): Promise<void> {
  const p = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
  p.catch(() => {}); // a method that threw before awaiting it must not leave an unhandled rejection
  return p;
}



async function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  const { upgrade } = await import('./device-db-upgrade');
  return new Promise((resolve, reject) => {
    const open = factory.open(DEVICE_DB_NAME, VERSION);
    open.onupgradeneeded = (e) => upgrade(open.result, e.oldVersion, open.transaction);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('IndexedDB open failed'));
  });
}

/** `onVersionChange`: a newer tab wants to upgrade this database; awaited (briefly) before the connection closes (see `stepAside`). */
export async function openDeviceDb(args: { factory: IDBFactory; keyRange?: typeof IDBKeyRange; channel?: ChannelPort | null; onVersionChange?: () => void | Promise<void> }): Promise<DeviceDb> {
  const range = (): typeof IDBKeyRange => args.keyRange ?? IDBKeyRange;
  const db = await openDb(args.factory);
  db.onversionchange = () => void stepAside(db, args.onVersionChange); // another connection wants to upgrade: say so, then step aside
  const channel = args.channel ?? null;
  const listeners = new Set<(head: number) => void>();
  const tell = (head: number): void => {
    for (const fn of [...listeners]) {
      try {
        fn(head);
      } catch {
        // A listener's failure is its own.
      }
    }
  };
  if (channel) {
    channel.onmessage = (e) => {
      const head = typeof e.data === 'object' && e.data !== null ? (e.data as { head?: unknown }).head : undefined;
      if (typeof head === 'number') tell(head);
    };
  }

  const sorted = (rows: ProfileRow[]): ProfileRow[] => rows.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

  const insert = async (input: ProfileInsert, reservation?: { value: string }): Promise<ProfileRow> => {
    assertNoDeviceSetupMarker(input); const row = { ...input }; assertNoDeviceSetupMarker(row);
    row.setup = row.setup === null ? null : { ...row.setup };
    const { insertProfile } = await import('./device-db-profile-write');
    return insertProfile(db, range, row, reservation);
  };

  return {
    async profiles() {
      return sorted(await req(db.transaction('profiles', 'readonly').objectStore('profiles').getAll() as IDBRequest<ProfileRow[]>));
    },
    async profile(id) {
      return (await req(db.transaction('profiles', 'readonly').objectStore('profiles').get(id) as IDBRequest<ProfileRow | undefined>)) ?? null;
    },
    async addProfile(row) {
      return insert(row);
    },
    async reserveDeviceSetupProfile(row, reservation) {
      return insert(row, { value: reservation });
    },
    async updateProfile(id, input) {
      const patch = captureProfilePatch(input);
      const { patchProfile } = await import('./device-db-profile-write');
      return patchProfile(db, id, patch);
    },
    async syncFamilyLabels(input) {
      const update = { ...input }, members: Array<(typeof input.members)[number]> = [];
      const count = update.members.length;
      for (let i = 0; i < count; i++) members.push({ ...update.members[i]! });
      update.members = members;
      const { syncFamilyLabels } = await import('./device-db-profile-write');
      return syncFamilyLabels(db, update);
    },
    async updateSetup(id, expectSeq, input) {
      const patch = captureProfilePatch(input, true);
      const { patchSetup } = await import('./device-db-profile-write');
      return patchSetup(db, id, expectSeq, patch);
    },
    async advance(id, input) {
      const to = { ...input, hold: [] as number[], release: [] as number[] };
      const hold = input.hold ?? [], release = input.release ?? [];
      const heldCount = hold.length, releasedCount = release.length;
      for (let i = 0; i < heldCount; i++) to.hold.push(hold[i]!);
      for (let i = 0; i < releasedCount; i++) to.release.push(release[i]!);
      const { advanceProfile } = await import('./device-db-profile-write');
      return advanceProfile(db, id, to);
    },
    async held(profile) {
      const keys = await req(db.transaction('held', 'readonly').objectStore('held').getAllKeys(range().bound([profile, 0], [profile, Infinity])));
      return keys.map((k) => (k as [string, number])[1]);
    },
    async removeProfile(id) {
      const { removeProfile } = await import('./device-db-profile-write');
      return removeProfile(db, range(), id);
    },
    async setting(key) {
      return ((await req(db.transaction('settings', 'readonly').objectStore('settings').get(key))) as string | undefined) ?? null;
    },
    async putSetting(key, value) {
      const tx = db.transaction('settings', 'readwrite');
      const done = committed(tx);
      if (value === null) tx.objectStore('settings').delete(key);
      else tx.objectStore('settings').put(value, key);
      await done;
    },
    async append(input, checkpoint) {
      const rows: NewExchangeRow[] = [], count = input.length;
      for (let i = 0; i < count; i++) {
        const row = { ...input[i]! };
        if (row.kind === 'blob') row.bytes = new Uint8Array(row.bytes);
        rows.push(row);
      }
      const published = checkpoint ? { ...checkpoint } : undefined;
      const { append } = await import('./device-db-exchange-write');
      return append(db, rows, published, head => { channel?.postMessage({ head }); tell(head); });
    },
    async after(seq, limit, maxBytes = Infinity) {
      const { after } = await import('./device-db-exchange-read');
      return after(db, range(), seq, limit, maxBytes);
    },
    async rowsAt(seqs, maxBytes = Infinity) {
      const owned: number[] = [], count = seqs.length;
      for (let i = 0; i < count; i++) owned.push(seqs[i]!);
      const { rowsAt } = await import('./device-db-exchange-read');
      return rowsAt(db, owned, maxBytes);
    },
    async hasBlob(hash, tier, to) {
      const { hasBlob } = await import('./device-db-exchange-read');
      return hasBlob(db, hash, tier, to);
    },
    async exchangeSize() {
      const { exchangeSize } = await import('./device-db-exchange-read');
      return exchangeSize(db);
    },
    async head() {
      return ((await req(db.transaction('meta', 'readonly').objectStore('meta').get('head'))) as number | undefined) ?? 0;
    },
    async deleteThrough(seq, except) {
      except = except ? new Set(except) : undefined;
      const tx = db.transaction(['exchange', 'blobBytes'], 'readwrite');
      const done = committed(tx);
      const os = tx.objectStore('exchange');
      const bytes = tx.objectStore('blobBytes');
      const upTo = range().upperBound(seq);
      let n: number;
      if (!except?.size) {
        n = await req(os.count(upTo));
        if (n > 0) {
          os.delete(upTo);
          bytes.delete(upTo);
        }
      } else {
        // spec 05 §4: a held row pins only itself, so the keys in range are deleted one by one, skipping the held ones.
        const keys = (await req(os.getAllKeys(upTo))).filter((k) => !except.has(k as number));
        for (const k of keys) {
          os.delete(k);
          bytes.delete(k);
        }
        n = keys.length;
      }
      await done;
      return n;
    },
    async deleteIds(input) {
      const ids = { events: [] as string[], blobs: [] as string[] };
      const events = input.events, blobs = input.blobs, eventCount = events.length, blobCount = blobs.length;
      for (let i = 0; i < eventCount; i++) ids.events.push(events[i]!);
      for (let i = 0; i < blobCount; i++) ids.blobs.push(blobs[i]!);
      const tx = db.transaction(['exchange', 'blobBytes', 'held'], 'readwrite');
      const done = committed(tx);
      const os = tx.objectStore('exchange');
      const index = os.index('kindId');
      const keys = new Set<IDBValidKey>();
      // spec 05 §7: [kind, id] is the index key, so an event id never finds a blob row and a hash never finds an event row.
      for (const id of ids.events) for (const k of await req(index.getAllKeys(['event', id]))) keys.add(k);
      for (const id of ids.blobs) for (const k of await req(index.getAllKeys(['blob', id]))) keys.add(k);
      const heldBySeq = tx.objectStore('held').index('seq');
      for (const k of keys) {
        os.delete(k);
        tx.objectStore('blobBytes').delete(k);
        // spec 05 §4: an erased row is no longer held for anyone.
        for (const hk of await req(heldBySeq.getAllKeys(k))) tx.objectStore('held').delete(hk);
      }
      await done;
      return keys.size;
    },
    onAppend(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    async close() {
      listeners.clear();
      if (channel) {
        channel.onmessage = null;
        channel.close();
      }
      db.close();
    },
  };
}

/** The real thing: the page's IndexedDB and a BroadcastChannel named `fathom-exchange` (absent channel: other tabs aren't told). */
export function openBrowserDeviceDb(onVersionChange?: () => void | Promise<void>): Promise<DeviceDb> {
  const hook = onVersionChange ? { onVersionChange } : {};
  if (typeof BroadcastChannel === 'undefined') return openDeviceDb({ factory: indexedDB, keyRange: IDBKeyRange, channel: null, ...hook });
  const bc = new BroadcastChannel(EXCHANGE_CHANNEL);
  let handler: ChannelPort['onmessage'] = null;
  const channel: ChannelPort = {
    postMessage: (m) => bc.postMessage(m),
    get onmessage() {
      return handler;
    },
    set onmessage(fn) {
      handler = fn;
      bc.onmessage = fn ? (e: MessageEvent) => fn({ data: e.data }) : null;
    },
    close: () => bc.close(),
  };
  return openDeviceDb({ factory: indexedDB, keyRange: IDBKeyRange, channel, ...hook });
}
