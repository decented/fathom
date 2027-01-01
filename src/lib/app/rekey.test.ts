import { describe, expect, it, vi } from 'vitest';
import { browserEndpointCodec } from '../platform/browser/sync-endpoint';
import { addChild, ADA, familyWorld, type FamilyWorld, GUARDIAN_ANSWERS, receiveRecordHead, SAM, startAdd, until } from '../../../test/fakes/family-world';
import { type ChildWorld, FLOWS, samHere, wayOn } from '../../../test/fakes/child-world';
import { fakeSigner } from '../../../test/fake-signer';
import { createRuntime } from './runtime';
import { beginChildProfile, readChildProfileProgress, resetChildPin, runChildProfile, unlistedChildProfile } from './child-profile';
import { readDeviceRemoval } from './device-removal';
import { rootsOwed } from './roots-after-restore';
import { beginRemoveChildProfile, beginSetUpAgain, runRemoveChildProfile } from './child-removal';
import { readFamilyMaking, writeFamilyMaking } from './family-making';
import { type AddChildInput, beginAddChild, cancelAddChild, readAddChild, runAddChild } from './family';
import { buildRootLock, type DeviceKey, deviceItemId, itemKey, META, metaKeyName, memoryStore, newDeviceKey, readFactTags, rootKeyName, type Store, toHex, type VerifiedEvent, wireJson } from '../core';
import { buildMetaLock, createMetaVault } from '../core/keys/meta-seal';
import { scenario } from '../../../test/fixtures/scenario';
import { sealFact } from '../core/events/seal';
import { sealRemovalNotice } from '../core/sync/removal-notice';
import { signDeterministic } from '../../../test/deterministic-sign';
import { epochId, tierKey } from '../core/keys/vault';
import { insecureSeededRng } from '../core/ports';
import { replayState } from './exchange';
import { communitiesKey, communityCacheKey, familyMakingKey, notificationPreferencesKey, notificationDeliveredKey, lastExportKey, reminderDismissedKey, reminderOffKey, replayKey, restoreTellKey } from './device-db';
import { childProfileKeyName, writerLockName, readSignerConnection, SESSION_KEY_NAME } from './key-names';
import { type ProfileRow, updateProfile, updateSetup } from './profiles';
import { makeExport, restoreFromFile } from './backup';
import { canCancelRekey, cancelRekey, escrowChildProfile, finishRekeyAnyway, findRekey, type RekeyPorts, type RekeyResult, rekeyOf, rekeyProfile, rekeyRoute, rekeyUnderWay, unescrowedChildren, unfinishedRekeys, withoutReadTimes } from './rekey';
import { answerUsedBefore, canRemoveSetup, firstRunNeeds, readSetup, signIn, unfinishedSetups } from './first-run';
import type { ProfileSession } from './runtime';
import type { SessionKeyStore } from './runtime-ports';
import { IDBFactory } from 'fake-indexeddb';
import { inProcessLocks } from '../core/ports';
import { desktopProfileKeyStore } from '../platform/desktop/keystore';
import type { DesktopVault } from '../platform/desktop/vault';
import { androidProfileKeyStore } from '../platform/android/keystore';
import type { AndroidVault } from '../platform/android/vault';

// The screen's state (rekey-flow) runs here over the world: its shell is a stand-in that hands out the world's ports (see `flowShell`).
vi.mock('../ui/shell/shell.svelte', () => ({ shell: new Proxy({}, { get: (_t, k) => (globalThis as unknown as { __flowShell: Record<string | symbol, unknown> }).__flowShell[k] }) }));

// The forgotten-lock re-key (spec 15 §4; spec 16 row "Forgotten app lock"; M2 plan Task 10). The old profile's root locks come from a real first run (Task 3b hand-off).
// Test PINs are 123456.

const PIN = '123456';
const SOLO = { ...GUARDIAN_ANSWERS, kind: 'solo' as const };
const entryItem = (n: number): string => n.toString(16).padStart(32, '0');
const entry = (owner: string, n: number, text: string, tierName: 'private' | 'own' = 'private') => ({ vaultOwner: owner, tierName, content: { type: 'entry' as const, item: entryItem(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } } });

/** The ports a re-key needs, over the world: the fake My Signet's pairing, and KeyStores that can say what they hold (`keyState`) and give a child's key (`profileKeyCopy`). */
function rekeyPorts(w: FamilyWorld, o: Partial<RekeyPorts> & { lost?: Set<string>; newPins?: Map<string, string> } = {}): RekeyPorts & { uris: string[] } {
  const uris: string[] = [];
  const { lost = new Set<string>(), ...rest } = o;
  const keyStoreFor = (id: string): SessionKeyStore => {
    const ks = w.keyStoreFor(id);
    const grace = ks.unlockGrace.bind(ks);
    const pin = ks.unlockPin.bind(ks);
    return Object.assign(ks, {
      unlockGrace: async () => {
        if (lost.has(id)) throw Object.assign(new Error('the profile key is gone'), { name: 'KeyLost' });
        return grace();
      },
      unlockPin: async (p: string) => {
        if (lost.has(id)) throw Object.assign(new Error('the profile key is gone'), { name: 'KeyLost' });
        return pin(p);
      },
      keyState: async () => (lost.has(id) ? ('lost' as const) : w.pins.has(id) ? ('protected' as const) : ('grace' as const)),
      profileKeyCopy: () => {
        if (ks.isLocked()) throw Object.assign(new Error('locked'), { name: 'Locked' });
        const k = w.childKeys.get(id);
        if (!k) throw new Error('no key');
        return k.slice();
      },
      setPin: async (secret: string, kind: 'pin' | 'passphrase') => {
        if (kind === 'pin' ? !/^[0-9]{6,}$/.test(secret) : [...secret].length < 10) throw Object.assign(new Error('weak'), { name: 'WeakPin' });
        w.pins.set(id, secret);
      },
    });
  };
  return {
    db: w.db,
    locks: w.locks,
    clock: w.clock,
    rng: w.rng,
    keyStoreFor,
    openStore: w.familyPorts.openStore,
    deleteStore: w.familyPorts.deleteStore,
    pairSigner: w.signInPorts.pairSigner,
    reconnectSigner: w.main.ports.reconnectSigner,
    checkAllowAlways: w.signInPorts.checkAllowAlways,
    outboxEndpoints: browserEndpointCodec, // gives a relay its name, as in the app
    onError: (e) => w.errors.push(e),
    ...rest,
    uris,
  };
}
/** The Android app's KeyStore for `id` over a vault whose Android Keystore key for it was deleted (M5 task 4b): every load is `KeyLost`, and the vault destroys
 * the image only as unopenable (revision null). The world's KeyStore for `id` destroys through it first, as `desktopKeyLost` does. */
function androidKeyLost(p: RekeyPorts, id: string): { ports: RekeyPorts; destroyed: () => boolean } {
  let gone = false;
  const fail = (name: string) => Object.assign(new Error(name), { name });
  const vault: AndroidVault = {
    load: async () => { throw fail(gone ? 'Destroyed' : 'KeyLost'); },
    commit: async () => { throw fail(gone ? 'Destroyed' : 'KeyLost'); },
    destroy: async ({ namespace, revision }) => { if (gone) throw fail('Destroyed'); if (revision !== null || namespace !== `fathom-${id}`) throw fail('Busy'); gone = true; },
  };
  const android = androidProfileKeyStore({ profileId: id, idb: new IDBFactory(), locks: inProcessLocks(), vault });
  const keyStoreFor = (x: string): SessionKeyStore => {
    const ks = p.keyStoreFor(x);
    if (x !== id) return ks;
    const own = ks.destroy.bind(ks);
    return Object.assign(ks, { destroy: async () => { await android.destroy(); await own(); } });
  };
  return { ports: { ...p, keyStoreFor }, destroyed: () => gone };
}
/** The relay of the scenario's record. None is read in this file, so a re-key that would remove another device asks first whether to go on without it (spec 02 §2 "The relays are read before the cut"). */
const RELAY = 'wss://relay.example';
const opts = (uris: string[]) => ({ onUri: (u: string) => void uris.push(u) });
/** A re-key in a family whose record came by `receiveRecordHead`: that adds one more device for the guardian, which no version lists, so the re-key has to name it before it signs anything (spec 02 §2 "Another device"), and the person says yes. */
async function agreed(...[row, ports, o]: Parameters<typeof rekeyProfile>): ReturnType<typeof rekeyProfile> {
  const asks = await rekeyProfile(row, ports, o);
  expect(asks).toMatchObject({ ok: false, reason: 'stay-removed', stay: [], hidden: 0, added: [{ name: 'Phone' }] });
  if (asks.ok || asks.reason !== 'stay-removed' || !asks.added) throw new Error('nothing was asked');
  return rekeyProfile(row, ports, { ...o, acceptStay: { devices: asks.added.map((d) => d.device), hidden: 0 } });
}
/** Without relays a re-key names the children's profiles that this phone had set up and doesn't hold, before it signs anything (spec 02 §2): these and nothing else. The person goes on. */
async function agreedKids(kids: string[], ...[row, ports, o]: Parameters<typeof rekeyProfile>): ReturnType<typeof rekeyProfile> {
  const asks = await rekeyProfile(row, ports, o); if (asks.ok || asks.reason !== 'stay-removed') throw new Error(`nothing was asked: ${JSON.stringify(asks)}`);
  expect([asks.kids?.named.map((k) => k.name), asks.kids?.more, asks.kids?.lived, asks.stay, asks.hidden, asks.added, asks.more]).toEqual([kids, [], true, [], 0, undefined, undefined]);
  return rekeyProfile(row, ports, { ...o, acceptStay: { devices: asks.kids!.named.map((k) => k.device), hidden: 0 } });
}

/** The desktop app's KeyStore for `id` over a shell vault whose keychain item for it was deleted (M5 task 3): every load is `KeyLost`, and the shell destroys the
 * image only as unopenable (revision null). The world's KeyStore for `id` destroys through it first, so a re-key that removes `id` goes through the desktop path. */
function desktopKeyLost(p: RekeyPorts, id: string): { ports: RekeyPorts; destroyed: () => boolean } {
  let gone = false;
  const fail = (name: string) => Object.assign(new Error(name), { name });
  const vault: DesktopVault = {
    status: async () => ({ keychain: true, profiles: [id] }),
    load: async () => { throw fail(gone ? 'Destroyed' : 'KeyLost'); },
    commit: async () => { throw fail(gone ? 'Destroyed' : 'KeyLost'); },
    destroy: async ({ revision }) => { if (gone) throw fail('Destroyed'); if (revision !== null) throw fail('Busy'); gone = true; },
  };
  const desktop = desktopProfileKeyStore({ profileId: id, idb: new IDBFactory(), locks: inProcessLocks(), vault });
  const keyStoreFor = (x: string): SessionKeyStore => {
    const ks = p.keyStoreFor(x);
    if (x !== id) return ks;
    const own = ks.destroy.bind(ks);
    return Object.assign(ks, { destroy: async () => { await desktop.destroy(); await own(); } });
  };
  return { ports: { ...p, keyStoreFor }, destroyed: () => gone };
}
/** The app's KeyStore for `id` over a native vault that tombstones on its first destroy and says `Destroyed` from then on (a repeat after a crash, 14 §4). A new
 * KeyStore each time, as after a restart. */
function nativeTombstone(id: string, kind: 'android' | 'desktop'): { wrap(p: RekeyPorts): RekeyPorts; destroyed: () => boolean } {
  let gone = false;
  const fail = (name: string) => Object.assign(new Error(name), { name });
  const verbs = {
    load: async () => { if (gone) throw fail('Destroyed'); throw fail('KeyLost'); },
    commit: async () => { throw fail(gone ? 'Destroyed' : 'KeyLost'); },
    destroy: async () => { if (gone) throw fail('Destroyed'); gone = true; },
  };
  const make = () => kind === 'android'
    ? androidProfileKeyStore({ profileId: id, idb: new IDBFactory(), locks: inProcessLocks(), vault: verbs as unknown as AndroidVault })
    : desktopProfileKeyStore({ profileId: id, idb: new IDBFactory(), locks: inProcessLocks(), vault: { status: async () => ({ keychain: true, profiles: [id] }), ...verbs } as unknown as DesktopVault });
  return {
    destroyed: () => gone,
    wrap: (p) => ({ ...p, keyStoreFor: (x: string): SessionKeyStore => {
      const ks = p.keyStoreFor(x);
      if (x !== id) return ks;
      const own = ks.destroy.bind(ks);
      return Object.assign(ks, { destroy: async () => { await make().destroy(); await own(); } });
    } }),
  };
}
const ok = (r: RekeyResult): Extract<RekeyResult, { ok: true }> => {
  if (!r.ok) throw new Error(`re-key did not finish: ${JSON.stringify(r)}`);
  return r;
};

interface Inventory {
  events: string[];
  blobs: string[];
  barrierEvents: string[];
  barrierBlobs: string[];
  items: string[];
}
const inventory = async (store: Store): Promise<Omit<Inventory, 'items'>> => {
  const all = await store.readAll();
  const deleted = await store.deletedRows();
  return {
    events: [...all.events.map((r) => r.id), ...all.parked.map((r) => r.id)].sort(),
    blobs: [...all.blobHashes].sort(),
    barrierEvents: deleted.filter((d) => d.type === 'event').map((d) => d.id).sort(),
    barrierBlobs: deleted.filter((d) => d.type === 'blob').map((d) => d.id).sort(),
  };
};
const subset = (a: readonly string[], b: readonly string[]): boolean => a.every((x) => b.includes(x));

const BLOBS = [new Uint8Array(40).map((_, i) => i + 1), new Uint8Array(70_000).map((_, i) => (i * 7) & 255)];
async function sha(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A solo adult who used Fathom: a real first run, entries after the last batch, one erased entry (a barrier row), two blobs in the store. Returns the row and what it held.
 * The lock is then forgotten: the profile's KeyStore opens only with a PIN nobody remembers.
 */
async function forgotten(w: FamilyWorld, answers = SOLO) {
  const g0 = await w.setUpGuardian(answers);
  const s = await w.open(w.main.runtime, g0);
  const f = s.fathom();
  const saved = [];
  for (let n = 1; n <= 3; n++) {
    const r = await f.save(entry(g0.person, n, `entry ${n}`));
    if (!r.ok) throw new Error(`save refused: ${r.reason}`);
    saved.push(r.event.id);
  }
  const erased = await f.save(entry(g0.person, 9, 'to be erased'));
  if (!erased.ok) throw new Error('save refused');
  const gone = await f.save({ vaultOwner: g0.person, tierName: 'private', content: { type: 'entry', item: entryItem(9), op: 'tombstone' } });
  if (!gone.ok) throw new Error(`tombstone refused: ${gone.reason}`);
  await s.settled();
  const items = [...s.snapshot()!.model.items.keys()].sort();
  await s.close();
  const store = w.store(g0);
  for (const b of BLOBS) await store.commit({ blobs: { put: [{ sha256: await sha(b), bytes: b, servers: {} }] } });
  const held = await inventory(store);
  w.pins.set(g0.id, PIN); // the lock is forgotten: grace mode no longer opens it
  return { g0, held, items, saved };
}

/** What a finished re-key must show for a person whose old database held `held` (spec 16 row "Forgotten app lock"). */
async function expectKept(w: FamilyWorld, g0: ProfileRow, held: Omit<Inventory, 'items'>, items: string[]) {
  const rows = (await w.db.profiles()).filter((p) => p.person === g0.person);
  expect(rows).toHaveLength(1);
  const fresh = rows[0]!;
  expect(fresh.id).not.toBe(g0.id);
  expect(fresh.device).not.toBe(g0.device);
  expect(readSetup(fresh)).toMatchObject({ state: 'done' });
  expect(fresh).toMatchObject({ role: g0.role, name: g0.name, colour: g0.colour, familyId: g0.familyId, anchor: g0.anchor });
  // The old profile is gone: row, KeyStore, database.
  expect(await w.db.profile(g0.id)).toBeNull();
  expect(w.deletedStores).toContain(g0.device);
  expect(await w.innerOf(g0.id).get('device')).toBeNull();
  // No event or blob lost: the same ids, byte for byte the same blobs, both kinds of barrier row.
  const now = await inventory(w.store(fresh));
  expect(subset(held.events, now.events)).toBe(true);
  expect(now.blobs).toEqual(held.blobs);
  expect(now.barrierEvents).toEqual(held.barrierEvents);
  expect(now.barrierBlobs).toEqual(held.barrierBlobs);
  // The new device's own facts are the only new events (its device fact, the closing batch and the removal carrier, the covering batch).
  expect(now.events.length).toBeGreaterThan(held.events.length);
  // The old device key is removed by the identity, with a closing batch that covers the old chain's remaining facts.
  const s = await w.open(w.tab().runtime, fresh);
  try {
    const snap = s.snapshot()!;
    const old = snap.ledger.devices.get(g0.device)!;
    expect(old).toMatchObject({ by: 'identity' });
    const chain = snap.ledger.chainFor(g0.device, g0.person);
    expect(old.cut).toBe(`${chain.length}:${chain[chain.length - 1]!.eventId}`);
    const lastCounter = Math.max(...[...snap.ledger.facts.values()].filter((f) => f.author === g0.device).map((f) => f.counter ?? 0));
    expect(chain[chain.length - 1]!.range[1]).toBeGreaterThanOrEqual(lastCounter);
    expect(snap.ledger.devices.get(fresh.device)).toMatchObject({ person: g0.person, selfBound: true, cut: null });
    // The same visible model: everything the old profile showed, and the new device.
    const after = [...snap.model.items.keys()].sort();
    expect(subset(items, after)).toBe(true);
    // What is new is the recovery's own work: the new device, the closing batch of the old chain and the identity batch that covers the new device.
    expect([...new Set(after.filter((k) => !items.includes(k)).map((k) => snap.model.items.get(k)!.type))].sort()).toEqual(['batch', 'device']);
    expect(snap.model.items.has(itemKey(g0.person, deviceItemId(fresh.device), 'device'))).toBe(true);
  } finally {
    await s.close();
  }
  return fresh;
}

describe('a forgotten lock on a one-device profile (spec 15 §4, 16 "Forgotten app lock")', () => {
  it('keeps every event and blob, removes the old key with a closing batch, and leaves one profile for the person', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const before = w.guardianSigner.requests.length;
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(p.uris).toHaveLength(1); // one pairing, one QR
    expect(r.unescrowed).toEqual([]);
    await expectKept(w, g0, held, items);
    // The request count of a clean re-key (quoted in the report): the log of the fake My Signet.
    const log = w.guardianSigner.requests.slice(before);
    const by = (m: string, k?: number) => log.filter((x) => x.method === m && (k === undefined || x.kind === k)).length;
    console.info('re-key signer requests', JSON.stringify({ total: log.length, connect: by('connect'), nip44_encrypt: by('nip44_encrypt'), nip44_decrypt: by('nip44_decrypt'), sign4461: by('sign_event', 4461), sign4469: by('sign_event', 4469) }));
    expect(by('connect')).toBe(1);
    expect(by('sign_event', 4461)).toBe(2); // the closing batch of the old chain and the identity batch that covers the new device's facts
    expect(by('sign_event', 4469)).toBe(1); // the removal of the old key
  });
});


describe('a crash at each step, then resume (spec 01 §4 "Resuming, in detail", 15 §4)', () => {
  /** Every checkpoint a clean re-key passes, in order. */
  async function pointsOfACleanRun(): Promise<string[]> {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const seen: string[] = [];
    const p = rekeyPorts(w, { checkpoint: (pt) => void seen.push(pt) });
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    return [...new Set(seen)];
  }

  it('passes the points the matrix below crashes at', async () => {
    const points = await pointsOfACleanRun();
    expect(points).toEqual(
      expect.arrayContaining([
        'after-persist:pairing',
        'after-effect:signer-uri',
        'after-effect:pairing',
        'after-persist:importing',
        'after-persist:contents-hash',
        'after-restore-call',
        'after-effect:importing',
        'after-persist:recovering',
        'after-effect:recovering',
        'after-persist:exchanging',
        'after-effect:carried',
        'after-effect:published',
        'after-effect:taken',
        'after-effect:exchanging',
        'after-persist:escrowing',
        'after-effect:escrowing',
        'after-persist:cleaning',
        'after-persist:destroying',
        'after-effect:old-keys',
        'after-effect:old-store',
        'after-effect:old-row',
      ]),
    );
  });

  const POINTS = [
    'after-persist:pairing',
    'after-effect:signer-uri',
    'after-effect:pairing',
    'after-persist:importing',
    'after-persist:contents-hash',
    'after-restore-call',
    'after-effect:importing',
    'after-persist:recovering',
    'after-effect:recovering',
    'after-persist:exchanging',
    'after-effect:carried',
    'after-effect:published',
    'after-effect:taken',
    'after-effect:exchanging',
    'after-persist:escrowing',
    'after-effect:escrowing',
    'after-persist:cleaning',
    'after-persist:destroying',
    'after-effect:old-keys',
    'after-effect:old-store',
    'after-effect:old-row',
  ];
  for (const crashAt of POINTS) {
    it(`crash at ${crashAt}, then call again: one new profile, nothing lost, the old key removed once`, async () => {
      const w = familyWorld();
      const { g0, held, items } = await forgotten(w);
      let fired = false;
      const crashing = rekeyPorts(w, {
        checkpoint: (pt) => {
          if (pt === crashAt && !fired) {
            fired = true;
            throw new Error(`crash at ${pt}`);
          }
        },
      });
      const first = await rekeyProfile(g0, crashing, opts(crashing.uris));
      expect(fired).toBe(true);
      expect(first).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
      // The saved progress names where it stopped, and the old profile is whole until the very end.
      const mid = await findRekey(w.db, g0.id);
      if (crashAt !== 'after-effect:old-row') expect(await w.db.profile(g0.id)).not.toBeNull();
      expect(mid === null || rekeyOf(mid) !== null).toBe(true);

      const again = rekeyPorts(w);
      const r = ok(await rekeyProfile(g0, again, opts(again.uris)));
      expect(r.unescrowed).toEqual([]);
      await expectKept(w, g0, held, items);
      // The old key was removed by one closing batch and one removal, however often the step was run (stable queue ids, 03 §3).
      expect(w.count(w.guardianSigner, 'sign_event', 4469)).toBe(1);
    });
  }
});

describe('finishing needs no signer', () => {
  it('a recovery the signer refuses once completes on the person\'s next run (Try again re-arms the refused items; review G1-01)', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    let refuse = true;
    const wrap = <T extends object>(sg: T): T => Object.assign(Object.create(sg) as T, { signEvent: async (t: { kind: number }) => {
      if (refuse && (t.kind === 4461 || t.kind === 4469)) throw Object.assign(new Error('rejected'), { name: 'SignerRejected' });
      return (sg as unknown as { signEvent(t: unknown): Promise<unknown> }).signEvent(t);
    } });
    const base = rekeyPorts(w);
    const p = rekeyPorts(w, {
      pairSigner: (async (...a: Parameters<RekeyPorts['pairSigner']>) => { const pd = await base.pairSigner(...a); return { ...pd, signer: wrap(pd.signer) }; }) as RekeyPorts['pairSigner'],
      reconnectSigner: (async (...a: Parameters<RekeyPorts['reconnectSigner']>) => wrap(await base.reconnectSigner(...a))) as RekeyPorts['reconnectSigner'],
    });
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, step: 'recovering' });
    refuse = false;
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    await expectKept(w, g0, held, items);
  });

  it('a run that only has the exchange, the escrow or the cleaning left asks the signer for nothing, even when it sleeps', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    let fired = false;
    const crashing = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === 'after-effect:recovering' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    expect(await rekeyProfile(g0, crashing, opts(crashing.uris))).toMatchObject({ ok: false, detail: 'setup-problem' });
    w.guardianSigner.asleep();
    const before = w.guardianSigner.requests.length;
    const p = rekeyPorts(w);
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.guardianSigner.requests.length).toBe(before);
    await expectKept(w, g0, held, items);
  });
});

describe('a re-key pairs and reconnects on its own session key (spec 01 §2)', () => {
  it('pairing: the client key is the new profile\'s session key, not its device key, and the bunker stays beside it', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const clients: string[] = [];
    const p = rekeyPorts(w, { pairSigner: (a) => { clients.push(a.client.pubkey); return w.signInPorts.pairSigner(a); } });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(clients).toHaveLength(1);
    const row = (await w.db.profile(r.profile.id))!;
    expect(clients[0]).not.toBe(row.device); expect(clients[0]).not.toBe(g0.device);
    const read = await readSignerConnection(w.inner.get(row.id)!);
    expect(read).toMatchObject({ kind: 'connected', client: { pubkey: clients[0] } });
    if (read.kind === 'connected') read.client.secretKey.fill(0);
  });

  it('resuming: the stored connection, with the session key it was paired on, and no new pairing', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    let fired = false;
    const paired: string[] = [], reconnected: string[] = [];
    const seen = { pairSigner: (a: Parameters<RekeyPorts['pairSigner']>[0]) => { paired.push(a.client.pubkey); return w.signInPorts.pairSigner(a); },
      reconnectSigner: (a: Parameters<RekeyPorts['reconnectSigner']>[0]) => { reconnected.push(a.client.pubkey); return w.main.ports.reconnectSigner(a); } };
    const crashing = rekeyPorts(w, { ...seen, checkpoint: (pt) => { if (pt === 'after-effect:signer-uri' && !fired) { fired = true; throw new Error('crash'); } } });
    expect(await rekeyProfile(g0, crashing, opts(crashing.uris))).toMatchObject({ ok: false });
    expect(fired).toBe(true);
    const again = rekeyPorts(w, seen);
    const r = ok(await rekeyProfile(g0, again, opts(again.uris)));
    expect(paired).toHaveLength(1);
    expect(reconnected.length).toBeGreaterThan(0);
    for (const client of reconnected) expect(client).toBe(paired[0]);
    expect(paired[0]).not.toBe((await w.db.profile(r.profile.id))!.device);
  });

  it('a trial row in the new profile (a connection with no session key) pairs again rather than reconnect on any other key', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    let fired = false, id = '';
    const crashing = rekeyPorts(w, { checkpoint: (pt) => { if (pt === 'after-effect:signer-uri' && !fired) { fired = true; throw new Error('crash'); } } });
    expect(await rekeyProfile(g0, crashing, opts(crashing.uris))).toMatchObject({ ok: false });
    id = (await findRekey(w.db, g0.id))!.id;
    await w.inner.get(id)!.delete(SESSION_KEY_NAME);
    const reconnected: string[] = [], paired: string[] = [];
    const again = rekeyPorts(w, { pairSigner: (a) => { paired.push(a.client.pubkey); return w.signInPorts.pairSigner(a); }, reconnectSigner: (a) => { reconnected.push(a.client.pubkey); return w.main.ports.reconnectSigner(a); } });
    ok(await rekeyProfile(g0, again, opts(again.uris)));
    expect(paired).toHaveLength(1);
    for (const client of reconnected) expect(client).toBe(paired[0]);
  });

  it('a different identity names the key it paired on, the one My Signet lists', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const stranger = fakeSigner({ key: newDeviceKey(insecureSeededRng('stranger')), clock: w.clock });
    let client = '';
    const p = rekeyPorts(w, { pairSigner: async (a) => { client = a.client.pubkey; return { signer: await stranger.pair({ clientPubkey: client, perms: ['sign_event'] }), bunkerUri: 'bunker://' + 'cd'.repeat(32) }; } });
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'different-identity', disconnect: { clientPubkey: client } });
  });
});

describe('the signer must be the same person (spec 15 §4)', () => {
  it('a different identity is refused, the new keys go, and the old profile is untouched', async () => {
    const w = familyWorld();
    const { g0, held } = await forgotten(w);
    const stranger = fakeSigner({ key: newDeviceKey(insecureSeededRng('stranger')), clock: w.clock });
    const p = rekeyPorts(w, { pairSigner: async ({ client, onUri }) => {
      onUri(`nostrconnect://${client.pubkey}`);
      return { signer: await stranger.pair({ clientPubkey: client.pubkey, perms: ['sign_event'] }), bunkerUri: 'bunker://' + 'cd'.repeat(32) };
    } });
    const r = await rekeyProfile(g0, p, opts(p.uris));
    expect(r).toMatchObject({ ok: false, reason: 'different-identity' });
    if (r.ok || r.reason !== 'different-identity') return;
    expect(r.disconnect.shortNpub).toMatch(/^npub1/);
    // Nothing but the old profile is left: no row, no new KeyStore values, and the old database is as it was.
    expect((await w.db.profiles()).map((x) => x.id)).toEqual([g0.id]);
    for (const [id, ks] of w.inner) if (id !== g0.id) expect(await ks.get('device')).toBeNull();
    expect(await inventory(w.store(g0))).toEqual(held);
    expect(w.deletedStores).not.toContain(g0.device);
    expect(stranger.count('nip44_decrypt')).toBe(0); // asked nothing of the stranger beyond the pairing
  });
});

describe('what routes here (spec 15 §4)', () => {
  it.each(['key-lost', 'meta-seal'] as const)('a profile that opens as key-lost (%s) is re-keyed, and a child\'s is a guardian\'s to reset', async (cause) => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const lost = new Set<string>();
    const p = rekeyPorts(w, { lost });
    if (cause === 'key-lost') {
      // keystore-kit's record of the profile key is gone but the sealed values remain.
      lost.add(g0.id);
      w.pins.delete(g0.id);
    } else {
      // The profile key opens, but the sealed family data will not: its `meta` key is gone from the KeyStore.
      w.pins.delete(g0.id);
      await w.innerOf(g0.id).delete(metaKeyName);
    }
    const rt = createRuntime({ ...w.main.ports, keyStoreFor: p.keyStoreFor });
    const opened = await rt.openProfile(g0);
    expect(opened).toEqual({ ok: false, reason: 'key-lost' });
    expect(rekeyRoute(g0, 'key-lost')).toBe('rekey');
    expect(rekeyRoute({ role: 'child' }, 'key-lost')).toBe('guardian-resets');
    expect(rekeyRoute(g0, 'forgot-lock')).toBe('rekey');
    expect(rekeyRoute(g0, 'wrong-pin')).toBe('no');
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    await expectKept(w, g0, held, items);
  });
});

describe('refusals before anything is made', () => {
  it('a child\'s profile, a profile with no family, a first run not finished and a profile that is not there', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    const samP = w.persona('sam').key.pubkey;
    const made = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'Sam', platform: 'web' }));
    if (!made.ok) throw new Error(made.reason);
    s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, made.profileId, signal));
    await until(async () => (await w.db.profile(made.profileId)) !== null && (await s.withHost((h) => h.keyStore.get(`childprofile:${made.profileId}`))) === null, 'child profile made');
    await s.settled();
    await s.close();
    const p = rekeyPorts(w);
    const sam = (await w.db.profile(made.profileId))!;
    expect(await rekeyProfile(sam, p, opts(p.uris))).toEqual({ ok: false, reason: 'child-profile' });
    expect(await rekeyProfile({ id: 'f'.repeat(32) }, p, opts(p.uris))).toEqual({ ok: false, reason: 'no-profile' });
    const bare = await w.db.addProfile({ id: 'a'.repeat(32), person: w.identity.pubkey, device: newDeviceKey(w.rng).pubkey, role: 'adult', name: 'Bare', colour: 'teal', lock: 'none', lockRequired: false, setup: null, createdAt: 1 });
    expect(await rekeyProfile(bare, p, opts(p.uris))).toEqual({ ok: false, reason: 'no-family' });
    await w.db.removeProfile(bare.id);
    const half = await w.db.addProfile({ id: 'b'.repeat(32), person: w.identity.pubkey, device: newDeviceKey(w.rng).pubkey, role: 'adult', name: 'Half', colour: 'teal', lock: 'none', lockRequired: false, setup: { v: 1, seq: 0, state: 'vaultCreated' }, familyId: g0.familyId!, anchor: g0.anchor!, createdAt: 1 });
    expect(await rekeyProfile(half, p, opts(p.uris))).toEqual({ ok: false, reason: 'setup-unfinished' });
    expect(w.pairings).toHaveLength(1); // only the first run paired anything
  });

  it('is refused while the old profile is open in another tab', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const held = await w.locks.tryHold(writerLockName(g0.device));
    expect(held).not.toBeNull();
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'open-elsewhere' });
    held!.release();
    ok(await rekeyProfile(g0, p, opts(p.uris)));
  });
});


// ---- a guardian with child profiles (spec 15 §3, 15 §4) -------------------------------------------------------------------------------------------------

/** A guardian with Sam (a PIN of 123456, set by the guardian) and Ada (no lock) on one device, and a fact of Sam's the guardian has not taken yet. The guardian's lock is forgotten. */
async function guardianWithChildren(w: FamilyWorld) {
  const g0 = await w.setUpGuardian();
  let s: ProfileSession = await w.open(w.main.runtime, g0);
  await addChild(w, s, 'sam', SAM);
  await addChild(w, s, 'ada', ADA);
  const rows = await w.db.profiles();
  const sam = rows.find((p) => p.person === w.persona('sam').key.pubkey)!;
  const ada = rows.find((p) => p.person === w.persona('ada').key.pubkey)!;
  expect(await s.withHost((h) => resetChildPin(w.familyPorts, h.keyStore, sam.id, { secret: PIN, kind: 'pin' }))).toEqual({ ok: true });
  await s.settled();
  await s.close();
  // Sam writes while the guardian's profile is closed: the guardian's cursor stays behind the exchange head.
  const cs = await w.open(w.tab().runtime, (await w.db.profile(sam.id))!, { pin: PIN });
  const r = await cs.fathom().save(entry(sam.person, 21, 'Sam after the guardian closed', 'own'));
  if (!r.ok) throw new Error(`save refused: ${r.reason}`);
  await cs.settled();
  await cs.close();
  w.pins.set(g0.id, PIN); // the guardian's lock is forgotten
  const fresh = (await w.db.profile(g0.id))!;
  s = undefined as unknown as ProfileSession;
  return { g0: fresh, sam: (await w.db.profile(sam.id))!, ada: (await w.db.profile(ada.id))!, samFact: r.event.id };
}

describe('a guardian with child profiles (spec 15 §3, 15 §4)', () => {
  it('keeps the child profile keys again: the PIN child asked once, the grace child not at all; the exchange rows the old profile had not taken arrive; the new profile can reset the child', async () => {
    const w = familyWorld();
    const { g0, sam, ada } = await guardianWithChildren(w);
    expect(g0.lockRequired).toBe(true);
    const asked: { id: string; name: string; lock: string; wrong: boolean }[] = [];
    let lockAsks = 0;
    const p = rekeyPorts(w, {
      askChildPin: async ({ child, wrong }) => {
        asked.push({ id: child.id, name: child.name, lock: child.lock, wrong });
        return PIN;
      },
      chooseLock: async () => {
        lockAsks++;
        return { secret: PIN, kind: 'pin' };
      },
    });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    // The PIN is asked once, for the child that has one.
    expect(asked).toEqual([{ id: sam.id, name: 'Sam', lock: 'pin', wrong: false }]);
    expect(lockAsks).toBe(1);
    expect(r.unescrowed).toEqual([]);
    const fresh = r.profile;
    // The guardian's lock stays mandatory, and is set before any child key is kept.
    expect(fresh).toMatchObject({ role: 'guardian', lock: 'pin', lockRequired: true });
    // Both keys are the children's own, kept in the new guardian's KeyStore.
    for (const c of [sam, ada]) {
      expect(await w.innerOf(fresh.id).get(childProfileKeyName(c.id))).toEqual(w.childKeys.get(c.id));
    }
    // ...so the new profile can do what an escrow is for.
    const gks = w.keyStoreFor(fresh.id);
    expect(await gks.unlockPin(PIN)).toBe(true);
    expect(await resetChildPin(w.familyPorts, gks, sam.id, null)).toEqual({ ok: true });
    expect(await unescrowedChildren(w.db, gks)).toEqual([]);
    // Every other profile was replayed to by the new profile (05 §4), and the old one's markers are replaced.
    for (const c of [sam, ada]) expect(await replayState(w.db, c.id)).toMatchObject({ state: 'done', source: fresh.id });
    // The rows the old profile had not taken (Sam's fact) reached the new profile, and Sam and Ada still open.
    const s = await w.open(w.tab().runtime, fresh, { pin: PIN });
    expect(s.snapshot()!.model.items.has(itemKey(sam.person, entryItem(21), 'entry'))).toBe(true);
    await s.close();
    await (await w.open(w.tab().runtime, (await w.db.profile(ada.id))!)).close();
    await (await w.open(w.tab().runtime, (await w.db.profile(sam.id))!, { pin: PIN })).close();
  });

  it('a child whose PIN the guardian does not know stays without a key and is reported; the child\'s own profile is unaffected; the key can be kept later', async () => {
    const w = familyWorld();
    const { g0, sam, ada } = await guardianWithChildren(w);
    const p = rekeyPorts(w, { askChildPin: async () => null, chooseLock: async () => ({ secret: PIN, kind: 'pin' }) });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.unescrowed).toEqual([{ id: sam.id, name: 'Sam', why: 'unknown-pin' }]);
    const gks = w.keyStoreFor(r.profile.id);
    expect(await gks.unlockPin(PIN)).toBe(true);
    expect((await unescrowedChildren(w.db, gks)).map((c) => c.id)).toEqual([sam.id]);
    expect(await gks.get(childProfileKeyName(ada.id))).toEqual(w.childKeys.get(ada.id));
    expect(await resetChildPin(w.familyPorts, gks, sam.id, null)).toEqual({ ok: false, reason: 'no-escrow' });
    // Sam's own profile still opens with Sam's PIN.
    await (await w.open(w.tab().runtime, (await w.db.profile(sam.id))!, { pin: PIN })).close();
    // Later the guardian learns it: a wrong PIN keeps nothing, the right one keeps the key.
    expect(await escrowChildProfile(p, gks, sam.id, '000000')).toBe('wrong-pin');
    expect(await gks.get(childProfileKeyName(sam.id))).toBeNull();
    expect(await escrowChildProfile(p, gks, sam.id, PIN)).toBe('done');
    expect(await gks.get(childProfileKeyName(sam.id))).toEqual(w.childKeys.get(sam.id));
    expect(await unescrowedChildren(w.db, gks)).toEqual([]);
  });

  it('a wrong PIN is asked again (marked wrong), and the right one is accepted', async () => {
    const w = familyWorld();
    const { g0, sam } = await guardianWithChildren(w);
    const answers = ['000000', PIN];
    const seen: boolean[] = [];
    const p = rekeyPorts(w, {
      askChildPin: async ({ wrong }) => {
        seen.push(wrong);
        return answers.shift()!;
      },
      chooseLock: async () => ({ secret: PIN, kind: 'pin' }),
    });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(seen).toEqual([false, true]);
    expect(r.unescrowed).toEqual([]);
    expect(await w.innerOf(r.profile.id).get(childProfileKeyName(sam.id))).toEqual(w.childKeys.get(sam.id));
  });

  it('waits for an app lock before any child key is kept: none yet, a weak one, then a good one', async () => {
    const w = familyWorld();
    const { g0, sam, ada } = await guardianWithChildren(w);
    const p1 = rekeyPorts(w, { askChildPin: async () => PIN });
    const first = await rekeyProfile(g0, p1, opts(p1.uris));
    expect(first).toEqual({ ok: false, reason: 'needs-lock', step: 'escrowing' });
    const mid = (await findRekey(w.db, g0.id))!;
    expect(rekeyOf(mid)).toMatchObject({ step: 'escrowing' });
    expect(await w.innerOf(mid.id).get(childProfileKeyName(sam.id))).toBeNull();
    expect(await w.innerOf(mid.id).get(childProfileKeyName(ada.id))).toBeNull();
    expect(mid.lockRequired).toBe(true);
    const tries: boolean[] = [];
    const answers = ['123', PIN];
    const p2 = rekeyPorts(w, {
      askChildPin: async () => PIN,
      chooseLock: async ({ weak }) => {
        tries.push(weak);
        return { secret: answers.shift()!, kind: 'pin' };
      },
    });
    ok(await rekeyProfile(g0, p2, opts(p2.uris)));
    expect(tries).toEqual([false, true]);
    expect(await w.innerOf(mid.id).get(childProfileKeyName(sam.id))).toEqual(w.childKeys.get(sam.id));
  });

  it('a crash after one child\'s key was kept does not ask for its PIN or the lock again', async () => {
    const w = familyWorld();
    const { g0, sam } = await guardianWithChildren(w);
    let pinAsks = 0;
    let lockAsks = 0;
    let fired = false;
    const mk = (crash: boolean) =>
      rekeyPorts(w, {
        askChildPin: async () => (pinAsks++, PIN),
        chooseLock: async () => (lockAsks++, { secret: PIN, kind: 'pin' as const }),
        checkpoint: (pt) => {
          if (crash && pt === 'after-effect:escrowed-child' && !fired) {
            fired = true;
            throw new Error('crash');
          }
        },
      });
    const a = mk(true);
    expect(await rekeyProfile(g0, a, opts(a.uris))).toMatchObject({ ok: false, detail: 'setup-problem' });
    const b = mk(false);
    // The new profile has its lock by now (set before the first child key): the resumed run is given the PIN, as the screen would.
    expect(await rekeyProfile(g0, b, opts(b.uris))).toEqual({ ok: false, reason: 'needs-pin', wrong: false });
    expect(await rekeyProfile(g0, b, { ...opts(b.uris), pin: '000000' })).toEqual({ ok: false, reason: 'needs-pin', wrong: true });
    const r = ok(await rekeyProfile(g0, b, { ...opts(b.uris), pin: PIN }));
    expect(pinAsks).toBe(1);
    expect(lockAsks).toBe(1);
    expect(await w.innerOf(r.profile.id).get(childProfileKeyName(sam.id))).toEqual(w.childKeys.get(sam.id));
  });

  it('a crash between setting the lock and writing it on the row does not strand the re-key: the PIN opens the KeyStore, the row heals, the lock is not asked again', async () => {
    const w = familyWorld();
    const { g0, sam } = await guardianWithChildren(w);
    let lockAsks = 0;
    let fired = false;
    const mk = (crash: boolean) =>
      rekeyPorts(w, {
        askChildPin: async () => PIN,
        chooseLock: async () => (lockAsks++, { secret: PIN, kind: 'pin' as const }),
        checkpoint: (pt) => {
          if (crash && pt === 'after-effect:lock-set' && !fired) {
            fired = true;
            throw new Error('crash');
          }
        },
      });
    const a = mk(true);
    expect(await rekeyProfile(g0, a, opts(a.uris))).toMatchObject({ ok: false, detail: 'setup-problem' });
    const mid = (await findRekey(w.db, g0.id))!;
    expect(mid.lock).toBe('none'); // the row has not heard of it
    expect(w.pins.get(mid.id)).toBe(PIN); // the KeyStore has
    const b = mk(false);
    expect(await rekeyProfile(g0, b, opts(b.uris))).toEqual({ ok: false, reason: 'needs-pin', wrong: false });
    const r = ok(await rekeyProfile(g0, b, { ...opts(b.uris), pin: PIN }));
    expect(lockAsks).toBe(1);
    expect(r.profile).toMatchObject({ lock: 'pin', lockRequired: true });
    expect(await w.innerOf(r.profile.id).get(childProfileKeyName(sam.id))).toEqual(w.childKeys.get(sam.id));
  });

  it('a child profile whose own key is lost cannot be kept, and is reported', async () => {
    const w = familyWorld();
    const { g0, sam, ada } = await guardianWithChildren(w);
    const p = rekeyPorts(w, { lost: new Set([ada.id]), askChildPin: async () => PIN, chooseLock: async () => ({ secret: PIN, kind: 'pin' }) });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.unescrowed).toEqual([{ id: ada.id, name: 'Ada', why: 'key-lost' }]);
    expect(await w.innerOf(r.profile.id).get(childProfileKeyName(sam.id))).toEqual(w.childKeys.get(sam.id));
  });
});

// ---- the saved progress and what the screens see ------------------------------------------------------------------------------------------------

// The re-key reads no relay first (02 §2 asks that of a restore only): it holds all this device ever saved. What other devices wrote, it may not hold.
describe('what a re-key still cuts without a word (spec 02 §2, 15 §4)', () => {
  it('a child\'s own phone this device had set up is named and removed too, and what it wrote that had not come in is cut and not reported', async () => {
    const w = familyWorld();
    const { g0, sam } = await guardianWithChildren(w);
    w.pins.delete(g0.id);
    const s = await w.open(w.main.runtime, g0), phone = newDeviceKey(insecureSeededRng('own phone'));
    const bound = await s.fathom().save({ vaultOwner: sam.person, tierName: 'own', content: { type: 'device', item: deviceItemId(phone.pubkey), op: 'create', set: { device: phone.pubkey, label: 'Sam\'s phone', platform: 'web' } } });
    if (!bound.ok) throw new Error(bound.reason);
    await s.settled();
    const vault = s.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === sam.person)!, tier = vault.tiers['own']!;
    const root = toHex((await s.withHost((h) => h.keyStore.get(rootKeyName(vault.vaultId, vault.rootFp))))!), epoch = epochId(1, root);
    await s.close();
    w.pins.set(g0.id, PIN);
    const written = (n: number): unknown => JSON.parse(wireJson(sealFact({ key: phone, tierId: tier, epochId: epoch, tierKey: tierKey(root, epoch, tier), counter: n, createdAt: w.clock.nowSeconds(), rng: insecureSeededRng(`sam ${n}`),
      content: { v: 1, l: String(900 + n), ...entry(sam.person, 60 + n, 'written on the phone', 'own').content } })));
    const p = rekeyPorts(w, { askChildPin: async () => null, chooseLock: async () => ({ secret: PIN, kind: 'pin' }) });
    const r = ok(await agreedKids(['Sam\'s phone'], g0, p, opts(p.uris)));
    expect(r.willCut).toEqual([]);
    const again = await w.open(w.main.runtime, r.profile, { pin: PIN }), late = written(1) as { id: string };
    await again.fathom().receive([late]);
    expect(again.snapshot()!.ledger.devices.get(phone.pubkey)?.by).toBe('identity');
    expect(again.snapshot()!.ledger.status.get(late.id)?.kind).toBe('beyond-cut');
    await again.close();
  });
});

describe('progress, cancelling and a changed old profile', () => {
  async function stoppedAt(w: FamilyWorld, g0: ProfileRow, point: string) {
    let fired = false;
    const p = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === point && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await rekeyProfile(g0, p, opts(p.uris));
    return (await findRekey(w.db, g0.id))!;
  }

  it('is a restore-like setup: the first-run screens route it to restore, never open or remove it; the picker lists it', async () => {
    const w = familyWorld();
    const { g0, held } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:recovering');
    expect(readSetup(row)).toMatchObject({ state: 'usedBefore' });
    expect(firstRunNeeds(row)).toBe('restore');
    expect(canRemoveSetup(row, false)).toBe(false);
    expect(row).toMatchObject({ familyId: g0.familyId, anchor: g0.anchor });
    expect(await unfinishedRekeys(w.db)).toEqual([{ profileId: row.id, oldId: g0.id, step: 'recovering' }]);
    // Nothing is stored in the family's name yet, so it can still be given up.
    expect(await canCancelRekey(rekeyPorts(w), row.id)).toBe(true);
    expect((await unfinishedSetups(w.db)).map((u) => [u.profileId, u.next])).toContainEqual([row.id, 'restore']);
    // The old profile is whole while the re-key is unfinished.
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(await inventory(w.store(g0))).toEqual(held);
  });

  it('can be cancelled until recovery has stored anything in the family\'s name, and then only goes forward', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const early = await stoppedAt(w, g0, 'after-effect:importing');
    const ports = rekeyPorts(w);
    const c = await cancelRekey(ports, early.id);
    expect(c).toMatchObject({ ok: true });
    expect((await w.db.profiles()).map((x) => x.id)).toEqual([g0.id]);
    expect(await w.innerOf(early.id).get('device')).toBeNull();
    expect(w.deletedStores).toContain(early.device);
    expect(await inventory(w.store(g0))).toEqual(held);
    expect(await cancelRekey(ports, early.id)).toEqual({ ok: false, reason: 'no-rekey' });
    // A new try starts over and finishes.
    ok(await rekeyProfile(g0, ports, opts(ports.uris)));
    await expectKept(w, g0, held, items);

    // Once recovery has stored the closing batch and the removal, the old key is gone in the family's record: only forward.
    const w2 = familyWorld();
    const f2 = await forgotten(w2);
    const late = await stoppedAt(w2, f2.g0, 'after-effect:recovering');
    expect(await canCancelRekey(rekeyPorts(w2), late.id)).toBe(false);
    expect(await cancelRekey(rekeyPorts(w2), late.id)).toEqual({ ok: false, reason: 'too-late' });
    expect(await w2.db.profile(late.id)).not.toBeNull();
  });

  it('in the desktop app, a profile whose keychain item was deleted is re-keyed to the end, and a re-key whose new profile lost its item can be cancelled', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const d = desktopKeyLost(rekeyPorts(w, { lost: new Set([g0.id]) }), g0.id);
    ok(await rekeyProfile(g0, d.ports, opts([])));
    expect(d.destroyed()).toBe(true);
    await expectKept(w, g0, held, items);

    const w2 = familyWorld();
    const f2 = await forgotten(w2);
    const early = await stoppedAt(w2, f2.g0, 'after-effect:importing');
    const c = desktopKeyLost(rekeyPorts(w2), early.id);
    expect(await cancelRekey(c.ports, early.id)).toMatchObject({ ok: true });
    expect(c.destroyed()).toBe(true);
    expect((await w2.db.profiles()).map((x) => x.id)).toEqual([f2.g0.id]);
  });

  it('in the Android app, a profile whose Keystore key was deleted is re-keyed to the end, and a re-key whose new profile lost its key can be cancelled', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const d = androidKeyLost(rekeyPorts(w, { lost: new Set([g0.id]) }), g0.id);
    ok(await rekeyProfile(g0, d.ports, opts([])));
    expect(d.destroyed()).toBe(true);
    await expectKept(w, g0, held, items);

    const w2 = familyWorld();
    const f2 = await forgotten(w2);
    const early = await stoppedAt(w2, f2.g0, 'after-effect:importing');
    const c = androidKeyLost(rekeyPorts(w2), early.id);
    expect(await cancelRekey(c.ports, early.id)).toMatchObject({ ok: true });
    expect(c.destroyed()).toBe(true);
    expect((await w2.db.profiles()).map((x) => x.id)).toEqual([f2.g0.id]);
  });

  it('refuses an old profile that changed since the import began (the lock was remembered and the profile used), and leaves it whole', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:contents-hash');
    expect(rekeyOf(row)!.contentsHash).toBeDefined();
    const extra = new Uint8Array(33).fill(5);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(extra), bytes: extra, servers: {} }] } });
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'importing', detail: 'old-changed' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect((await w.store(g0).readAll()).blobHashes).toContain(await sha(extra));
    // The person gives the re-key up, and starts it again on the profile as it is now.
    expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect((await w.store(r.profile).readAll()).blobHashes).toContain(await sha(extra));
  });

  it('refuses to destroy an old database that changed since it was imported, even after recovery, unless the person finishes anyway (below); it finishes once the old database is as imported', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    expect(rekeyOf(row)).toMatchObject({ step: 'cleaning' });
    const extra = new Uint8Array(33).fill(6);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(extra), bytes: extra, servers: {} }] } });
    const p = rekeyPorts(w);
    for (let i = 0; i < 2; i++) expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'old-changed' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
    expect((await w.store(g0).readAll()).blobHashes).toContain(await sha(extra));
    expect(await w.innerOf(g0.id).get('device')).not.toBeNull();
    // The stop is not a dead end: the old database as it was imported lets the same call finish (a restore of that state, or a stray write undone).
    await w.store(g0).commit({ blobs: { del: [await sha(extra)] } });
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    await expectKept(w, g0, held, items);
  });

  // spec 15 §4: at the final step, if the old profile changed, Fathom offers "Finish anyway", which deletes the old profile after a warning that its stray changes are discarded.
  it('finish anyway: a stray change in the old database is discarded after the confirmation; the old profile is deleted in the normal order and the new setup is done', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    const extra = new Uint8Array(33).fill(7);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(extra), bytes: extra, servers: {} }] } });
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'old-changed' });
    const r = ok(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true }));
    expect(r.profile.id).toBe(row.id);
    expect(await w.db.profile(g0.id)).toBeNull();
    expect(w.deletedStores).toContain(g0.device);
    expect(r.profile.setup).toMatchObject({ state: 'done' });
    expect(rekeyOf((await w.db.profile(row.id))!)).toBeNull();
    // What was imported is all there, and the stray blob is carried too, because that loses nothing (spec 15 §4).
    expect((await w.store(r.profile).blob(await sha(extra)))!.bytes).toEqual(extra);
    await expectKept(w, g0, { ...held, blobs: [...held.blobs, await sha(extra)].sort() }, items);
  });

  it('finish anyway is refused before the cleaning step, without the confirmation, and with no re-key; nothing is touched', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:exchanging');
    const p = rekeyPorts(w);
    expect(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true })).toMatchObject({ ok: false, reason: 'refused', step: 'exchanging', detail: 'not-at-cleaning' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(rekeyOf((await w.db.profile(row.id))!)).toMatchObject({ step: 'exchanging' });
    // At the cleaning step it still needs the person's confirmation.
    const at = await stoppedAt(w, g0, 'after-persist:cleaning');
    expect(rekeyOf(at)).toMatchObject({ step: 'cleaning' });
    expect(await finishRekeyAnyway(g0, p, { ...opts(p.uris) } as never)).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'not-confirmed' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
    expect(await finishRekeyAnyway({ id: 'f'.repeat(32) }, p, { ...opts(p.uris), confirmed: true })).toEqual({ ok: false, reason: 'no-rekey' });
  });

  it('finish anyway that crashes during the deletions is finished by the next run, in the same order', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(new Uint8Array(33).fill(8)), bytes: new Uint8Array(33).fill(8), servers: {} }] } });
    let fired = false;
    const crashing = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === 'after-effect:old-keys' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await finishRekeyAnyway(g0, crashing, { ...opts(crashing.uris), confirmed: true });
    expect(rekeyOf((await w.db.profile(row.id))!)).toMatchObject({ step: 'cleaning', destroying: true });
    const p = rekeyPorts(w);
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(await w.db.profile(g0.id)).toBeNull();
    expect(w.deletedStores).toContain(g0.device);
  });

  it.each(['android', 'desktop'] as const)('over the %s vault, a re-key stopped after the tombstone finishes: a repeated destroy is `Destroyed`, and that is done', async (kind) => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    const native = nativeTombstone(g0.id, kind);
    let fired = false;
    const crashing = native.wrap(rekeyPorts(w, { checkpoint: (pt) => { if (pt === 'after-effect:old-keys' && !fired) { fired = true; throw new Error('crash'); } } }));
    await finishRekeyAnyway(g0, crashing, { ...opts([]), confirmed: true });
    expect(native.destroyed()).toBe(true);
    expect(rekeyOf((await w.db.profile(row.id))!)).toMatchObject({ step: 'cleaning', destroying: true });
    const p = native.wrap(rekeyPorts(w));
    ok(await rekeyProfile(g0, p, opts([])));
    expect(await w.db.profile(g0.id)).toBeNull();
    expect(w.deletedStores).toContain(g0.device);
  });

  it.each(['android', 'desktop'] as const)('over the %s vault, a cancel repeated after the tombstone finishes', async (kind) => {
    const w = familyWorld();
    const f = await forgotten(w);
    const early = await stoppedAt(w, f.g0, 'after-effect:importing');
    const native = nativeTombstone(early.id, kind);
    await native.wrap(rekeyPorts(w)).keyStoreFor(early.id).destroy();
    expect(await cancelRekey(native.wrap(rekeyPorts(w)), early.id)).toMatchObject({ ok: true });
    expect((await w.db.profiles()).map((x) => x.id)).toEqual([f.g0.id]);
  });

  it('is not stopped by a notice of a removal in the old database: it stays behind, and nothing is missing', async () => {
    const w = familyWorld(), { g0 } = await forgotten(w), old = w.store(g0), removal = signDeterministic({ kind: 4469, created_at: 1_800_000_000, tags: [['p', 'ab'.repeat(32)], ['cut', '0'], ['app', 'fathom']], content: '' }, newDeviceKey(w.rng).secretKey);
    const notice = sealRemovalNotice(removal, 'ab'.repeat(16), newDeviceKey(w.rng), 1_800_000_000, w.rng);
    await old.commit({ events: { put: [{ id: notice.id, wire: wireJson(notice), kind: notice.kind, author: notice.pubkey, v: null, c: null, authored: false, storedAt: 1_800_000_000 }] } });
    const p = rekeyPorts(w), { profile } = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect((await w.store(profile).events()).some((e) => e.kind === 4470)).toBe(false);
  });

  it('refuses to destroy anything when the import is short of an event (nothing saved is lost)', async () => {
    const w = familyWorld();
    const { g0, held } = await forgotten(w);
    const p = rekeyPorts(w);
    // The new store loses an event the contents hold, as a refused line would (here: dropped from the store behind the restore).
    let dropped = false;
    const racing = rekeyPorts(w, {
      checkpoint: async (pt) => {
        if (pt === 'after-restore-call' && !dropped) {
          dropped = true;
          const fresh = (await findRekey(w.db, g0.id))!;
          const st = w.store(fresh);
          const victim = (await st.readAll()).events.find((e) => e.kind === 4460 && !e.authored);
          if (!victim) throw new Error('no victim');
          await st.commit({ events: { del: [victim.id] } });
        }
      },
    });
    void p;
    const r = await rekeyProfile(g0, racing, opts(racing.uris));
    expect(r).toMatchObject({ ok: false, reason: 'refused', step: 'importing' });
    expect((r as { detail: string }).detail).toMatch(/incomplete-import: 1 events/);
    // The old profile, its keys and its database are all still there.
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
    expect(await inventory(w.store(g0))).toEqual(held);
  });
});

// spec 15 §4 (decided 2026-11-01): a damaged blob must not stop a re-key. Its bytes are already useless; what could still be read is carried, and the person is told how many couldn't be.
describe('a damaged blob in the old profile', () => {
  const BAD = 'ab'.repeat(32);
  const ROTTED = Uint8Array.of(9, 9, 9);
  const MEDIA = { media_id: '66'.repeat(16), type: 'photo', mime: 'image/jpeg', size: 3, sha256: BAD, key: '55'.repeat(32) };
  const plant = (store: Store, name = BAD): Promise<unknown> => store.commit({ blobs: { put: [{ sha256: name, bytes: ROTTED, servers: {} }] } });
  async function damaged(w: FamilyWorld) {
    const f = await forgotten(w);
    await plant(w.store(f.g0));
    return f;
  }
  async function stoppedAt(w: FamilyWorld, g0: ProfileRow, point: string) {
    let fired = false;
    const p = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === point && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await rekeyProfile(g0, p, opts(p.uris));
    return (await findRekey(w.db, g0.id))!;
  }
  /** Ports whose reads of the old database's blobs are answered by `read` (the n-th read of that name, from 1). */
  function oldReads(w: FamilyWorld, g0: ProfileRow, read: (name: string, n: number, real: Store['blob']) => ReturnType<Store['blob']>) {
    const seen = new Map<string, number>();
    const openStore = async (dev: string): Promise<Store> => {
      const store = await w.familyPorts.openStore(dev);
      if (dev !== g0.device) return store;
      return Object.assign(Object.create(store) as Store, {
        blob: (name: string) => {
          const n = (seen.get(name) ?? 0) + 1;
          seen.set(name, n);
          return read(name, n, (x) => store.blob(x));
        },
      });
    };
    return rekeyPorts(w, { openStore });
  }
  const readError = (): never => {
    throw new Error('a read error');
  };

  it('finishes: everything else is carried and checked, the old profile goes, and the person is told how many', async () => {
    const w = familyWorld();
    const { g0, held, items } = await damaged(w);
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.damaged).toBe(1);
    expect(w.errors).toEqual([]);
    await expectKept(w, g0, held, items);
    expect(await w.store(r.profile).blob(BAD)).toBeNull();
  });

  it('a profile with nothing damaged says none, and keeps no count', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:contents-hash');
    expect(rekeyOf(row)!.contentsHash).toBeDefined();
    expect(rekeyOf(row)!.damaged).toBeUndefined();
    const p = rekeyPorts(w);
    expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(0);
  });

  it('a count on the row that is not a count is corrupt', () => {
    const setup = (d: unknown) => ({ setup: { state: 'usedBefore', rekey: { step: 'importing', oldId: 'a'.repeat(32), oldDevice: 'b'.repeat(64), damaged: d } } });
    expect(rekeyOf(setup(2) as never)?.damaged).toBe(2);
    expect(rekeyOf(setup(undefined) as never)?.damaged).toBeUndefined();
    for (const bad of [0, -1, 1.5, '2', null]) expect(() => rekeyOf(setup(bad) as never), String(bad)).toThrow();
  });

  for (const crashAt of ['after-persist:pairing', 'after-effect:signer-uri', 'after-effect:pairing', 'after-persist:importing', 'after-persist:contents-hash', 'after-restore-call', 'after-effect:importing', 'after-persist:recovering', 'after-effect:recovering', 'after-persist:exchanging', 'after-effect:carried', 'after-effect:published', 'after-effect:taken', 'after-effect:exchanging', 'after-persist:escrowing', 'after-effect:escrowing', 'after-persist:cleaning', 'after-persist:destroying', 'after-effect:old-keys', 'after-effect:old-store', 'after-effect:old-row']) {
    it(`crash at ${crashAt}, then call again: it finishes, and the count survives`, async () => {
      const w = familyWorld();
      const { g0, held, items } = await damaged(w);
      let fired = false;
      const crashing = rekeyPorts(w, {
        checkpoint: (pt) => {
          if (pt === crashAt && !fired) {
            fired = true;
            throw new Error(`crash at ${pt}`);
          }
        },
      });
      expect(await rekeyProfile(g0, crashing, opts(crashing.uris))).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
      expect(fired).toBe(true);
      const again = rekeyPorts(w);
      const r = ok(await rekeyProfile(g0, again, opts(again.uris)));
      expect(r.damaged).toBe(1);
      await expectKept(w, g0, held, items);
      expect(w.count(w.guardianSigner, 'sign_event', 4469)).toBe(1);
    });
  }

  it('a read error is not damage: on the first read or the second, nothing is recorded and the old profile is whole; once it reads, the re-key goes on', async () => {
    for (const failOn of [1, 2]) {
      const w = familyWorld();
      const { g0, held, items } = await damaged(w);
      const failing = oldReads(w, g0, (n, nth, real) => (n === BAD && nth === failOn ? readError() : real(n)));
      expect(await rekeyProfile(g0, failing, { ...opts(failing.uris) })).toMatchObject({ ok: false, reason: 'refused', step: 'importing', detail: 'setup-problem' });
      expect(w.errors.map((e) => (e as Error).message)).toEqual(['a read error']);
      expect(rekeyOf((await findRekey(w.db, g0.id))!)!.contentsHash).toBeUndefined();
      expect(await w.db.profile(g0.id)).not.toBeNull();
      expect(w.deletedStores).not.toContain(g0.device);
      w.errors.length = 0;
      const p = rekeyPorts(w);
      expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(1);
      await expectKept(w, g0, held, items);
    }
  });

  it('a read error on a sound blob while the contents are copied, or at the last look, refuses and destroys nothing', async () => {
    const name = await sha(BLOBS[0]!);
    const w = familyWorld();
    const { g0, held, items } = await damaged(w);
    // The pre-pass reads it once; the copy is the next read.
    const copying = oldReads(w, g0, (n, nth, real) => (n === name && nth === 2 ? readError() : real(n)));
    expect(await rekeyProfile(g0, copying, opts(copying.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'importing', detail: 'setup-problem' });
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    expect(rekeyOf(row)).toMatchObject({ step: 'cleaning', damaged: 1 });
    w.errors.length = 0;
    const looking = oldReads(w, g0, (n, _nth, real) => (n === name ? readError() : real(n)));
    expect(await rekeyProfile(g0, looking, opts(looking.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'setup-problem' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
    const p = rekeyPorts(w);
    expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(1);
    await expectKept(w, g0, held, items);
  });

  it('a blob that reads wrong once and right the second time is carried, not left out', async () => {
    const name = await sha(BLOBS[0]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const flaky = oldReads(w, g0, (n, nth, real) => (n === name && nth === 1 ? Promise.resolve({ sha256: n, bytes: ROTTED, servers: {} }) : real(n)));
    expect(ok(await rekeyProfile(g0, flaky, opts(flaky.uris))).damaged).toBe(0);
    await expectKept(w, g0, held, items);
  });

  it('a blob that passed the first look and reads wrong while it is copied still refuses; the next run takes it from there', async () => {
    const name = await sha(BLOBS[0]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const flipping = oldReads(w, g0, (n, nth, real) => (n === name && nth === 2 ? Promise.resolve({ sha256: n, bytes: ROTTED, servers: {} }) : real(n)));
    expect(await rekeyProfile(g0, flipping, opts(flipping.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'importing', detail: 'blob-mismatch' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    // The copy finished without it, so it stays missing until the attempt is given up, which is offered; the next attempt carries it.
    const p = rekeyPorts(w);
    const row = (await findRekey(w.db, g0.id))!;
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'importing', detail: 'incomplete-import: 0 events, 1 blobs, 0 barrier rows' });
    expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
    expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(0);
    await expectKept(w, g0, held, items);
  });

  it('a blob that reads back wrong on the new side refuses before the recovery, and the re-key can be given up and begun again', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-effect:importing');
    await plant(w.store(row), name);
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'importing', detail: 'incomplete-import: 0 events, 1 blobs, 0 barrier rows' });
    expect(await canCancelRekey(p, row.id)).toBe(true);
    expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
    expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(0);
    await expectKept(w, g0, held, items);
  });

  it('a read error on the new side at the last look refuses, and is not damage', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    const openStore = async (dev: string): Promise<Store> => {
      const store = await w.familyPorts.openStore(dev);
      return dev !== row.device ? store : Object.assign(Object.create(store) as Store, { blob: (n: string) => (n === name ? readError() : store.blob(n)) });
    };
    const p = rekeyPorts(w, { openStore });
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'setup-problem' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
  });

  it('every other part of the check is as strict: a missing event stops it with a damaged blob there too', async () => {
    const w = familyWorld();
    const { g0, saved } = await damaged(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await w.store(row).commit({ events: { del: [saved[0]!] } });
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'incomplete-import: 1 events, 0 blobs, 0 barrier rows' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
  });

  // The hash covers what is kept, so a blob that goes bad between a crash and the resume reads as a change to the old profile. Neither way ends with the person stuck.
  it('goes bad after a crash during the import: stops as changed, the attempt can be given up, and the next one leaves it out and says so', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-effect:importing');
    await plant(w.store(g0), name);
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'importing', detail: 'old-changed' });
    expect(await canCancelRekey(p, row.id)).toBe(true);
    expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.damaged).toBe(1);
    expect(await w.store(r.profile).blob(name)).toBeNull();
    expect(await w.db.profile(g0.id)).toBeNull();
  });

  it('goes bad in the old database after the recovery: nothing is asked, the good copy already carried is kept, and nothing is counted as lost', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    await stoppedAt(w, g0, 'after-effect:recovering');
    await plant(w.store(g0), name);
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.damaged).toBe(0);
    expect((await w.store(r.profile).blob(name))!.bytes).toEqual(BLOBS[1]);
    await expectKept(w, g0, held, items);
  });

  it('was left out at the import and reads right at the last step: it is carried after all, and not counted', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    await plant(w.store(g0), name);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    expect(rekeyOf(row)!.damaged).toBe(1);
    expect(rekeyOf(row)!.heldHash).toBeDefined();
    await w.store(g0).commit({ blobs: { put: [{ sha256: name, bytes: BLOBS[1]!, servers: {} }] } });
    const p = rekeyPorts(w);
    expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(0);
    await expectKept(w, g0, held, items);
  });

  it('a stray change beside the damage is still a stray change: it stops, and Finish anyway settles the blobs, carries the stray blob and reports the true count', async () => {
    const w = familyWorld();
    const { g0 } = await damaged(w);
    await stoppedAt(w, g0, 'after-persist:cleaning');
    const extra = new Uint8Array(33).fill(6);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(extra), bytes: extra, servers: {} }] } });
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'old-changed' });
    const r = ok(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true }));
    expect(r.damaged).toBe(1);
    expect((await w.store(r.profile).blob(await sha(extra)))!.bytes).toEqual(extra);
  });

  // spec 15 §4: Finish anyway discards stray changes other than blobs, and never the only good copy of a blob.
  it('Finish anyway with the new copy wrong and the old copy good: copied and read back, before the old database goes', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await plant(w.store(row), name);
    const extra = Uint8Array.of(1, 2, 3, 4, 5);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(extra), bytes: extra, servers: {} }] } });
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ detail: 'old-changed' });
    const r = ok(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true }));
    expect(r.damaged).toBe(0);
    expect((await w.store(r.profile).blob(name))!.bytes).toEqual(BLOBS[1]);
    expect(await w.db.profile(g0.id)).toBeNull();
  });

  it('Finish anyway with both copies wrong, on two reads: removed and counted; one left out at the import that reads right now is carried and not counted', async () => {
    const [one, two] = [await sha(BLOBS[0]!), await sha(BLOBS[1]!)];
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    await plant(w.store(g0), one);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    expect(rekeyOf(row)!.damaged).toBe(1);
    await w.store(g0).commit({ blobs: { put: [{ sha256: one, bytes: BLOBS[0]!, servers: {} }] } });
    await plant(w.store(row), two);
    await plant(w.store(g0), two);
    const extra = Uint8Array.of(1, 2, 3, 4, 5);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(extra), bytes: extra, servers: {} }] } });
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ detail: 'old-changed' });
    const r = ok(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true }));
    expect(r.damaged).toBe(1);
    expect(await w.store(r.profile).blob(two)).toBeNull();
    expect((await w.store(r.profile).blob(one))!.bytes).toEqual(BLOBS[0]);
  });

  it('a read error on Finish anyway stops, and the old database stays', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await plant(w.store(row), name);
    const extra = Uint8Array.of(1, 2, 3, 4, 5);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(extra), bytes: extra, servers: {} }] } });
    const failing = oldReads(w, g0, (n, nth, real) => (n === name && nth === 2 ? readError() : real(n)));
    expect(await finishRekeyAnyway(g0, failing, { ...opts(failing.uris), confirmed: true })).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'setup-problem' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
  });

  /** The store of `row`, with one misread of `name` on the first read. */
  function newMisreads(w: FamilyWorld, row: ProfileRow, name: string) {
    let reads = 0;
    const openStore = async (dev: string): Promise<Store> => {
      const store = await w.familyPorts.openStore(dev);
      return dev !== row.device ? store : Object.assign(Object.create(store) as Store, { blob: async (n: string) => (n === name && reads++ === 0 ? { sha256: n, bytes: ROTTED, servers: {} } : store.blob(n)) });
    };
    return rekeyPorts(w, { openStore });
  }

  it('one misread of the new copy, with the old copy bad, deletes nothing: the new row survives and nothing is counted', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await plant(w.store(g0), name);
    const p = newMisreads(w, row, name);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.damaged).toBe(0);
    expect((await w.store(r.profile).blob(name))!.bytes).toEqual(BLOBS[1]);
    await expectKept(w, g0, held, items);
  });

  it('a new-store blob wrong on two reads with no old copy at all is removed and counted', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await plant(w.store(row), 'cd'.repeat(32));
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.damaged).toBe(1);
    expect(await w.store(r.profile).blob('cd'.repeat(32))).toBeNull();
  });

  // spec 15 §4: a re-key doesn't end in a dead end because a blob went bad in the new store after the recovery, when the old key has already gone.
  const AT_THE_LAST_LOOK = ['after-persist:cleaning', 'after-effect:blob-mended', 'after-persist:destroying', 'after-effect:old-keys', 'after-effect:old-store', 'after-effect:old-row'];
  for (const crashAt of [null, ...AT_THE_LAST_LOOK]) {
    const crashing = (w: FamilyWorld): ReturnType<typeof rekeyPorts> => {
      let fired = false;
      return rekeyPorts(w, {
        checkpoint: (pt) => {
          if (pt === crashAt && !fired) {
            fired = true;
            throw new Error(`crash at ${pt}`);
          }
        },
      });
    };
    const after = crashAt === null ? 'no crash' : `a crash at ${crashAt}`;

    it(`goes bad in the new store, the old copy good: copied again and checked (${after})`, async () => {
      const name = await sha(BLOBS[1]!);
      const w = familyWorld();
      const { g0, held, items } = await forgotten(w);
      const row = await stoppedAt(w, g0, 'after-effect:recovering');
      await plant(w.store(row), name);
      const first = crashing(w);
      const once = await rekeyProfile(g0, first, opts(first.uris));
      const p = rekeyPorts(w);
      const r = crashAt === null ? ok(once) : ok(await rekeyProfile(g0, p, opts(p.uris)));
      expect(r.damaged).toBe(0);
      expect((await w.store(r.profile).blob(name))!.bytes).toEqual(BLOBS[1]);
      await expectKept(w, g0, held, items);
    });

    it(`goes bad in the new store and the old copy too: left out, counted, and it finishes (${after})`, async () => {
      const name = await sha(BLOBS[1]!);
      const w = familyWorld();
      const { g0, held, items } = await forgotten(w);
      const row = await stoppedAt(w, g0, 'after-effect:recovering');
      await plant(w.store(row), name);
      await plant(w.store(g0), name);
      const first = crashing(w);
      const once = await rekeyProfile(g0, first, opts(first.uris));
      const p = rekeyPorts(w);
      const r = crashAt === null ? ok(once) : ok(await rekeyProfile(g0, p, opts(p.uris)));
      expect(r.damaged).toBe(1);
      expect(await w.store(r.profile).blob(name)).toBeNull();
      await expectKept(w, g0, { ...held, blobs: held.blobs.filter((b) => b !== name) }, items);
    });
  }

  it('goes bad in the new store beside one left out at the import, with both copies bad: both are counted', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0 } = await damaged(w);
    const row = await stoppedAt(w, g0, 'after-effect:recovering');
    await plant(w.store(row), name);
    await plant(w.store(g0), name);
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.damaged).toBe(2);
    expect(await w.store(r.profile).blob(name)).toBeNull();
    expect(await w.store(r.profile).blob(BAD)).toBeNull();
  });

  it('a read error on the old copy while it is copied again stops, destroys nothing, and is not damage', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await plant(w.store(row), name);
    // The first look reads it once; the copy is the next read.
    const failing = oldReads(w, g0, (n, nth, real) => (n === name && nth === 2 ? readError() : real(n)));
    expect(await rekeyProfile(g0, failing, opts(failing.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'setup-problem' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
    expect(rekeyOf((await w.db.profile(row.id))!)!.damaged).toBeUndefined();
    const p = rekeyPorts(w);
    expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(0);
    await expectKept(w, g0, held, items);
  });

  it('an old copy that reads wrong as it is copied again refuses rather than storing it; the next run copies it', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await plant(w.store(row), name);
    const flipping = oldReads(w, g0, (n, nth, real) => (n === name && nth === 2 ? Promise.resolve({ sha256: n, bytes: ROTTED, servers: {} }) : real(n)));
    expect(await rekeyProfile(g0, flipping, opts(flipping.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'blob-mismatch' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    const p = rekeyPorts(w);
    expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(0);
    await expectKept(w, g0, held, items);
  });

  it('a copy that still reads wrong once it is stored refuses, and destroys nothing', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await plant(w.store(row), name);
    const openStore = async (dev: string): Promise<Store> => {
      const store = await w.familyPorts.openStore(dev);
      return dev !== row.device ? store : Object.assign(Object.create(store) as Store, { blob: async (n: string) => (n === name ? { sha256: n, bytes: ROTTED, servers: {} } : store.blob(n)) });
    };
    const p = rekeyPorts(w, { openStore });
    expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'incomplete-import: 0 events, 1 blobs, 0 barrier rows' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
  });

  // spec 05 §7: what was erased while the re-key ran isn't missing: its barrier row in the new store says so. Each key space answers only for itself.
  it('a blob erased in the new store is never copied back, and the re-key finishes', async () => {
    const name = await sha(BLOBS[1]!);
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await w.store(row).commit({ blobs: { del: [name] }, deleted: { put: [{ id: name, type: 'blob', author: null, c: null, l: null, cause: null, at: 1 }] } });
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.damaged).toBe(0);
    expect(await w.store(row).blob(name)).toBeNull();
    expect(await w.db.profile(g0.id)).toBeNull();
  });

  it('an event erased in the new store is not missing, and the re-key finishes', async () => {
    const w = familyWorld();
    const { g0, saved } = await forgotten(w);
    const row = await stoppedAt(w, g0, 'after-persist:cleaning');
    await w.store(row).commit({ events: { del: [saved[0]!] }, deleted: { put: [{ id: saved[0]!, type: 'event', author: null, c: null, l: null, cause: null, at: 1 }] } });
    const p = rekeyPorts(w);
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(await w.db.profile(g0.id)).toBeNull();
  });

  it('a barrier row in the other key space hides no gap: an event under a blob row, and a blob under an event row, still stop', async () => {
    const name = await sha(BLOBS[1]!);
    for (const gap of ['event', 'blob'] as const) {
      const w = familyWorld();
      const { g0, saved } = await forgotten(w);
      const row = await stoppedAt(w, g0, 'after-persist:cleaning');
      const id = gap === 'event' ? saved[0]! : name;
      // A blob with a barrier row of the wrong type is copied again, so the blob's gap is seen where the mend isn't: the import's own check, before the recovery. An event's stands at the last look.
      await w.store(row).commit({ ...(gap === 'event' ? { events: { del: [id] } } : { blobs: { del: [id] } }), deleted: { put: [{ id, type: gap === 'event' ? 'blob' : 'event', author: null, c: null, l: null, cause: null, at: 1 }] } });
      const p = rekeyPorts(w);
      if (gap === 'event') {
        expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ ok: false, reason: 'refused', step: 'cleaning', detail: 'incomplete-import: 1 events, 0 blobs, 0 barrier rows' });
        expect(await w.db.profile(g0.id)).not.toBeNull();
      } else {
        const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
        expect((await w.store(r.profile).blob(name))!.bytes).toEqual(BLOBS[1]);
      }
    }
  });

  // The real path, through the session's own erasure (05 §7): the person deleted an entry, forgot the lock, and the re-key waits for 7 days after the recovery. Without this it stops at the last step on every try, with the old key gone.
  it('an entry whose deletion settles while the re-key waits is not missing: the session erases it, and the re-key finishes', async () => {
    const w = familyWorld();
    const { g0, held } = await forgotten(w);
    expect(held.barrierEvents).toEqual([]);
    const row = await stoppedAt(w, g0, 'after-effect:recovering');
    expect((await inventory(w.store(row))).barrierEvents).toEqual([]);
    await w.clock.advance(8 * 86_400_000);
    const p = rekeyPorts(w);
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect((await inventory(w.store(row))).barrierEvents.length).toBeGreaterThan(0);
    expect(await w.db.profile(g0.id)).toBeNull();
  });

  // spec 15 §4: a reader bug must not be able to wipe a family's photos as damage.
  describe('more than five left out', () => {
    const SEVEN = Array.from({ length: 7 }, (_, i) => new Uint8Array(20).fill(i + 100));
    /** The old profile with `n` of seven more blobs reading wrong. */
    async function manyBad(w: FamilyWorld, n: number) {
      const f = await forgotten(w);
      const names: string[] = [];
      for (const [i, b] of SEVEN.entries()) {
        const name = await sha(b);
        names.push(name);
        await w.store(f.g0).commit({ blobs: { put: [{ sha256: name, bytes: i < n ? ROTTED : b, servers: {} }] } });
      }
      return { ...f, names };
    }

    it('exactly five carries on and reports the count', async () => {
      const w = familyWorld();
      const { g0 } = await manyBad(w, 5);
      const p = rekeyPorts(w);
      expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(5);
    });

    it('six stops and asks, with nothing imported; a crash or a reload comes back to the question; giving up leaves everything as it was', async () => {
      const w = familyWorld();
      const { g0 } = await manyBad(w, 6);
      const before = await inventory(w.store(g0));
      const p = rekeyPorts(w);
      expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'many-damaged', count: 6 });
      const row = (await findRekey(w.db, g0.id))!;
      expect(rekeyOf(row)).toMatchObject({ step: 'importing' });
      expect(rekeyOf(row)!.contentsHash).toBeUndefined();
      expect((await w.store(row).readAll()).events).toEqual([]);
      // Again and again, until it is answered; an answer for another count is no answer.
      expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'many-damaged', count: 6 });
      expect(await rekeyProfile(g0, p, { ...opts(p.uris), acceptDamaged: 5 })).toEqual({ ok: false, reason: 'many-damaged', count: 6 });
      expect(await canCancelRekey(p, row.id)).toBe(true);
      expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
      expect((await w.db.profiles()).map((x) => x.id)).toEqual([g0.id]);
      expect(await inventory(w.store(g0))).toEqual(before);
      expect(w.deletedStores).not.toContain(g0.device);
    });

    it('carrying on after the question finishes without them and says how many; a crash after the answer doesn\'t ask again', async () => {
      const w = familyWorld();
      const { g0, names } = await manyBad(w, 7);
      let fired = false;
      const crashing = rekeyPorts(w, {
        checkpoint: (pt) => {
          if (pt === 'after-persist:contents-hash' && !fired) {
            fired = true;
            throw new Error('crash');
          }
        },
      });
      expect(await rekeyProfile(g0, crashing, { ...opts(crashing.uris), acceptDamaged: 7 })).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
      const p = rekeyPorts(w);
      const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
      expect(r.damaged).toBe(7);
      for (const n of names) expect(await w.store(r.profile).blob(n)).toBeNull();
    });

    it('at the last look, more than five bad in both copies asks, with nothing deleted or written, on every try and on Finish anyway; a crash comes back to the question; reading right again, it finishes', async () => {
      const w = familyWorld();
      const { g0, names } = await manyBad(w, 0);
      const row = await stoppedAt(w, g0, 'after-persist:cleaning');
      const six = names.slice(0, 6);
      for (const n of six) {
        await plant(w.store(row), n);
        await plant(w.store(g0), n);
      }
      const p = rekeyPorts(w);
      const asked = { ok: false, reason: 'too-many-damaged', step: 'cleaning', count: 6 };
      const progress = rekeyOf((await findRekey(w.db, g0.id))!);
      for (let i = 0; i < 2; i++) expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual(asked);
      expect(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true })).toEqual(asked);
      // An answer for another count is no answer.
      expect(await rekeyProfile(g0, p, { ...opts(p.uris), acceptDamaged: 5 })).toEqual(asked);
      expect(rekeyOf((await findRekey(w.db, g0.id))!)).toEqual(progress);
      expect(await canCancelRekey(p, row.id)).toBe(false);
      // Nothing was removed from the new store, and nothing old has gone.
      for (const n of six) expect(await w.store(row).blob(n)).not.toBeNull();
      expect(await w.db.profile(g0.id)).not.toBeNull();
      expect(w.deletedStores).not.toContain(g0.device);
      expect(await w.innerOf(g0.id).get('device')).not.toBeNull();
      // Reading right again, it finishes: a reader that was wrong has lost nothing.
      for (const [i, n] of names.entries()) await w.store(row).commit({ blobs: { put: [{ sha256: n, bytes: SEVEN[i]!, servers: {} }] } });
      expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(0);
    });

    it('at the last look, carrying on removes them, says how many, and only then deletes the old database; a crash after the answer doesn\'t ask again', async () => {
      const w = familyWorld();
      const { g0, names } = await manyBad(w, 0);
      const row = await stoppedAt(w, g0, 'after-persist:cleaning');
      const six = names.slice(0, 6);
      for (const n of six) {
        await plant(w.store(row), n);
        await plant(w.store(g0), n);
      }
      // The answer is durable before the first effect: a crash at once, and the next run goes on with no question.
      const crashing = rekeyPorts(w, { checkpoint: (pt) => { if (pt === 'after-persist:blobs-counted') throw new Error('crash'); } });
      expect(await rekeyProfile(g0, crashing, { ...opts(crashing.uris), acceptDamaged: 6 })).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
      expect(rekeyOf((await findRekey(w.db, g0.id))!)).toMatchObject({ damaged: 6 });
      expect(w.deletedStores).not.toContain(g0.device);
      for (const n of six) expect(await w.store(row).blob(n)).not.toBeNull();
      const p = rekeyPorts(w);
      const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
      expect(r.damaged).toBe(6);
      for (const n of six) expect(await w.store(r.profile).blob(n)).toBeNull();
      expect(await w.db.profile(g0.id)).toBeNull();
      expect(w.deletedStores).toContain(g0.device);
    });

    it('at the last look on Finish anyway, carrying on is answered on that same path, and a stray blob is still carried', async () => {
      const w = familyWorld();
      const { g0, names } = await manyBad(w, 0);
      const row = await stoppedAt(w, g0, 'after-persist:cleaning');
      const six = names.slice(0, 6);
      for (const n of six) {
        await plant(w.store(row), n);
        await plant(w.store(g0), n);
      }
      const stray = new Uint8Array(30).fill(4);
      const strayName = await sha(stray);
      await w.store(g0).commit({ blobs: { put: [{ sha256: strayName, bytes: stray, servers: {} }] } });
      const p = rekeyPorts(w);
      expect(await rekeyProfile(g0, p, opts(p.uris))).toMatchObject({ reason: 'refused', detail: 'old-changed', step: 'cleaning' });
      expect(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true })).toEqual({ ok: false, reason: 'too-many-damaged', step: 'cleaning', count: 6 });
      // The screen's answer after Finish anyway goes back through Finish anyway: without it the answer would stop at the warning, and the warning at the question, for ever.
      expect(await rekeyProfile(g0, p, { ...opts(p.uris), acceptDamaged: 6 })).toMatchObject({ reason: 'refused', detail: 'old-changed', step: 'cleaning' });
      const r = ok(await finishRekeyAnyway(g0, p, { ...opts(p.uris), confirmed: true, acceptDamaged: 6 }));
      expect(r.damaged).toBe(6);
      expect(await w.store(r.profile).blob(strayName)).not.toBeNull();
    });

    it('at the last look, the number the person agreed to goes on; one more asks again, and that answer goes on too', async () => {
      const w = familyWorld();
      const { g0, names } = await manyBad(w, 6);
      let fired = false;
      const stopping = rekeyPorts(w, {
        checkpoint: (pt) => {
          if (pt === 'after-persist:cleaning' && !fired) {
            fired = true;
            throw new Error('crash');
          }
        },
      });
      await rekeyProfile(g0, stopping, { ...opts(stopping.uris), acceptDamaged: 6 });
      const row = (await findRekey(w.db, g0.id))!;
      expect(rekeyOf(row)).toMatchObject({ step: 'cleaning', damaged: 6 });
      const last = names[6]!;
      await plant(w.store(row), last);
      await plant(w.store(g0), last);
      const p = rekeyPorts(w);
      expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'too-many-damaged', step: 'cleaning', count: 7 });
      expect(await rekeyProfile(g0, p, { ...opts(p.uris), acceptDamaged: 6 })).toEqual({ ok: false, reason: 'too-many-damaged', step: 'cleaning', count: 7 });
      expect(ok(await rekeyProfile(g0, p, { ...opts(p.uris), acceptDamaged: 7 })).damaged).toBe(7);
    });

    it('five new-only wrong blobs removed, a crash, five more: the count holds all ten, and it asks', async () => {
      const w = familyWorld();
      const { g0 } = await manyBad(w, 0);
      const row = await stoppedAt(w, g0, 'after-persist:cleaning');
      const wrong = async (from: number, to: number): Promise<string[]> => {
        const out: string[] = [];
        for (let i = from; i < to; i++) {
          const name = await sha(new TextEncoder().encode(`new only ${i}`));
          await plant(w.store(row), name);
          out.push(name);
        }
        return out;
      };
      const first = await wrong(0, 5);
      let mended = 0;
      const crashing = rekeyPorts(w, { checkpoint: (pt) => { if (pt === 'after-effect:blob-mended' && ++mended === 5) throw new Error('crash'); } });
      expect(await rekeyProfile(g0, crashing, opts(crashing.uris))).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
      for (const n of first) expect(await w.store(row).blob(n)).toBeNull();
      expect(rekeyOf((await findRekey(w.db, g0.id))!)).toMatchObject({ damaged: 5, lostHere: [...first].sort() });
      await wrong(5, 10);
      const p = rekeyPorts(w);
      expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'too-many-damaged', step: 'cleaning', count: 10 });
      const r = ok(await rekeyProfile(g0, p, { ...opts(p.uris), acceptDamaged: 10 }));
      expect(r.damaged).toBe(10);
    });

    it('five new-only wrong blobs and a crash partway, with nothing more going bad, still says five, not fewer', async () => {
      const w = familyWorld();
      const { g0 } = await manyBad(w, 0);
      const row = await stoppedAt(w, g0, 'after-persist:cleaning');
      for (let i = 0; i < 5; i++) await plant(w.store(row), await sha(new TextEncoder().encode(`new only ${i}`)));
      let mended = 0;
      const crashing = rekeyPorts(w, { checkpoint: (pt) => { if (pt === 'after-effect:blob-mended' && ++mended === 3) throw new Error('crash'); } });
      await rekeyProfile(g0, crashing, opts(crashing.uris));
      const p = rekeyPorts(w);
      expect(ok(await rekeyProfile(g0, p, opts(p.uris))).damaged).toBe(5);
    });
  });

  describe('rows that came across from the old database (spec 15 §4, 05 §7)', () => {
    /** The new profile backs up, and that backup goes into a fresh device. */
    async function backUpAndRestore(w: FamilyWorld, row: ProfileRow, pin?: string) {
      const s = await w.open(w.tab().runtime, row, pin ? { pin } : undefined);
      await s.settled();
      const made = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: 'fathom test' }));
      await s.close();
      if (!made.ok) throw new Error(`export refused: ${made.reason}`);
      await w.db.removeProfile(row.id);
      const signedIn = await signIn(w.signInPorts, { onUri: () => undefined });
      if (!signedIn.ok) throw new Error(signedIn.reason);
      await answerUsedBefore(w.db, signedIn.profile.id, true);
      const fresh = (await w.db.profile(signedIn.profile.id))!;
      const out = await restoreFromFile(fresh, made.bytes, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e) => w.errors.push(e) }, { confirmAnchor: async () => true });
      return { made, out, fresh };
    }

    it('an event held beside its own barrier row in the old database isn\'t forgiven: the import stops, where it can be given up', async () => {
      const w = familyWorld();
      const { g0, saved } = await forgotten(w);
      await w.store(g0).commit({ deleted: { put: [{ id: saved[0]!, type: 'event', author: null, c: null, l: null, cause: null, at: 1 }] } });
      const p = rekeyPorts(w);
      const r = await rekeyProfile(g0, p, opts(p.uris));
      expect(r).toMatchObject({ ok: false, reason: 'refused', step: 'importing' });
      expect((r as { detail?: string }).detail).toMatch(/^incomplete-import: 1 events/);
      const row = (await findRekey(w.db, g0.id))!;
      expect(await canCancelRekey(p, row.id)).toBe(true);
      expect(w.deletedStores).not.toContain(g0.device);
    });

    it('a blob held beside its own row, named by no fact: the re-key finishes, and the new profile\'s backup leaves it out and restores', async () => {
      const w = familyWorld();
      const { g0 } = await forgotten(w);
      const name = await sha(BLOBS[0]!);
      await w.store(g0).commit({ deleted: { put: [{ id: name, type: 'blob', author: null, c: null, l: null, cause: null, at: 1 }] } });
      const p = rekeyPorts(w);
      const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
      expect(r.damaged).toBe(0);
      expect(await w.store(r.profile).blob(name)).not.toBeNull();
      const { made, out, fresh } = await backUpAndRestore(w, r.profile);
      expect(made.damaged).toBe(0);
      expect(out).toMatchObject({ ok: true, damaged: 0 });
      expect(await w.store(fresh).blob(name)).toBeNull();
    });

    it('a blob held beside its own row that a live fact still names is not dropped: not by the re-key, not by the backup, not by the restore', async () => {
      const w = familyWorld();
      const g0 = await w.setUpGuardian(SOLO);
      const s = await w.open(w.main.runtime, g0);
      const bytes = new Uint8Array(64).fill(9);
      const X = await sha(bytes);
      const saved = await s.fathom().save({ vaultOwner: g0.person, tierName: 'private', content: { type: 'entry', item: entryItem(30), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'still here', media: [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: X, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: X, bytes }] });
      expect(saved.ok).toBe(true);
      await s.settled();
      await s.close();
      w.pins.set(g0.id, PIN);
      await w.store(g0).commit({ deleted: { put: [{ id: X, type: 'blob', author: null, c: null, l: null, cause: null, at: 1 }] } });
      const p = rekeyPorts(w, { chooseLock: async () => ({ secret: PIN, kind: 'pin' as const }) });
      const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
      expect(r.damaged).toBe(0);
      expect((await w.store(r.profile).blob(X))?.bytes).toEqual(bytes);
      const { made, out, fresh } = await backUpAndRestore(w, r.profile, PIN);
      expect(made.damaged).toBe(0);
      expect(out).toMatchObject({ ok: true, damaged: 0 });
      expect((await w.store(fresh).blob(X))?.bytes).toEqual(bytes);
      expect((await w.store(fresh).deletedRows()).filter((d) => d.type === 'blob' && d.id === X)).toEqual([]);
    });
  });

  describe('a re-key resumed after the hold has run out (spec 05 §7, §9)', () => {
    const DAY = 86_400_000;
    /** A guardian with a child, and an entry with a photo whose tombstone is batched and still within its hold. */
    async function withErasedPhoto(w: FamilyWorld) {
      const g0 = await w.setUpGuardian();
      const s = await w.open(w.main.runtime, g0);
      await addChild(w, s, 'sam', SAM);
      const f = s.fathom();
      const bytes = new Uint8Array(64).fill(7);
      const X = await sha(bytes);
      const item = entryItem(20);
      const a = await f.save({ vaultOwner: g0.person, tierName: 'private', content: { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'photo', media: [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: X, key: 'cd'.repeat(32) }] } }, blobs: [{ sha256: X, bytes }] });
      const t = await f.save({ vaultOwner: g0.person, tierName: 'private', content: { type: 'entry', item, op: 'tombstone' } });
      expect(a.ok && t.ok).toBe(true);
      await f.requestBatch();
      await s.settled();
      const childVault = childVaultOf(w, s);
      await s.close();
      w.pins.set(g0.id, PIN);
      return { g0, X, childVault };
    }
    const childVaultOf = (w: FamilyWorld, s: Awaited<ReturnType<FamilyWorld['open']>>): string => {
      const samKey = w.persona('sam').key.pubkey;
      return s.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === samKey)!.vaultId;
    };
    // These two need the guardian's own lock to open before the child's: the tombstone's 7-day hold starts when its row is in `events` (05 §7), and a shut own vault leaves it parked, so an import stopped
    // before it starts no hold at all. Locks open in an order set by random bytes, so the world's seed is fixed here, and `opened` checks what it gives. If that check fails, choose another seed.
    const OWN_LOCK_FIRST = 'own-lock-3';
    const answers = { askChildPin: async () => PIN, chooseLock: async () => ({ secret: PIN, kind: 'pin' as const }) };
    /** The signer times out at this vault's root lock once the import has begun. By what the lock opens to, not by a count. `opened` lists each root opened before that. */
    function timingOut(w: FamilyWorld, vault: string, opened: string[] = []) {
      let armed = false;
      const wrap = <T extends object>(sg: T): T => {
        const inner = (sg as unknown as { nip44: { decrypt(p: string, c: string): Promise<string> } }).nip44;
        return Object.assign(Object.create(sg) as T, { nip44: Object.assign(Object.create(inner) as object, { decrypt: async (p: string, c: string) => {
          const plain = await inner.decrypt(p, c);
          const root = armed ? /"vault":"([0-9a-f]+)","type":"root"/.exec(plain)?.[1] : undefined;
          if (root === vault) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
          if (root) opened.push(root);
          return plain;
        } }) });
      };
      const base = rekeyPorts(w);
      return rekeyPorts(w, {
        ...answers,
        pairSigner: (async (...a: Parameters<RekeyPorts['pairSigner']>) => { const pd = await base.pairSigner(...a); return { ...pd, signer: wrap(pd.signer) }; }) as RekeyPorts['pairSigner'],
        reconnectSigner: (async (...a: Parameters<RekeyPorts['reconnectSigner']>) => wrap(await base.reconnectSigner(...a))) as RekeyPorts['reconnectSigner'],
        checkpoint: (pt) => { if (pt === 'after-persist:contents-hash') armed = true; },
      });
    }

    it('a photo a fact behind the child\'s still-shut lock also names is neither erased nor barred, and goes on through the backup and its restore', async () => {
      const w = familyWorld({ seed: OWN_LOCK_FIRST });
      const g0 = await w.setUpGuardian();
      const s = await w.open(w.main.runtime, g0);
      await addChild(w, s, 'sam', SAM);
      const bytes = new Uint8Array(64).fill(7);
      const X = await sha(bytes);
      const media = [{ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: X, key: 'cd'.repeat(32) }];
      const item = entryItem(20);
      const a = await s.fathom().save({ vaultOwner: g0.person, tierName: 'private', content: { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'photo', media } }, blobs: [{ sha256: X, bytes }] });
      const t = await s.fathom().save({ vaultOwner: g0.person, tierName: 'private', content: { type: 'entry', item, op: 'tombstone' } });
      expect(a.ok && t.ok).toBe(true);
      await s.fathom().requestBatch();
      await s.settled();
      const childVault = childVaultOf(w, s);
      await s.close();
      // Sam's entry names the same photo, and the guardian's database holds it, as the exchange would have brought it.
      const sam = (await w.db.profiles()).find((x) => x.person === w.persona('sam').key.pubkey)!;
      const cs = await w.open(w.tab().runtime, sam);
      const cites = await cs.fathom().save({ vaultOwner: sam.person, tierName: 'own', content: { type: 'entry', item: entryItem(77), op: 'create', set: { date: '2026-01-02', mode: 'write', text: 'cites', media } } });
      if (!cites.ok) throw new Error(`save refused: ${cites.reason}`);
      await cs.settled();
      await cs.close();
      const samRow = (await w.store(sam).readAll()).events.find((e) => e.id === cites.event.id)!;
      await w.store(g0).commit({ events: { put: [{ ...samRow, authored: false }] } });
      w.pins.set(g0.id, PIN);

      const opened: string[] = [];
      const p1 = timingOut(w, childVault, opened);
      expect(await rekeyProfile(g0, p1, opts(p1.uris))).toMatchObject({ ok: false, reason: 'waiting', step: 'importing' });
      expect(opened.length, 'the guardian\'s own lock opened first').toBeGreaterThan(0);
      await w.clock.advance(8 * DAY);
      const p2 = rekeyPorts(w, answers);
      const r = ok(await rekeyProfile(g0, p2, opts(p2.uris)));
      expect(r.damaged).toBe(0);

      const inv = await inventory(w.store(r.profile));
      expect(inv.blobs).toContain(X);
      expect(inv.barrierBlobs).not.toContain(X);
      expect(inv.events).toContain(cites.event.id);
      expect(inv.events).not.toContain(a.ok ? a.event.id : '');

      const open = await w.open(w.tab().runtime, r.profile, { pin: PIN });
      await open.settled();
      const made = await open.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: 'fathom test' }));
      await open.close();
      if (!made.ok) throw new Error(`export refused: ${made.reason}`);
      expect(made.damaged).toBe(0);
      await w.db.removeProfile(r.profile.id);
      const signedIn = await signIn(w.signInPorts, { onUri: () => undefined });
      if (!signedIn.ok) throw new Error(signedIn.reason);
      await answerUsedBefore(w.db, signedIn.profile.id, true);
      const fresh = (await w.db.profile(signedIn.profile.id))!;
      const out = await restoreFromFile(fresh, made.bytes, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e) => w.errors.push(e) }, { confirmAnchor: async () => true });
      expect(out).toMatchObject({ ok: true, damaged: 0 });
      expect((await w.store(fresh).blob(X))?.bytes).toEqual(bytes);
    });

    it('the signer times out at the child\'s lock and the person is back 8 days later: nothing is erased until the import is whole, then the photo is, and the backup of the new profile restores', async () => {
      const w = familyWorld({ seed: OWN_LOCK_FIRST });
      const { g0, X, childVault } = await withErasedPhoto(w);
      const opened: string[] = [];
      const p1 = timingOut(w, childVault, opened);
      expect(await rekeyProfile(g0, p1, opts(p1.uris))).toMatchObject({ ok: false, reason: 'waiting', step: 'importing' });
      expect(opened.length, 'the guardian\'s own lock opened first').toBeGreaterThan(0);
      const row = (await findRekey(w.db, g0.id))!;
      await w.clock.advance(8 * DAY);

      // The session opened on the half-imported store leaves the blob and its fact alone, with no row beside them.
      const seen: { held: boolean; rows: number }[] = [];
      const p2 = rekeyPorts(w, { ...answers, checkpoint: async (pt) => {
        if (pt === 'after-persist:contents-hash') seen.push({ held: (await w.store(row).blob(X)) !== null, rows: (await w.store(row).deletedRows()).length });
      } });
      const r = ok(await rekeyProfile(g0, p2, opts(p2.uris)));
      expect(seen).toEqual([{ held: true, rows: 0 }]);
      expect(r.damaged).toBe(0);

      // The erasure truly came, once the marker had gone, and both go together.
      const inv = await inventory(w.store(r.profile));
      expect(inv.blobs).not.toContain(X);
      expect(inv.barrierBlobs).toEqual([X]);
      expect(inv.barrierEvents.length).toBeGreaterThan(0);

      // The whole route on: a backup of it, and that backup into a fresh device.
      const s = await w.open(w.tab().runtime, r.profile, { pin: PIN });
      await s.settled();
      const made = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: 'fathom test' }));
      await s.close();
      if (!made.ok) throw new Error(`export refused: ${made.reason}`);
      expect(made.damaged).toBe(0);
      await w.db.removeProfile(r.profile.id);
      const signedIn = await signIn(w.signInPorts, { onUri: () => undefined });
      if (!signedIn.ok) throw new Error(signedIn.reason);
      await answerUsedBefore(w.db, signedIn.profile.id, true);
      const fresh = (await w.db.profile(signedIn.profile.id))!;
      const out = await restoreFromFile(fresh, made.bytes, { db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner, onError: (e) => w.errors.push(e) }, { confirmAnchor: async () => true });
      expect(out).toMatchObject({ ok: true, damaged: 0 });
      expect(await w.store(fresh).blob(X)).toBeNull();
    });
  });

  it('a guardian\'s re-key follows the same rule for a child\'s photo in the guardian\'s database: left out and counted, the replay to the children does not stop, and the keys are kept', async () => {
    const w = familyWorld();
    const { g0, sam, ada, samFact } = await guardianWithChildren(w);
    // Sam's entry cites the photo: the guardian's database holds a damaged copy, the new profile takes the fact from the exchange, and the replay to Sam looks for its bytes and finds none.
    const cs = await w.open(w.tab().runtime, sam, { pin: PIN });
    const cites = await cs.fathom().save({ vaultOwner: sam.person, tierName: 'own', content: { type: 'entry', item: entryItem(77), op: 'create', set: { date: '2026-10-31', mode: 'write', text: 'cites', media: [MEDIA] } } });
    if (!cites.ok) throw new Error(`save refused: ${cites.reason}`);
    await cs.settled();
    await cs.close();
    await plant(w.store(g0));
    const p = rekeyPorts(w, { askChildPin: async () => PIN, chooseLock: async () => ({ secret: PIN, kind: 'pin' }) });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.damaged).toBe(1);
    expect(r.unescrowed).toEqual([]);
    const now = await w.store(r.profile).readAll();
    expect(now.blobHashes).not.toContain(BAD);
    expect(now.events.map((e) => e.id)).toEqual(expect.arrayContaining([samFact, cites.event.id]));
    for (const child of [sam, ada]) expect(await w.innerOf(r.profile.id).get(childProfileKeyName(child.id))).not.toBeNull();
    expect(w.deletedStores).not.toContain(sam.device);
  });
});

describe('a signer that does not answer, and an aborted run (spec 03 §3, 15 §3)', () => {
  it('an asleep signer stops the run at the step, an abort stops waiting at once, and the same call carries on once it wakes', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    const ctl = new AbortController();
    let n0 = 0;
    const p = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === 'after-persist:importing') {
          w.guardianSigner.asleep();
          n0 = w.guardianSigner.requests.length;
        }
      },
    });
    const run = rekeyProfile(g0, p, { ...opts(p.uris), signal: ctl.signal });
    await until(() => n0 > 0 && w.guardianSigner.requests.length > n0, 'a request waits on the asleep signer');
    ctl.abort();
    expect(await run).toEqual({ ok: false, reason: 'waiting', step: 'importing' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    w.guardianSigner.wake();
    const again = rekeyPorts(w);
    ok(await rekeyProfile(g0, again, opts(again.uris)));
    await expectKept(w, g0, held, items);
  });

  it('"Allow always" off in the signer stops at pairing with the pairing kept; fixing it and calling again finishes', async () => {
    const w = familyWorld();
    const { g0, held, items } = await forgotten(w);
    w.guardianSigner.setAllowAlways(false);
    const p = rekeyPorts(w, {
      checkAllowAlways: async (s) => {
        const sealed = await s.nip44.encrypt(s.pubkey, 'x');
        await s.nip44.decrypt(s.pubkey, sealed);
      },
    });
    expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'allow-always-off' });
    expect(rekeyOf((await findRekey(w.db, g0.id))!)).toMatchObject({ step: 'pairing' });
    w.guardianSigner.setAllowAlways(true);
    ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.guardianSigner.pairings).toHaveLength(2); // the first run's and this one: resuming at pairing reconnected, it did not pair again
    await expectKept(w, g0, held, items);
  });
});

// ---- a guardian who is not the managing one ---------------------------------------------------------------------------------------------------------

/**
 * A second guardian's locked profile, built by hand because the world has one guardian and no first run can make another: Dad, who is not the managing one, with his
 * device fact and batch, a `family` fact carrying only record version 1, entries before and after his last batch, one root lock to his identity, and the meta lock and sealed
 * chain a profile of his would hold (`chain`: how many record versions the accepted chain has).
 */
async function lockedDad(w: FamilyWorld, chain: 1 | 2, o: { extraLive?: string; /** Devices his phone had added for him. */ added?: DeviceKey[]; /** Devices his phone had set up for Sam. */ kids?: DeviceKey[]; /** One more, which nothing speaks of yet: his, or `laterOf`'s. */ later?: DeviceKey; laterOf?: 'sam'; follows?: Record<string, string>; pub?: Record<string, string> } = {}) {
  const FAM = '27'.repeat(16);
  const sc = scenario(Object.fromEntries([...(o.added ?? []).map((key) => ({ key, owner: 'dad' as const })), ...(o.kids ?? []).map((key) => ({ key, owner: 'sam' as const })), ...(o.later ? [{ key: o.later, owner: o.laterOf ?? 'dad' as const }] : [])].map((x, i) => [`extra${i}`, x])));
  sc.standardFamily();
  for (const key of [...(o.added ?? []), ...(o.kids ?? [])]) sc.bindChild('dadPhone', key);
  const { dad, mum } = sc.fx.people;
  const dadPhone = sc.fx.devices.dadPhone;
  // `extraLive`: version 2 also lists another device of Dad's, which nothing removed (a second live phone, spec 02 §2).
  let chainEvents = sc.fx.recordEvents;
  if (o.extraLive !== undefined) {
    const v2 = JSON.parse(chainEvents[1]!.content) as { devices: Record<string, string[]> };
    v2.devices[dad.pubkey] = [...v2.devices[dad.pubkey]!, o.extraLive];
    chainEvents = [chainEvents[0]!, sc.fx.signAs('mum', { kind: 4464, created_at: chainEvents[1]!.created_at, tags: [], content: JSON.stringify(v2) })];
  }
  sc.fact('dadPhone', 'dad', 'family', { type: 'family', item: FAM, op: 'create', set: { record: sc.fx.recordEvents[0] } });
  sc.fact('dadPhone', 'dad', 'private', { type: 'entry', item: entryItem(1), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'dad private' } });
  sc.batch('dadPhone');
  sc.fact('dadPhone', 'dad', 'family', { type: 'entry', item: entryItem(2), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'dad family, after the batch' } });
  const rowOf = (ev: VerifiedEvent) => {
    const t = readFactTags(ev);
    return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored: true, storedAt: 0 };
  };
  const oldStore = memoryStore();
  const metaKey = insecureSeededRng('dad-meta-key').bytes(32);
  const sealer = createMetaVault(metaKey, insecureSeededRng('dad-meta-nonce'));
  // spec 04 §3: a guardian holds the root of their own vault and of each child's.
  const lockRng = insecureSeededRng('dad-lock');
  const locks = [sc.fx.vaults.dad, sc.fx.vaults.sam, sc.fx.vaults.ada].map((v) => buildRootLock({ device: dadPhone, recipient: dad.pubkey, vaultId: v.vaultId, root: v.root, rng: lockRng, clock: w.clock }));
  await oldStore.commit({
    events: { put: [...sc.events.filter((e) => e.pubkey === dadPhone.pubkey).map(rowOf), ...locks.map((l) => ({ ...rowOf(l), authored: false }))] },
    meta: {
      [META.anchor]: sealer.seal(META.anchor, mum.pubkey),
      [META.familyId]: sealer.seal(META.familyId, sc.fx.familyId),
      [META.records]: sealer.seal(META.records, JSON.stringify(chainEvents.slice(0, chain).map(wireJson))),
      [META.metaLock]: buildMetaLock({ device: dadPhone, person: dad.pubkey, key: metaKey, rng: insecureSeededRng('dad-meta-lock') }),
      // Private calendar reader keys (spec 09 B.8), sealed under the same meta key; `pub` is the publisher's record, which a re-key leaves behind.
      ...Object.fromEntries(Object.entries(o.follows ?? {}).map(([id, v]) => [`pcal-follow:${id}`, sealer.seal(`pcal-follow:${id}`, v)])),
      ...Object.fromEntries(Object.entries(o.pub ?? {}).map(([id, v]) => [`pcal-pub:${id}`, sealer.seal(`pcal-pub:${id}`, v)])),
    },
  });
  w.stores.set(dadPhone.pubkey, oldStore);
  const old = await w.db.addProfile({ id: 'd'.repeat(32), person: dad.pubkey, device: dadPhone.pubkey, role: 'guardian', name: 'Dad', colour: 'green', lock: 'pin', lockRequired: false, setup: null, familyId: sc.fx.familyId, anchor: mum.pubkey, createdAt: 1 });
  w.pins.set(old.id, PIN);
  const dadSigner = fakeSigner({ key: dad.key, clock: w.clock });
  let paired: Awaited<ReturnType<typeof dadSigner.pair>> | null = null;
  const ports = (o: Partial<RekeyPorts> = {}) =>
    rekeyPorts(w, {
      pairSigner: async ({ client, onUri }) => {
        onUri(`nostrconnect://${client.pubkey}`);
        paired = await dadSigner.pair({ clientPubkey: client.pubkey, perms: ['sign_event:4461', 'sign_event:4464', 'sign_event:4469', 'nip44_encrypt', 'nip44_decrypt'] });
        return { signer: paired, bunkerUri: 'bunker://' + 'ef'.repeat(32) };
      },
      reconnectSigner: async () => paired!,
      ...o,
    });
  return { sc, dad, mum, dadPhone, old, oldStore, held: await inventory(oldStore), dadSigner, ports };
}

describe('a guardian who is not the managing one (spec 05 §4 meta lock, 15 §4)', () => {
  it('keeps the whole record chain through the meta lock, though the `family` facts the profile holds carry only the first version', async () => {
    const w = familyWorld();
    const d = await lockedDad(w, 2);
    const p = d.ports();
    const r = ok(await rekeyProfile(d.old, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    const fresh = r.profile;
    expect(fresh).toMatchObject({ role: 'guardian', person: d.dad.pubkey, anchor: d.mum.pubkey });
    expect(r.unescrowed).toEqual([]); // not the managing guardian: it keeps no child keys
    const s = await w.open(w.tab().runtime, fresh);
    try {
      const snap = s.snapshot()!;
      // Both versions, though the only `family` fact in the database carries version 1: the second came from the meta lock.
      expect(snap.records.map((x) => x.eventId)).toEqual(d.sc.fx.recordEvents.map((e) => e.id));
      // ...so his old device is listed, closed with a batch, and removed by his identity; the new one is bound.
      expect(snap.ledger.devices.get(d.dadPhone.pubkey)).toMatchObject({ person: d.dad.pubkey, by: 'identity' });
      expect(snap.ledger.devices.get(fresh.device)).toMatchObject({ person: d.dad.pubkey, selfBound: true });
      expect(snap.model.items.has(itemKey(d.dad.pubkey, entryItem(2), 'entry'))).toBe(true);
      // He is not the managing guardian: he signs no record version. His new device is listed when the managing guardian's profile takes it (list-device.ts).
      expect(snap.records.at(-1)!.devices[d.dad.pubkey]).toEqual([d.dadPhone.pubkey]);
    } finally {
      await s.close();
    }
    expect(subset(d.held.events, (await inventory(w.store(fresh))).events)).toBe(true);
    // The signer's decryptions: the allow-always check, the meta lock, and three for each of his three root locks (05 §6).
    expect(d.dadSigner.count('nip44_decrypt')).toBe(12); // one more than the restore's: the meta lock is opened again to read the old profile's record chain (spec 15 §4)
    expect(await w.db.profile(d.old.id)).toBeNull();
  });

  describe('private calendar read keys (spec 09 B.8)', () => {
    const F1 = 'a1'.repeat(16), F2 = 'b2'.repeat(16);
    const V1 = JSON.stringify({ v: 1, keys: { '1': 'c3'.repeat(32) } }), V2 = JSON.stringify({ v: 1, keys: { '1': 'd4'.repeat(32), '2': 'e5'.repeat(32) } });
    const seed = { follows: { [F1]: V1, [F2]: V2 }, pub: { [F1]: JSON.stringify({ v: 1, d: {} }) } };

    it('carries every pcal-follow value into the new profile, opened, with the signer asked no more than before, and leaves pcal-pub behind', async () => {
      const w = familyWorld();
      const d = await lockedDad(w, 2, seed);
      const p = d.ports();
      const r = ok(await rekeyProfile(d.old, p, opts(p.uris)));
      expect(w.errors).toEqual([]);
      const s = await w.open(w.tab().runtime, r.profile);
      try {
        expect(await s.fathom().privateCalendarKeys(F1)).toBe(V1);
        expect(await s.fathom().privateCalendarKeys(F2)).toBe(V2);
        expect(await s.fathom().privateCalendarKeys('f6'.repeat(16))).toBeNull();
      } finally {
        await s.close();
      }
      // Sealed in the new store under its own key (not the old one), and nothing else of the old meta came across by name.
      const fresh = w.store(r.profile);
      expect((await fresh.metaNames('pcal-follow:', 100)).names.sort()).toEqual([`pcal-follow:${F1}`, `pcal-follow:${F2}`]);
      expect((await fresh.metaNames('pcal-pub:', 100)).names).toEqual([]);
      expect((await fresh.meta(`pcal-follow:${F1}`))!.startsWith('m1:')).toBe(true);
      // The same decryptions as the run with no follows above: the one meta lock opening serves both.
      expect(d.dadSigner.count('nip44_decrypt')).toBe(12);
    });

    it('a re-key stopped after the keys were written and before the chain was recorded comes back without duplicating or losing them', async () => {
      const w = familyWorld();
      const d = await lockedDad(w, 2, seed);
      let fired = false;
      const crashing = d.ports({ checkpoint: (pt) => { if (pt === 'after-effect:pcal-keys' && !fired) { fired = true; throw new Error(`crash at ${pt}`); } } });
      expect(await rekeyProfile(d.old, crashing, opts(crashing.uris))).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
      expect(fired).toBe(true);
      // The keys are already in the new profile's store, and the chain's versions are not yet recorded.
      const mid = rekeyOf((await findRekey(w.db, d.old.id))!)!;
      expect(mid.recordVersions).toBeUndefined();
      const newDevice = (await w.db.profiles()).find((x) => x.id !== d.old.id && x.person === d.dad.pubkey)!.device;
      expect((await w.store({ device: newDevice }).metaNames('pcal-follow:', 100)).names).toHaveLength(2);

      w.errors.length = 0; // the crash above is the one the run reported
      const again = d.ports();
      const r = ok(await rekeyProfile(d.old, again, opts(again.uris)));
      expect(w.errors).toEqual([]);
      const s = await w.open(w.tab().runtime, r.profile);
      try {
        expect(await s.fathom().privateCalendarKeys(F1)).toBe(V1);
        expect(await s.fathom().privateCalendarKeys(F2)).toBe(V2);
        expect(s.snapshot()!.records.map((x) => x.eventId)).toEqual(d.sc.fx.recordEvents.map((e) => e.id));
      } finally {
        await s.close();
      }
      expect((await w.store(r.profile).metaNames('pcal-follow:', 100)).names).toHaveLength(2);
    });

    it('a value that does not open under the old key is left behind, and the re-key still finishes', async () => {
      const w = familyWorld();
      const d = await lockedDad(w, 2, { follows: { [F1]: V1 } });
      await d.oldStore.commit({ meta: { [`pcal-follow:${F2}`]: 'not sealed' } });
      const p = d.ports();
      const r = ok(await rekeyProfile(d.old, p, opts(p.uris)));
      const s = await w.open(w.tab().runtime, r.profile);
      try {
        expect(await s.fathom().privateCalendarKeys(F1)).toBe(V1);
        expect(await s.fathom().privateCalendarKeys(F2)).toBeNull();
      } finally {
        await s.close();
      }
    });
  });

  it('a chain whose newest version does not list the old device still removes it by identity: recovery removes the key it replaces, listed or not (spec 02 §2)', async () => {
    const w = familyWorld();
    const d = await lockedDad(w, 1); // the sealed chain has version 1 only, which lists no device
    const p = d.ports();
    const r = ok(await rekeyProfile(d.old, p, opts(p.uris)));
    const s = await w.open(w.tab().runtime, r.profile);
    try {
      const snap = s.snapshot()!;
      expect(snap.records).toHaveLength(1);
      expect(snap.records[0]!.devices[d.dad.pubkey]).toBeUndefined();
      expect(snap.ledger.devices.get(d.dadPhone.pubkey)).toMatchObject({ person: d.dad.pubkey, by: 'identity' });
      const live = [...snap.ledger.devices.entries()].filter(([, b]) => b.person === d.dad.pubkey && b.by === null).map(([k]) => k);
      expect(live).toEqual([r.profile.device]);
    } finally {
      await s.close();
    }
    expect(await w.db.profile(d.old.id)).toBeNull();
  });
});

// ---- M2 Task 10 review fixes ----------------------------------------------------------------------------------------------------------------

describe('the record lists the new device and a second re-key removes the previous one (spec 02 §2 "Recovery also removes the key it replaces")', () => {
  it('a managing guardian\'s re-key signs a version that lists the new device and keeps the replaced key listed; a second re-key then removes the first new key, and nothing else stays bound', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const p = rekeyPorts(w);
    const r1 = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    const s1 = await w.open(w.tab().runtime, r1.profile);
    try {
      const rec = s1.snapshot()!.records.at(-1)!;
      expect(rec.devices[g0.person]).toEqual([g0.device, r1.profile.device]); // the replaced key stays listed, removed, for history (01 §3)
      expect(rec.version).toBe(3);
    } finally {
      await s1.close();
    }

    // The lock is forgotten again on the new profile.
    w.pins.set(r1.profile.id, PIN);
    const p2 = rekeyPorts(w);
    const r2 = ok(await rekeyProfile(r1.profile, p2, opts(p2.uris)));
    expect(w.errors).toEqual([]);
    const s2 = await w.open(w.tab().runtime, r2.profile);
    try {
      const snap = s2.snapshot()!;
      expect(snap.ledger.devices.get(r1.profile.device)).toMatchObject({ person: g0.person, by: 'identity' });
      expect(snap.ledger.devices.get(g0.device)).toMatchObject({ person: g0.person, by: 'identity' });
      expect(snap.ledger.devices.get(r2.profile.device)).toMatchObject({ person: g0.person, selfBound: true, cut: null });
      // The first device was removed once, by the first re-key; the second re-key removed only the key it replaced.
      const removals = [...snap.ledger.facts.values()].filter((f) => f.content.type === 'device' && 'removal' in (f.content.set ?? {}));
      expect(removals).toHaveLength(2);
      const live = [...snap.ledger.devices.entries()].filter(([, b]) => b.person === g0.person && b.by === null).map(([k]) => k);
      expect(live).toEqual([r2.profile.device]);
      expect(snap.records.at(-1)!.devices[g0.person]).toEqual([g0.device, r1.profile.device, r2.profile.device]);
    } finally {
      await s2.close();
    }
  });

  // It asks about that device once the relays were read (spec 02 §2 "Another device", rekey-reads-relays.test.ts). Here none can be, and what would show that this device was removed itself can be there.
  it('where no relay can be read, says so first, then asks about another live device of the person that the record lists and says that this couldn\'t be checked; until that is answered nothing is stored, and the re-key can be cancelled', async () => {
    const w = familyWorld();
    // Its own phone had set it up, so it counts here; one more that isn't listed changes nothing.
    const other = newDeviceKey(insecureSeededRng('another live device')), d = await lockedDad(w, 2, { extraLive: other.pubkey, added: [other, newDeviceKey(insecureSeededRng('unlisted'))] });
    const p = d.ports();
    expect(await rekeyProfile(d.old, p, opts(p.uris))).toEqual({ ok: false, reason: 'relays', step: 'recovering', relays: [RELAY] });
    for (const more of [{ acceptUnread: [RELAY] }, { goneDevice: { device: other.pubkey } }]) expect(await rekeyProfile(d.old, p, { ...opts(p.uris), ...more })).toMatchObject({ ok: false, reason: 'own-device', step: 'recovering', device: other.pubkey, unread: [RELAY] });
    const row = (await findRekey(w.db, d.old.id))!;
    expect(await canCancelRekey(p, row.id)).toBe(true);
    expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
    expect(await inventory(d.oldStore)).toEqual(d.held);
  });

  it('goes on where other devices of the person count that the record doesn\'t list: the last eight added are named and the rest told by their number, before anything is signed, and all are removed with the replaced one', async () => {
    const w = familyWorld(), extra = Array.from({ length: 10 }, (_, i) => newDeviceKey(insecureSeededRng(`unlisted ${i}`))), ids = extra.map((k) => k.pubkey), d = await lockedDad(w, 2, { added: extra }), p = d.ports(), run = (more: object = {}) => rekeyProfile(d.old, p, { ...opts(p.uris), acceptUnread: [RELAY], ...more });
    const asks = await run(); if (asks.ok || asks.reason !== 'stay-removed') throw new Error(JSON.stringify(asks));
    expect(asks.added).toEqual(ids.slice(2).reverse().map((device) => ({ name: 'Device', device }))); expect(asks.more).toEqual([ids[1], ids[0]]); expect([asks.stay, asks.hidden]).toEqual([[], 0]);
    expect(await canCancelRekey(p, (await findRekey(w.db, d.old.id))!.id)).toBe(true);
    expect(await run({ acceptStay: { devices: ids.slice(1), hidden: 0 } })).toMatchObject({ reason: 'stay-removed', added: asks.added });
    const r = ok(await run({ acceptStay: { devices: ids, hidden: 0 } })), s = await w.open(w.tab().runtime, r.profile), { ledger } = s.snapshot()!;
    expect(ids.map((k) => ledger.devices.get(k)?.by)).toEqual(ids.map(() => 'identity')); expect(ledger.devices.get(d.old.device)?.by).toBe('identity'); expect(ledger.devices.get(r.profile.device)).toMatchObject({ cut: null }); await s.close();
  });

  it('once their number was told, one more that turns up before the recovery is through goes with them, and nothing more is asked', async () => {
    const w = familyWorld(), extra = Array.from({ length: 9 }, (_, i) => newDeviceKey(insecureSeededRng(`unlisted ${i}`))), later = newDeviceKey(insecureSeededRng('unlisted, later')), d = await lockedDad(w, 2, { added: extra, later }), ids = extra.map((k) => k.pubkey); let refuses = true;
    const p = d.ports(), pair = p.pairSigner, run = (more: object = {}) => rekeyProfile(d.old, { ...p, pairSigner: async (o) => { const made = await pair(o), sign = made.signer.signEvent.bind(made.signer); return { ...made, signer: Object.assign(made.signer, { signEvent: async (t: Parameters<typeof sign>[0]) => { if (refuses) throw Object.assign(new Error('rejected'), { name: 'SignerRejected' }); return sign(t); } }) }; } }, { ...opts(p.uris), acceptUnread: [RELAY], ...more });
    expect(await run()).toMatchObject({ reason: 'stay-removed', more: [ids[0]] }); expect(await run({ acceptStay: { devices: ids, hidden: 0 } })).toMatchObject({ reason: 'refused', detail: 'signer-refused' });
    const said = d.sc.bindChild('dadPhone', later), tags = readFactTags(said)!, row = (await findRekey(w.db, d.old.id))!; refuses = false;
    await w.stores.get(row.device)!.commit({ events: { put: [{ id: said.id, wire: wireJson(said), kind: said.kind, author: said.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: 0 }] } });
    const r = ok(await run()), s = await w.open(w.tab().runtime, r.profile), { ledger } = s.snapshot()!; expect([...ids, later.pubkey].map((k) => ledger.devices.get(k)?.by)).toEqual([...ids, later].map(() => 'identity')); await s.close();
  });

  it('names the last eight of the children\'s devices that the family never confirmed and tells the number of the rest, before anything is signed; one more that turns up after that goes with them', async () => {
    const w = familyWorld(), kids = Array.from({ length: 10 }, (_, i) => newDeviceKey(insecureSeededRng(`a child's, unconfirmed ${i}`))), later = newDeviceKey(insecureSeededRng('a child\'s, later')), ids = kids.map((k) => k.pubkey), d = await lockedDad(w, 2, { kids, later, laterOf: 'sam' }), p = d.ports(), pair = p.pairSigner; let refuses = true;
    const run = (more: object = {}) => rekeyProfile(d.old, { ...p, pairSigner: async (o) => { const made = await pair(o), sign = made.signer.signEvent.bind(made.signer); return { ...made, signer: Object.assign(made.signer, { signEvent: async (t: Parameters<typeof sign>[0]) => { if (refuses) throw Object.assign(new Error('rejected'), { name: 'SignerRejected' }); return sign(t); } }) }; } }, { ...opts(p.uris), acceptUnread: [RELAY], ...more });
    const asks = await run(); if (asks.ok || asks.reason !== 'stay-removed') throw new Error(JSON.stringify(asks));
    expect(asks.kids?.named.map((k) => k.device)).toEqual(ids.slice(2).reverse()); expect(asks.kids?.named[0]).toMatchObject({ child: 'Sam' }); expect(asks.kids?.more).toEqual([ids[1], ids[0]]); expect([asks.added, asks.stay, asks.hidden]).toEqual([undefined, [], 0]);
    expect(await canCancelRekey(p, (await findRekey(w.db, d.old.id))!.id)).toBe(true);
    expect(await run({ acceptStay: { devices: ids.slice(1), hidden: 0 } })).toMatchObject({ reason: 'stay-removed', kids: asks.kids }); // one of the rest isn't answered for
    expect(await run({ acceptStay: { devices: ids, hidden: 0 } })).toMatchObject({ reason: 'refused', detail: 'signer-refused' });
    const said = d.sc.bindChild('dadPhone', later), tags = readFactTags(said)!, row = (await findRekey(w.db, d.old.id))!; refuses = false;
    await w.stores.get(row.device)!.commit({ events: { put: [{ id: said.id, wire: wireJson(said), kind: said.kind, author: said.pubkey, v: tags.tierId, c: tags.counter, authored: false, storedAt: 0 }] } });
    const r = ok(await run()), s = await w.open(w.tab().runtime, r.profile), { ledger } = s.snapshot()!; expect([...ids, later.pubkey].map((k) => ledger.devices.get(k)?.by)).toEqual([...ids, later].map(() => 'identity')); await s.close();
  });

  it('goes on where the record lists another device that is bound to nobody here: it is named, and removed by the identity along with the replaced one', async () => {
    const w = familyWorld(), other = 'ab'.repeat(32), d = await lockedDad(w, 2, { extraLive: other }), p = d.ports(), asks = await rekeyProfile(d.old, p, { ...opts(p.uris), acceptUnread: [RELAY] });
    expect(asks).toEqual({ ok: false, reason: 'stay-removed', step: 'recovering', stay: [], hidden: 0, added: [{ name: '', device: other }] });
    const r = ok(await rekeyProfile(d.old, p, { ...opts(p.uris), acceptStay: { devices: [other], hidden: 0 } })), s = await w.open(w.tab().runtime, r.profile), { ledger } = s.snapshot()!;
    expect(ledger.identityCuts(other, d.old.person)).toEqual(['0']); expect(ledger.devices.get(d.old.device)?.by).toBe('identity'); expect(ledger.devices.get(r.profile.device)).toMatchObject({ cut: null }); await s.close();
  });

  it('a member\'s new device that the record does not list is listed by the managing guardian\'s profile after the person confirms in Fathom (list-device); a decline asks no more in the session', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    let crashed = false;
    const p = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === 'after-recovered' && !crashed) {
          crashed = true;
          throw new Error('crash');
        }
      },
    });
    await rekeyProfile(g0, p, opts(p.uris));
    w.errors.length = 0;
    const row = (await findRekey(w.db, g0.id))!;
    // Recovery stored the new device; the record does not list it yet.
    let s = await w.open(w.tab().runtime, row);
    expect(s.snapshot()!.records.at(-1)!.devices[g0.person]).toEqual([g0.device]);
    const asked: unknown[] = [];
    let answer = false;
    const ports = { clock: w.clock, confirm: async (req: unknown) => (asked.push(req), answer), onError: (e: unknown) => w.errors.push(e) };
    s.wantListDevices(ports);
    await s.settled();
    expect(asked).toEqual([{ kind: 'list-device', name: g0.name, person: g0.person, device: row.device }]);
    expect(s.snapshot()!.records.at(-1)!.devices[g0.person]).toEqual([g0.device]);
    // Declined: not asked again however often the scheduler runs.
    s.retry();
    await s.settled();
    expect(asked).toHaveLength(1);
    await s.close();

    // A new session asks again, and on a yes one version lists the device.
    answer = true;
    s = await w.open(w.tab().runtime, row);
    s.wantListDevices(ports);
    await s.settled();
    expect(asked).toHaveLength(2);
    expect(s.snapshot()!.records.at(-1)!.devices[g0.person]).toEqual([g0.device, row.device]);
    // The version after it gives the vault its new root, by itself (04 §6).
    expect(s.snapshot()!.records.filter((r) => (r.devices[g0.person] ?? []).includes(row.device)).map((r) => r.version)[0]).toBe(3);
    // Nothing is left to ask about.
    s.retry();
    await s.settled();
    expect(asked).toHaveLength(2);
    expect(w.errors).toEqual([]);
    await s.close();

    // The re-key goes on from where it stopped and finishes, with the record as it is.
    const p2 = rekeyPorts(w);
    ok(await rekeyProfile(g0, p2, opts(p2.uris)));
    expect(w.errors).toEqual([]);
  });
});

describe('an unfinished add-a-child that already reached the record (spec 01 §5 step 3, 15 §4)', () => {
  it('keeps the guardian\'s own lock to the child\'s vault from before the record lists it, so a forgotten lock then loses no root', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    let fired = false;
    w.control.checkpoint = (pt) => {
      if (pt === 'after-persist:add-child:recorded' && !fired) {
        fired = true;
        throw new Error('crash');
      }
    };
    await startAdd(w, s, 'sam', { ...SAM, profile: undefined });
    await until(() => fired, 'the crash point');
    await s.settled();
    w.errors.length = 0;
    w.control.checkpoint = null;
    const samP = w.persona('sam').key.pubkey;
    const vault = s.snapshot()!.records.at(-1)!.vaults.find((v) => v.pubkey === samP)!; // the record lists the vault; core's locks are not stored yet
    expect(vault).toBeDefined();
    await s.close();
    w.pins.set(g0.id, PIN); // the lock is forgotten

    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    // The root of the child's vault is in the new KeyStore, though nothing but the guardian's own lock carried it.
    expect([...w.innerOf(r.profile.id).names].filter((n) => n.startsWith(`root:${vault.vaultId}`))).toHaveLength(1);
  });

  it('stops with `missing-root` and keeps the old profile when a root the record says the person holds is not in the new KeyStore; its message is in the copy, so the next try finishes', async () => {
    const w = familyWorld();
    const { g0, held } = await forgotten(w);
    let dropped = false;
    const p = rekeyPorts(w, {
      checkpoint: async (pt) => {
        if (pt === 'after-restore-call' && !dropped) {
          dropped = true;
          const fresh = (await findRekey(w.db, g0.id))!;
          const inner = w.innerOf(fresh.id);
          for (const n of [...inner.names].filter((x) => x.startsWith('root:'))) await inner.delete(n);
        }
      },
    });
    expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'refused', step: 'recovering', detail: 'missing-root' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
    expect(await inventory(w.store(g0))).toEqual(held);
    expect(w.count(w.guardianSigner, 'sign_event', 4469)).toBe(0);
    ok(await rekeyProfile(g0, p, opts(p.uris)));
  });

  it('stops when a barrier row of either key space did not arrive', async () => {
    for (const type of ['event', 'blob'] as const) {
      const w = familyWorld();
      await forgotten(w);
      const g0 = (await w.db.profiles())[0]!;
      // An erased entry leaves an event barrier row, and an erased photo a blob barrier row, each in its own key space (05 §7).
      await w.store(g0).commit({
        deleted: {
          put: [
            { id: 'dd'.repeat(32), type: 'event', author: g0.device, c: 500, l: null, cause: null, at: 1 },
            { id: 'ee'.repeat(32), type: 'blob', author: null, c: null, l: null, cause: null, at: 1 },
          ],
        },
      });
      const held = await inventory(w.store(g0));
      let dropped = false;
      const p = rekeyPorts(w, {
        checkpoint: async (pt) => {
          if (pt === 'after-restore-call' && !dropped) {
            dropped = true;
            const st = w.store((await findRekey(w.db, g0.id))!);
            const row = (await st.deletedRows()).find((d) => d.type === type);
            if (!row) throw new Error(`no ${type} barrier row`);
            await st.commit({ deleted: { del: [{ type, id: row.id }] } });
          }
        },
      });
      const r = await rekeyProfile(g0, p, opts(p.uris));
      expect(r).toMatchObject({ ok: false, reason: 'refused', step: 'importing' });
      expect((r as { detail: string }).detail).toMatch(/incomplete-import: 0 events, 0 blobs, 1 barrier rows/);
      expect(await inventory(w.store(g0))).toEqual(held);
    }
  });
});

describe('the old profile during a re-key, locks and carried settings (spec 15 §4)', () => {
  it('`rekeyUnderWay` is true for the old profile while a re-key of it is unfinished, and false once it is cancelled', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    expect(await rekeyUnderWay(w.db, g0)).toBe(false);
    let fired = false;
    const p = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === 'after-persist:importing' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await rekeyProfile(g0, p, opts(p.uris));
    expect(await rekeyUnderWay(w.db, g0)).toBe(true);
    const row = (await findRekey(w.db, g0.id))!;
    expect(await rekeyUnderWay(w.db, row)).toBe(false); // the new row is not the old profile
    expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
    expect(await rekeyUnderWay(w.db, g0)).toBe(false);
  });

  it('two calls at once start one re-key, not two (the old lock is taken before a re-key under way is looked for)', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const a = rekeyPorts(w);
    const b = rekeyPorts(w);
    const results = await Promise.all([rekeyProfile(g0, a, opts(a.uris)), rekeyProfile(g0, b, opts(b.uris))]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, reason: 'open-elsewhere' });
    expect((await w.db.profiles()).filter((x) => x.person === g0.person)).toHaveLength(1);
  });

  it('a cancel takes the old profile\'s lock too: while a run holds it, nothing is destroyed under the run', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    let fired = false;
    const p = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === 'after-persist:importing' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    await rekeyProfile(g0, p, opts(p.uris));
    const row = (await findRekey(w.db, g0.id))!;
    const held = await w.locks.tryHold(writerLockName(g0.device));
    expect(await cancelRekey(p, row.id)).toEqual({ ok: false, reason: 'open-elsewhere' });
    expect(await w.db.profile(row.id)).not.toBeNull();
    held!.release();
    expect(await cancelRekey(p, row.id)).toMatchObject({ ok: true });
  });

  it('carries over whom the person has still to tell that a restore removed their device', async () => {
    const w = familyWorld(), { g0 } = await forgotten(w), device = 'ab'.repeat(32); await w.db.putSetting(restoreTellKey(g0.id), JSON.stringify([device]));
    const p = rekeyPorts(w), r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(JSON.parse((await w.db.setting(restoreTellKey(r.profile.id)))!)).toEqual([device]); expect(await w.db.setting(restoreTellKey(g0.id))).toBeNull();
  });

  it('carries the followed communities without their read times, and not their cache, so the first Calendar open reads', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    const follow = { publisher: 'a'.repeat(64), identifier: 'club', relays: ['wss://r.example'], title: 'Club', on: true, followedAt: 1790000000, readAt: 1790000500, failed: true };
    await w.db.putSetting(communitiesKey(g0.id), JSON.stringify({ v: 1, follows: [follow], copies: [] }));
    await w.db.putSetting(communityCacheKey(g0.id), JSON.stringify({ v: 1, follows: {} }));
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(JSON.parse((await w.db.setting(communitiesKey(r.profile.id)))!)).toEqual({ v: 1, follows: [{ ...follow, readAt: null, failed: false }], copies: [] });
    expect(await w.db.setting(communityCacheKey(r.profile.id))).toBeNull();
    expect(await w.db.setting(communitiesKey(g0.id))).toBeNull();
    expect(withoutReadTimes('not json')).toBe('not json');
  });

  it('carries the export settings to the new profile id, drops the old ones, and says the unsent drafts are lost', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    await w.db.putSetting(lastExportKey(g0.id), '1790000000');
    await w.db.putSetting(notificationPreferencesKey(g0.id), '{"v":1,"enabled":true,"defaultLeadMinutes":15}');
    await w.db.putSetting(notificationDeliveredKey(g0.id), JSON.stringify({ ['a'.repeat(64)]: 1790000000 }));
    await w.db.putSetting(reminderOffKey(g0.id), '1');
    await w.db.putSetting(reminderDismissedKey(g0.id), '1790000100');
    await w.store(g0).putDraft({ id: 'draft-1', iv: Uint8Array.of(1, 2, 3), data: Uint8Array.of(9, 9, 9), updatedAt: 1 });
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(r.draftsLost).toBe(true);
    expect(await w.db.setting(lastExportKey(r.profile.id))).toBe('1790000000');
    expect(await w.db.setting(notificationPreferencesKey(r.profile.id))).toBe('{"v":1,"enabled":true,"defaultLeadMinutes":15}');
    expect(await w.db.setting(notificationDeliveredKey(r.profile.id))).toBe(JSON.stringify({ ['a'.repeat(64)]: 1790000000 }));
    expect(await w.db.setting(reminderOffKey(r.profile.id))).toBe('1');
    expect(await w.db.setting(reminderDismissedKey(r.profile.id))).toBe('1790000100');
    for (const key of [notificationPreferencesKey, notificationDeliveredKey, lastExportKey, reminderOffKey, reminderDismissedKey]) expect(await w.db.setting(key(g0.id))).toBeNull();
    expect((await w.store(r.profile).drafts())).toEqual([]);

    // No drafts: nothing to say.
    const w2 = familyWorld();
    const f2 = await forgotten(w2);
    const p2 = rekeyPorts(w2);
    expect(ok(await rekeyProfile(f2.g0, p2, opts(p2.uris))).draftsLost).toBe(false);
  });

  it('does not end another profile\'s running replay, and `escrowChildProfile` will not keep a key made for a profile that has none', async () => {
    const w = familyWorld();
    const { g0, sam, ada } = await guardianWithChildren(w);
    const other = 'f'.repeat(32);
    const running = JSON.stringify({ state: 'running', source: other, events: 3, blobs: 0 });
    await w.db.putSetting(replayKey(ada.id), running);
    const p = rekeyPorts(w, { askChildPin: async () => PIN, chooseLock: async () => ({ secret: PIN, kind: 'pin' }) });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(await w.db.setting(replayKey(ada.id))).toBe(running); // left to its own source
    expect(await replayState(w.db, sam.id)).toMatchObject({ state: 'done', source: r.profile.id });
    const gks = w.keyStoreFor(r.profile.id);
    expect(await gks.unlockPin(PIN)).toBe(true);
    // A child whose own key is gone: grace mode would make a fresh one; the check says it is lost.
    const lost = rekeyPorts(w, { lost: new Set([sam.id]) });
    expect(await escrowChildProfile(lost, gks, sam.id, null)).toBe('key-lost');
    const fresh = { ...lost, keyStoreFor: (id: string) => Object.assign(lost.keyStoreFor(id), { keyState: async () => 'new' as const }) };
    expect(await escrowChildProfile(fresh, gks, ada.id, null)).toBe('key-lost');
  });
});


// ---- family flows under way survive a re-key (spec 15 §3 "Family flows under way", 01 §5 step 3; M2 final review F1) ----------------------------------

describe('an add-a-child or child profile that is half done when the lock is forgotten (spec 15 §3 "Family flows under way")', () => {
  const crashing = async (w: FamilyWorld, input: AddChildInput, point: string) => {
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    let fired = false;
    w.control.checkpoint = (pt) => {
      if (pt === point && !fired) {
        fired = true;
        throw new Error('crash');
      }
    };
    await startAdd(w, s, 'sam', input);
    await until(() => fired, `the crash point ${point}`);
    await s.settled();
    w.errors.length = 0;
    w.control.checkpoint = null;
    await s.close();
    w.pins.set(g0.id, PIN); // the lock is forgotten
    return g0;
  };
  const withLock = (w: FamilyWorld) => rekeyPorts(w, { chooseLock: async () => ({ secret: PIN, kind: 'pin' }) });
  const noProfile = { ...SAM, profile: undefined };

  /** How the ledger binds a device, as seen from a guardian profile's open session. */
  async function bindingOf(w: FamilyWorld, row: ProfileRow, device: string) {
    const s = await w.open(w.main.runtime, row, { pin: PIN });
    try {
      return s.snapshot()!.ledger.devices.get(device);
    } finally {
      await s.close();
    }
  }

  /** Everything a finished add-a-child leaves for Sam, as seen from the new guardian profile's open session. */
  async function expectSetUp(w: FamilyWorld, fresh: ProfileRow, o: { profile: boolean }) {
    const samP = w.persona('sam').key.pubkey;
    const s = await w.open(w.main.runtime, fresh, { pin: PIN });
    try {
      // The new sign-in gives every vault one new root by itself (04 §6), once the record lists this device.
      await until(async () => { await w.clock.advance(30_000); return rootsOwed(s.snapshot()!, fresh.person, fresh.device) === null && (await s.withHost((h) => readDeviceRemoval(h.keyStore))) === null; }, 'the new roots');
      const snap = s.snapshot()!;
      const rec = snap.records.at(-1)!;
      const vault = rec.vaults.find((v) => v.pubkey === samP)!;
      expect(vault, 'the record lists the child\'s vault').toBeDefined();
      // The child's `vault.config` (written by the guardian's device) is there.
      expect(snap.model.items.has(itemKey(samP, vault.vaultId, 'vault.config'))).toBe(true);
      // core's root locks: to the guardian's identity and to the child's own (spec 04 §3, 05 §9).
      const tagged = (wire: string): string | undefined => (JSON.parse(wire) as { tags: string[][] }).tags.find((t) => t[0] === 'p')?.[1];
      const locks = (await w.store(fresh).events()).filter((e) => e.kind === 1059);
      // One for the first root and one for the new one: a crash on the way never makes another.
      expect(locks.filter((l) => tagged(l.wire) === samP)).toHaveLength(2);
      expect(locks.filter((l) => tagged(l.wire) === fresh.person).length).toBeGreaterThanOrEqual(2);
      expect([...w.innerOf(fresh.id).names].filter((n) => n.startsWith(`root:${vault.vaultId}`))).toHaveLength(2);
      expect(rec.devices[samP] ?? []).toHaveLength(o.profile ? 1 : 0);
      if (o.profile) {
        // The child's device fact is saved and the device is bound.
        expect(snap.ledger.devices.get(rec.devices[samP]![0]!)).toMatchObject({ person: samP });
      }
      expect(await readAddChild(await s.withHost(async (h) => h.keyStore))).toBeNull();
      return { vault, rec };
    } finally {
      await s.close();
    }
  }

  it('crash at `recorded`, no profile: the re-key rebuilds the child\'s root locks, `vault.config` and listing from the record and the roots; nothing is left half done', async () => {
    const w = familyWorld();
    const g0 = await crashing(w, noProfile, 'after-persist:add-child:recorded');
    // The plain setting names the flow, with ids and no names.
    const flows = (await readFamilyMaking(w.db, g0.id))!;
    expect(flows).toHaveLength(1);
    expect(flows[0]).toMatchObject({ kind: 'add-child', step: 'recorded', profile: null, alone: false });
    expect(JSON.stringify(flows)).not.toContain('Sam');
    const p = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.family).toEqual({ resumed: 1, undone: 0 });
    await expectSetUp(w, r.profile, { profile: false });
    // Both settings are gone: the new profile has nothing under way, and the old one's is deleted with its row.
    expect(await w.db.setting(familyMakingKey(r.profile.id))).toBeNull();
    expect(await w.db.setting(familyMakingKey(g0.id))).toBeNull();
    expect(r.profile.role).toBe('guardian');
  });

  it('crash at `recorded`, with a profile: the child profile is made after the re-key, from the record and the key kept again; it ends fully set up', async () => {
    const w = familyWorld();
    const g0 = await crashing(w, SAM, 'after-persist:add-child:recorded');
    const p = withLock(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.family).toEqual({ resumed: 1, undone: 0 });
    // The child profile is a flow of the new profile now, with its key kept in the new guardian's KeyStore and its progress sealed there.
    const flows = (await readFamilyMaking(w.db, r.profile.id))!;
    expect(flows).toHaveLength(1);
    expect(flows[0]).toMatchObject({ kind: 'child-profile', alone: true });
    const childId = flows[0]!.profile!;
    expect(await w.innerOf(r.profile.id).get(childProfileKeyName(childId))).not.toBeNull();
    // The session that follows (the screens register the flow from the setting, family-host.svelte.ts) makes the row, the epoch keys and the replay.
    const s = await w.open(w.main.runtime, r.profile, { pin: PIN });
    expect(await s.withHost((h) => readChildProfileProgress(h.keyStore, childId))).toMatchObject({ state: 'listed', child: w.persona('sam').key.pubkey });
    s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, childId, signal));
    await until(async () => (await w.db.profile(childId)) !== null && (await s.withHost((h) => readChildProfileProgress(h.keyStore, childId))) === null, 'the child profile is made');
    await s.settled();
    const row = (await w.db.profile(childId))!;
    expect(row).toMatchObject({ role: 'child', name: 'Sam', person: w.persona('sam').key.pubkey });
    expect(await readFamilyMaking(w.db, r.profile.id)).toEqual([]);
    await s.close();
    // The child's profile reads the family: its record and its own vault's items.
    const cs = await w.open(w.tab().runtime, row);
    expect(cs.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    expect(w.errors).toEqual([]);
    await cs.close();
    await expectSetUp(w, r.profile, { profile: true });
  });

  it('crash after the child profile\'s row (`rowed`): the row is kept, its key is kept again, and the unfinished replay and family are done after the re-key', async () => {
    const w = familyWorld();
    const g0 = await crashing(w, SAM, 'after-persist:child-profile:rowed');
    const sam = (await w.db.profiles()).find((x) => x.role === 'child')!;
    expect(sam).toBeDefined();
    const p = withLock(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.unescrowed).toEqual([]);
    expect(r.family.undone).toBe(0);
    // Sam has no family yet: the child's own KeyStore has nothing to read the record with.
    expect(await w.innerOf(r.profile.id).get(childProfileKeyName(sam.id))).not.toBeNull();
    const flows = (await readFamilyMaking(w.db, r.profile.id))!;
    expect(flows).toHaveLength(1);
    expect(flows[0]).toMatchObject({ kind: 'child-profile', profile: sam.id, step: 'rowed', alone: true });
    const s = await w.open(w.main.runtime, r.profile, { pin: PIN });
    s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, sam.id, signal));
    await until(async () => (await s.withHost((h) => readChildProfileProgress(h.keyStore, sam.id))) === null, 'the child profile is finished');
    await s.settled();
    await s.close();
    const cs = await w.open(w.tab().runtime, (await w.db.profile(sam.id))!);
    expect(cs.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    await cs.close();
    await expectSetUp(w, r.profile, { profile: true });
    // The guardian can now reset and remove Sam, which a half-made profile could not be (`no-family-record`).
    const s2 = await w.open(w.main.runtime, r.profile, { pin: PIN });
    expect(await s2.withHost((h) => resetChildPin(w.familyPorts, h.keyStore, sam.id, null))).toEqual({ ok: true });
    await s2.close();
  });

  it('crash at add-child `saved` with a profile: the child device (bound by the old key) is kept, not removed by the recovery, and the profile ends on it', async () => {
    const w = familyWorld();
    const g0 = await crashing(w, SAM, 'after-persist:add-child:saved');
    const samP = w.persona('sam').key.pubkey;
    const dev = (await readFamilyMaking(w.db, g0.id))!.find((f) => f.kind === 'add-child')!.device!;
    expect(dev).toMatch(/^[0-9a-f]{64}$/);
    const p = withLock(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(await bindingOf(w, r.profile, dev)).toMatchObject({ person: samP, by: null });
    expect(r.cuts.map((x) => x.device)).not.toContain(dev);
    const flows = (await readFamilyMaking(w.db, r.profile.id))!;
    const childId = flows.find((f) => f.kind === 'child-profile')!.profile!;
    const s = await w.open(w.main.runtime, r.profile, { pin: PIN });
    s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, childId, signal));
    await until(async () => (await w.db.profile(childId)) !== null && (await s.withHost((h) => readChildProfileProgress(h.keyStore, childId))) === null, 'the child profile is made');
    await s.settled();
    await s.close();
    expect(await bindingOf(w, r.profile, dev)).toMatchObject({ person: samP, by: null });
    await expectSetUp(w, r.profile, { profile: true });
  });

  it('a record that lost the child while the add was under way: the profile the child has written in stays, marked, and the guardian can still remove it', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(GUARDIAN_ANSWERS);
    const s = await w.open(w.main.runtime, g0);
    const signal = new AbortController().signal;
    w.control.nextPersona = 'sam';
    await s.withHost((h) => beginAddChild(h, w.familyPorts, SAM));
    w.control.checkpoint = async (at) => { if (at === 'after-effect:child-profile:replayed') { w.control.checkpoint = null; throw Object.assign(new Error('stopped'), { name: 'AbortError' }); } };
    await s.withHost((h) => runAddChild(h, w.familyPorts, signal));
    const sam = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const c = await w.open(w.tab().runtime, sam);
    expect((await c.fathom().save(entry(sam.person, 5, 'by Sam', 'own'))).ok).toBe(true);
    await c.settled(); await c.close();
    await s.withHost((h) => receiveRecordHead(w, h, (r) => {
      const others = (l: unknown) => (l as { pubkey: string }[]).filter((x) => x.pubkey !== sam.person);
      return { ...r, children: others(r['children']), vaults: others(r['vaults']), devices: Object.fromEntries(Object.entries(r['devices'] as Record<string, unknown>).filter(([p]) => p !== sam.person)) };
    }));
    await s.settled(); await s.close();
    w.pins.set(g0.id, PIN);
    const p = withLock(w);
    const r = ok(await agreed((await w.db.profile(g0.id))!, p, opts(p.uris)));
    expect(r.family).toEqual({ resumed: 0, undone: 0, kept: 1 }); // counted once, though the add and the profile it was making were both noted
    const wrote = async () => (await (await w.familyPorts.openStore(sam.device)).events()).some((e) => e.authored && e.author === sam.device);
    expect(await wrote()).toBe(true);
    const t = await w.open(w.main.runtime, r.profile, { pin: PIN });
    expect(unlistedChildProfile(t.snapshot()!, (await w.db.profile(sam.id))!)).toBe(true);
    expect(await t.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: sam.id, label: 'x', platform: 'web' }))).toEqual({ ok: false, reason: 'not-a-child-profile' });
    expect(await t.withHost((h) => beginRemoveChildProfile(h, w.familyPorts, { profileId: sam.id }))).toEqual({ ok: true });
    expect(await t.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, signal))).toEqual({ status: 'done' });
    expect(w.confirms.at(-1)).toMatchObject({ kind: 'remove-child-profile', unlisted: true });
    expect(await w.db.profile(sam.id)).toBeNull();
    await t.close();
  });

  it.each(['after-effect:remove-child:destroyed', 'after-persist:child-profile:keyed', 'after-persist:child-profile:listed'])('a set-up-again that has deleted the old profile goes on after the re-key: the child gets one new profile (%s)', async (at) => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(GUARDIAN_ANSWERS);
    const s = await w.open(w.main.runtime, g0);
    const signal = new AbortController().signal;
    await addChild(w, s, 'sam', SAM);
    const sam = (await w.db.profiles()).find((p) => p.role === 'child')!;
    expect(await s.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: sam.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: true });
    w.control.checkpoint = async (point) => { if (point === at) { w.control.checkpoint = null; throw Object.assign(new Error('stopped'), { name: 'AbortError' }); } };
    await until(async () => { await s.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, signal)); return w.control.checkpoint === null; }, 'stopped');
    expect(await w.db.profile(sam.id)).toBeNull();
    await s.settled(); await s.close();
    w.pins.set(g0.id, PIN);
    const p = withLock(w);
    // Stopped before the old profile's device was removed, it is still one that this phone had set up and no longer holds.
    const old = (await w.db.profile(g0.id))!, r = ok(at === 'after-effect:remove-child:destroyed' ? await agreedKids(['Sam on the family tablet'], old, p, opts(p.uris)) : await rekeyProfile(old, p, opts(p.uris)));
    expect(r.family).toEqual({ resumed: 1, undone: 0 });
    const flows = (await readFamilyMaking(w.db, r.profile.id))!;
    expect(flows).toEqual([expect.objectContaining({ kind: 'child-profile', child: sam.person, alone: true })]);
    const t = await w.open(w.main.runtime, r.profile, { pin: PIN });
    const id = flows[0]!.profile!;
    await until(async () => (await t.withHost((h) => runChildProfile(h, w.familyPorts, id, signal))).status === 'done', 'the new profile is made');
    expect((await w.db.profiles()).filter((x) => x.person === sam.person).map((x) => x.id)).toEqual([id]);
    expect(await readFamilyMaking(w.db, r.profile.id)).toEqual([]);
    expect(w.errors).toEqual([]);
    await t.close();
  });

  it('what a given-up add left is not taken for the child\'s profile once the child has been added again: its PIN is not asked for and its key not kept', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(GUARDIAN_ANSWERS);
    const s = await w.open(w.main.runtime, g0);
    const signal = new AbortController().signal;
    w.control.nextPersona = 'sam';
    await s.withHost((h) => beginAddChild(h, w.familyPorts, SAM));
    w.control.checkpoint = async (at) => { if (at === 'after-effect:child-profile:replayed') { w.control.checkpoint = null; throw Object.assign(new Error('stopped'), { name: 'AbortError' }); } };
    await s.withHost((h) => runAddChild(h, w.familyPorts, signal));
    const left = (await w.db.profiles()).find((p) => p.role === 'child')!;
    const c = await w.open(w.tab().runtime, left);
    expect((await c.fathom().save(entry(left.person, 5, 'by Sam', 'own'))).ok).toBe(true);
    await c.settled(); await c.close();
    await s.withHost((h) => receiveRecordHead(w, h, (r) => {
      const others = (l: unknown) => (l as { pubkey: string }[]).filter((x) => x.pubkey !== left.person);
      return { ...r, children: others(r['children']), vaults: others(r['vaults']), devices: Object.fromEntries(Object.entries(r['devices'] as Record<string, unknown>).filter(([p]) => p !== left.person)) };
    }));
    expect(await s.withHost((h) => cancelAddChild(h, w.familyPorts))).toEqual({ ok: true });
    expect(await s.withHost((h) => resetChildPin(w.familyPorts, h.keyStore, left.id, { secret: PIN, kind: 'pin' }))).toEqual({ ok: true });
    await s.withHost((h) => beginAddChild(h, w.familyPorts, SAM));
    expect(await s.withHost((h) => runAddChild(h, w.familyPorts, signal))).toEqual({ status: 'done' });
    await s.settled(); await s.close();
    w.pins.set(g0.id, PIN);
    const asked: string[] = [];
    const p = rekeyPorts(w, { chooseLock: async () => ({ secret: PIN, kind: 'pin' }), askChildPin: async ({ child }) => { asked.push(child.id); return null; } });
    const r = ok(await agreed((await w.db.profile(g0.id))!, p, opts(p.uris)));
    expect(asked).toEqual([]);
    expect(r.unescrowed).toEqual([]);
  });

  it('a profile being made for a child who is already in the family, whose device the record has lost since: it stays, and can be set up again', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(GUARDIAN_ANSWERS);
    const s = await w.open(w.main.runtime, g0);
    const signal = new AbortController().signal;
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    const person = w.persona('sam').key.pubkey;
    const made = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: person, label: 'Tablet', platform: 'web' }));
    if (!made.ok) throw new Error(made.reason);
    w.control.checkpoint = async (at) => { if (at === 'after-effect:child-profile:replayed') { w.control.checkpoint = null; throw Object.assign(new Error('stopped'), { name: 'AbortError' }); } };
    await s.withHost((h) => runChildProfile(h, w.familyPorts, made.profileId, signal));
    const sam = (await w.db.profile(made.profileId))!;
    const c = await w.open(w.tab().runtime, sam);
    expect((await c.fathom().save(entry(person, 5, 'by Sam', 'own'))).ok).toBe(true);
    await c.settled(); await c.close();
    await s.withHost((h) => receiveRecordHead(w, h, (r) => ({ ...r, devices: Object.fromEntries(Object.entries(r['devices'] as Record<string, unknown>).filter(([p]) => p !== person)) })));
    await s.settled(); await s.close();
    w.pins.set(g0.id, PIN);
    const p = withLock(w);
    const r = ok(await agreed((await w.db.profile(g0.id))!, p, opts(p.uris)));
    expect(r.family).toEqual({ resumed: 0, undone: 0, kept: 1 });
    expect((await w.db.profile(sam.id))!.unlisted).not.toBe(true); // the family knows its device, so it is no leftover
    const t = await w.open(w.main.runtime, r.profile, { pin: PIN });
    expect(t.snapshot()!.records.at(-1)!.children.map((x) => x.name)).toEqual(['Sam']);
    // The family knows this device from its accepted `device` fact, so it is an ordinary profile: "Set up again" cuts the old device and makes the profile anew.
    expect(t.snapshot()!.ledger.devices.has(sam.device)).toBe(true);
    expect(unlistedChildProfile(t.snapshot()!, (await w.db.profile(sam.id))!)).toBe(false);
    expect(await t.withHost((h) => h.keyStore.get(childProfileKeyName(sam.id)))).not.toBeNull(); // its key was kept with it, as any child's
    expect(await t.withHost((h) => beginSetUpAgain(h, w.familyPorts, { profileId: sam.id, label: 'Tablet', platform: 'web' }))).toEqual({ ok: true });
    // The new roots that answer the old device's removal can be under way: then it waits for them and is tried again, as the app does.
    const first = await t.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, signal));
    if (first.status !== 'done') { expect(first).toEqual({ status: 'waiting', cause: 'working' }); await t.settled(); expect(await t.withHost((h) => runRemoveChildProfile(h, w.familyPorts, sam.id, signal))).toEqual({ status: 'done' }); }
    expect(t.snapshot()!.records.at(-1)!.vaults.map((v) => v.rootN)).toEqual([2, 2]);
    const now = (await w.db.profiles()).filter((x) => x.role === 'child');
    expect(now).toHaveLength(1); expect(now[0]!.id).not.toBe(sam.id); expect(now[0]!.person).toBe(person);
    expect(w.errors).toEqual([]);
    await t.close();
  });

  it('the rebuilt child device fact carries the child profile\'s label, not the guardian device\'s', async () => {
    const w = familyWorld();
    const g0 = await crashing(w, SAM, 'after-persist:add-child:recorded');
    const p = withLock(w);
    const r = ok(await rekeyProfile(g0, p, { ...opts(p.uris), deviceLabel: 'Guardian laptop' }));
    const s = await w.open(w.main.runtime, r.profile, { pin: PIN });
    try {
      const fact = [...s.snapshot()!.model.items.values()].find((i) => i.result.state?.fields['device'] !== undefined && i.result.state.fields['label'] === 'Sam');
      expect(fact, 'a device fact labelled Sam').toBeDefined();
    } finally {
      await s.close();
    }
  });

  it('crash before the record lists the child (`keyed`, with a profile): nothing reached the family, so the flow is undone and the child\'s KeyStore is burned', async () => {
    const w = familyWorld();
    const g0 = await crashing(w, SAM, 'after-persist:add-child:keyed');
    const flows = (await readFamilyMaking(w.db, g0.id))!;
    const childId = flows[0]!.profile!;
    expect(await w.innerOf(childId).get('device')).not.toBeNull(); // the child's KeyStore was made, with its device key
    expect(w.childKeys.has(childId)).toBe(true);
    const p = withLock(w);
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.family).toEqual({ resumed: 0, undone: 1 });
    const rec = (await w.open(w.main.runtime, r.profile, { pin: PIN }).then(async (s) => {
      const x = s.snapshot()!.records.at(-1)!;
      await s.close();
      return x;
    }))!;
    expect(rec.children).toHaveLength(0);
    expect(rec.vaults.filter((v) => v.pubkey === w.persona('sam').key.pubkey)).toHaveLength(0);
    expect(await w.innerOf(childId).get('device')).toBeNull();
    expect(w.childKeys.has(childId)).toBe(false);
    expect(await w.db.profile(childId)).toBeNull();
    expect(await w.innerOf(r.profile.id).get(childProfileKeyName(childId))).toBeNull();
    expect(await readFamilyMaking(w.db, r.profile.id)).toEqual([]);
    expect(await w.db.setting(familyMakingKey(g0.id))).toBeNull();
    // The guardian can add Sam again from the start.
    const s = await w.open(w.main.runtime, r.profile, { pin: PIN });
    await addChild(w, s, 'sam', { ...SAM, profile: undefined });
    expect(s.snapshot()!.records.at(-1)!.children.map((c) => c.name)).toEqual(['Sam']);
    await s.close();
  });

  it('a standalone "add a child to this device" that stopped after the record listed the device is carried on; one that had not is undone', async () => {
    for (const point of ['after-persist:child-profile:deviceFact', 'after-persist:child-profile:keyed'] as const) {
      const w = familyWorld();
      const g0 = await w.setUpGuardian();
      let s = await w.open(w.main.runtime, g0);
      await addChild(w, s, 'sam', noProfile);
      const samP = w.persona('sam').key.pubkey;
      let fired = false;
      w.control.checkpoint = (pt) => {
        if (pt === point && !fired) {
          fired = true;
          throw new Error('crash');
        }
      };
      const made = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'Sam', platform: 'web' }));
      if (!made.ok) throw new Error(made.reason);
      s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, made.profileId, signal));
      await until(() => fired, 'crash');
      await s.settled();
      w.errors.length = 0;
      w.control.checkpoint = null;
      expect((await readFamilyMaking(w.db, g0.id))![0]).toMatchObject({ kind: 'child-profile', profile: made.profileId, alone: true });
      await s.close();
      w.pins.set(g0.id, PIN);
      const dev = (await readFamilyMaking(w.db, g0.id))![0]!.device;
      const p = withLock(w);
      const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
      expect(w.errors).toEqual([]);
      if (point.endsWith('deviceFact')) {
        expect(r.family).toEqual({ resumed: 1, undone: 0 });
        // spec 15 §3 "Family flows under way": the child device being set up is kept, never removed by the recovery, and it is not a leftover either.
        expect(await bindingOf(w, r.profile, dev!)).toMatchObject({ person: samP, by: null });
        expect(r.cuts.map((x) => x.device)).not.toContain(dev);
        expect(r.willCut.map((x) => x.device)).not.toContain(dev);
        s = await w.open(w.main.runtime, r.profile, { pin: PIN });
        s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, made.profileId, signal));
        await until(async () => (await w.db.profile(made.profileId)) !== null && (await s.withHost((h) => readChildProfileProgress(h.keyStore, made.profileId))) === null, 'made');
        await s.settled();
        await s.close();
        // The profile finished on the same key, so every fact it writes is accepted.
        expect(await bindingOf(w, r.profile, dev!)).toMatchObject({ person: samP, by: null });
      } else {
        // `keyed`: the record does not list the device yet, so nothing reached the family.
        expect(r.family).toEqual({ resumed: 0, undone: 1 });
        expect(await w.innerOf(made.profileId).get('device')).toBeNull();
        expect(w.childKeys.has(made.profileId)).toBe(false);
        expect(await readFamilyMaking(w.db, r.profile.id)).toEqual([]);
      }
    }
  });

  it('a flow whose child device the record lists is never undone: when its key cannot be kept the key store is not burned, the row is made and the child is reported (spec 15 §3)', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian();
    let s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', noProfile);
    const samP = w.persona('sam').key.pubkey;
    let fired = false;
    w.control.checkpoint = (pt) => {
      if (pt === 'after-persist:child-profile:deviceFact' && !fired) {
        fired = true;
        throw new Error('crash');
      }
    };
    const made = await s.withHost((h) => beginChildProfile(h, w.familyPorts, { child: samP, label: 'Sam', platform: 'web' }));
    if (!made.ok) throw new Error(made.reason);
    s.addHostPending('child-profile', (host, signal) => runChildProfile(host, w.familyPorts, made.profileId, signal));
    await until(() => fired, 'crash');
    await s.settled();
    w.errors.length = 0;
    w.control.checkpoint = null;
    const dev = (await readFamilyMaking(w.db, g0.id))![0]!.device!;
    await s.close();
    w.pins.set(g0.id, PIN);
    const p = rekeyPorts(w, { chooseLock: async () => ({ secret: PIN, kind: 'pin' }), lost: new Set([made.profileId]) });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.family).toEqual({ resumed: 0, undone: 0 });
    expect(r.unescrowed).toEqual([{ id: made.profileId, name: 'Sam', why: 'key-lost' }]);
    // Not burned, the row is there for "Set up again", and the device is still bound to Sam.
    expect(w.childKeys.has(made.profileId)).toBe(true);
    expect(await w.db.profile(made.profileId)).toMatchObject({ role: 'child', person: samP, device: dev });
    expect(await bindingOf(w, r.profile, dev)).toMatchObject({ person: samP, by: null });
    expect(await readFamilyMaking(w.db, r.profile.id)).toEqual([]);
  });

  it('an add-a-child reports each part: the vault finished and a profile part the record does not list undone; a listed profile part whose key cannot be kept is neither', async () => {
    // The record lists the vault, but the setting names a device it does not list: the profile part never reached the family.
    let w = familyWorld();
    let g0 = await crashing(w, SAM, 'after-persist:add-child:recorded');
    const flows = (await readFamilyMaking(w.db, g0.id))!;
    await writeFamilyMaking(w.db, g0.id, flows.map((f) => ({ ...f, device: f.device === null ? null : 'ab'.repeat(32) })));
    let p = withLock(w);
    let r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.family).toEqual({ resumed: 1, undone: 1 });
    expect(w.childKeys.has(flows[0]!.profile!)).toBe(false); // the profile part's key store is burned
    // The record lists the device but the key cannot be kept: the flow is finished, nothing is undone.
    w = familyWorld();
    g0 = await crashing(w, SAM, 'after-persist:add-child:recorded');
    const childId = (await readFamilyMaking(w.db, g0.id))!.find((f) => f.kind === 'add-child')!.profile!;
    p = rekeyPorts(w, { chooseLock: async () => ({ secret: PIN, kind: 'pin' }), lost: new Set([childId]) });
    r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    expect(w.errors).toEqual([]);
    expect(r.family).toEqual({ resumed: 1, undone: 0 });
    expect(r.unescrowed.map((x) => x.id)).toEqual([childId]);
    expect(w.childKeys.has(childId)).toBe(true);
  });

  it('warns before anything is stored when the plain setting cannot be read, and on the go-ahead sets it aside (never read as "nothing under way", never stops half-way)', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    await w.db.putSetting(familyMakingKey(g0.id), '{"v":1,"flows":"nope"}');
    const profilesBefore = (await w.db.profiles()).length;
    const p = rekeyPorts(w);
    expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'family-unreadable' });
    // Nothing was made or stored: no new profile, no re-key under way, the old profile whole, the value still there for the person to decide on.
    expect((await w.db.profiles()).length).toBe(profilesBefore);
    expect(await findRekey(w.db, g0.id)).toBeNull();
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(await w.db.setting(familyMakingKey(g0.id))).toBe('{"v":1,"flows":"nope"}');
    // A legacy bare profile id is unreadable too (nothing earlier has shipped).
    await w.db.putSetting(familyMakingKey(g0.id), '11'.repeat(16));
    expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'family-unreadable' });
    // The go-ahead: the re-key runs through, with the value set aside and deleted with the old profile.
    const r = ok(await rekeyProfile(g0, p, { ...opts(p.uris), setAsideFamily: true }));
    expect(r.family).toEqual({ resumed: 0, undone: 0 });
    expect(await w.db.setting(familyMakingKey(g0.id))).toBeNull();
    expect(await w.db.setting(familyMakingKey(r.profile.id))).toBeNull();
    expect(await w.db.profile(g0.id)).toBeNull();
  });

  it('a set-aside value does not stop a re-key that is resumed without the go-ahead (it has no late refusal)', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    await w.db.putSetting(familyMakingKey(g0.id), '{');
    let fired = false;
    const crashing = rekeyPorts(w, {
      checkpoint: (pt) => {
        if (pt === 'after-persist:recovering' && !fired) {
          fired = true;
          throw new Error('crash');
        }
      },
    });
    expect(await rekeyProfile(g0, crashing, { ...opts(crashing.uris), setAsideFamily: true })).toMatchObject({ ok: false, detail: 'setup-problem' });
    const again = rekeyPorts(w);
    const r = ok(await rekeyProfile(g0, again, opts(again.uris)));
    expect(r.family).toEqual({ resumed: 0, undone: 0 });
    expect(await w.db.profile(g0.id)).toBeNull();
  });
});


describe('every record version of the old profile is in the new one before anything old goes (spec 15 §4; M2 final review, spec check 4)', () => {
  it('reads the old profile\'s sealed chain through its meta lock when the import ends, and keeps the ids in the progress', async () => {
    const w = familyWorld();
    const { g0 } = await forgotten(w);
    let seen: string[] | undefined;
    const p = rekeyPorts(w, {
      checkpoint: async (pt) => {
        if (pt === 'after-persist:recovering') seen = rekeyOf((await findRekey(w.db, g0.id))!)!.recordVersions;
      },
    });
    const r = ok(await rekeyProfile(g0, p, opts(p.uris)));
    // The new chain is the old one and the version the re-key signed to list the new device (the managing guardian's recovery): every id the progress kept is in it.
    const fresh = await acceptedIds(w, r.profile);
    expect(seen?.length).toBeGreaterThan(0);
    expect(fresh.length).toBe((seen?.length ?? 0) + 1);
    expect(subset(seen ?? [], fresh)).toBe(true);
  });

  it('stops at the cleaning with `incomplete-record-chain`, keeping the old profile, when a version of the old chain is not in the new one', async () => {
    const w = familyWorld();
    const { g0, held } = await forgotten(w);
    let tampered = false;
    const p = rekeyPorts(w, {
      checkpoint: async (pt) => {
        if (pt === 'after-persist:escrowing' && !tampered) {
          tampered = true;
          const row = (await findRekey(w.db, g0.id))!;
          const prog = rekeyOf(row)!;
          const seq = (row.setup as { seq: number }).seq;
          // A version that the old chain held and the new one does not.
          const setup = { ...(row.setup as object), seq: seq + 1, rekey: { ...prog, recordVersions: [...(prog.recordVersions ?? []), 'ab'.repeat(32)] } } as NonNullable<ProfileRow['setup']>;
          const r = await updateSetup(w.db, row.id, seq, { setup });
          if (!r.ok) throw new Error('tamper failed');
        }
      },
    });
    expect(await rekeyProfile(g0, p, opts(p.uris))).toEqual({ ok: false, reason: 'refused', step: 'cleaning', detail: 'incomplete-record-chain' });
    expect(await w.db.profile(g0.id)).not.toBeNull();
    expect(w.deletedStores).not.toContain(g0.device);
    expect(await inventory(w.store(g0))).toEqual(held);
  });
});

/** The ids of the record versions in a profile's sealed chain, read with the profile's own KeyStore (the old one is only opened in the test, never by the re-key). */
async function acceptedIds(w: FamilyWorld, row: ProfileRow): Promise<string[]> {
  const s = await w.open(w.main.runtime, row);
  const ids = s.snapshot()!.records.map((r) => r.eventId);
  await s.close();
  return ids;
}

// spec 15 §4: a guardian with a child profile sets a new lock during the re-key, so a run that stops and goes on asks for its PIN on the way. What the person asked for -- carrying on without
// the damaged photos, or Finish anyway -- must survive that detour, or the answer leads back to the same question for ever.
describe('the screen\'s re-key flow keeps the answer across the new lock\'s PIN (spec 15 §4)', () => {
  const ROT = new TextEncoder().encode('rotted');
  /** A guardian with a child, a re-key stopped at the last step with a new lock set, and seven blobs in the old store. */
  async function atCleaning(w: FamilyWorld) {
    const g0 = await w.setUpGuardian();
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', SAM);
    await s.fathom().save(entry(g0.person, 1, 'kept'));
    await s.settled();
    await s.close();
    const names: string[] = [];
    for (let i = 0; i < 7; i++) {
      const b = new Uint8Array(20).fill(i + 100);
      const n = await sha(b);
      names.push(n);
      await w.store(g0).commit({ blobs: { put: [{ sha256: n, bytes: b, servers: {} }] } });
    }
    w.pins.set(g0.id, PIN);
    const answers = { askChildPin: async () => PIN, chooseLock: async () => ({ secret: PIN, kind: 'pin' as const }) };
    const stop = rekeyPorts(w, { ...answers, checkpoint: (pt) => { if (pt === 'after-persist:cleaning') throw new Error('crash'); } });
    await rekeyProfile(g0, stop, opts(stop.uris));
    const row = (await findRekey(w.db, g0.id))!;
    expect(row.lock).toBeDefined();
    expect(rekeyOf(row)).toMatchObject({ step: 'cleaning' });
    return { g0, row, names, answers };
  }
  const flowShell = (w: FamilyWorld, answers: object): void => {
    (globalThis as unknown as { __flowShell: unknown }).__flowShell = {
      db: w.db,
      device: null,
      ordinary: (run: (s: AbortSignal) => unknown) => Promise.resolve(run(new AbortController().signal)),
      rekeyPorts: (extra: object) => rekeyPorts(w, { ...answers, ...extra }),
      restorePorts: () => ({ db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, reconnectSigner: w.main.ports.reconnectSigner }),
      refreshSetups: async () => undefined,
    };
  };

  it('"Carry on without them" with a new lock: the PIN is asked for once, and the re-key then finishes with the damage reported', async () => {
    const w = familyWorld();
    const { g0, row, names, answers } = await atCleaning(w);
    for (const n of names.slice(0, 6)) {
      await w.store(row).commit({ blobs: { put: [{ sha256: n, bytes: ROT, servers: {} }] } });
      await w.store(g0).commit({ blobs: { put: [{ sha256: n, bytes: ROT, servers: {} }] } });
    }
    flowShell(w, answers);
    const { rekeyFlow } = await import('../ui/backup/rekey-flow.svelte');
    await rekeyFlow.load(g0.id);
    await rekeyFlow.begin();
    expect(rekeyFlow.phase).toMatchObject({ kind: 'new-pin' });
    await rekeyFlow.enterPin(PIN);
    expect(rekeyFlow.phase).toMatchObject({ kind: 'stopped', failure: { reason: 'too-many-damaged', step: 'cleaning', count: 6 } });
    expect(w.deletedStores).not.toContain(g0.device);
    await rekeyFlow.carryOnWithout(6);
    expect(rekeyFlow.phase).toMatchObject({ kind: 'new-pin', wrong: false });
    await rekeyFlow.enterPin(PIN);
    expect(rekeyFlow.phase).toMatchObject({ kind: 'done', damaged: 6 });
    expect(w.deletedStores).toContain(g0.device);
    expect(await w.db.profile(g0.id)).toBeNull();
  }, 60_000);

  it('with no re-key under way the flow is not past giving up, so the screen does not say the old profile is gone', async () => {
    const w = familyWorld();
    const { g0, answers } = await atCleaning(w);
    flowShell(w, answers);
    const { rekeyFlow } = await import('../ui/backup/rekey-flow.svelte');
    await rekeyFlow.load(g0.id);
    expect(rekeyFlow.pastCancel).toBe(true);
    const under = await findRekey(w.db, g0.id);
    await w.db.removeProfile(under!.id);
    await rekeyFlow.load(g0.id);
    expect(rekeyFlow.canCancel).toBe(false);
    expect(rekeyFlow.pastCancel).toBe(false);
  }, 60_000);

  it('"Finish anyway" with a new lock: the PIN is asked for once, and the stray change is discarded rather than stopping again', async () => {
    const w = familyWorld();
    const { g0, answers } = await atCleaning(w);
    const stray = new Uint8Array(30).fill(4);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(stray), bytes: stray, servers: {} }] } });
    flowShell(w, answers);
    const { rekeyFlow } = await import('../ui/backup/rekey-flow.svelte');
    await rekeyFlow.load(g0.id);
    await rekeyFlow.begin();
    expect(rekeyFlow.phase).toMatchObject({ kind: 'new-pin' });
    await rekeyFlow.enterPin(PIN);
    expect(rekeyFlow.phase).toMatchObject({ kind: 'stopped', failure: { reason: 'refused', step: 'cleaning', detail: 'old-changed' } });
    await rekeyFlow.finishAnyway();
    expect(rekeyFlow.phase).toMatchObject({ kind: 'new-pin', wrong: false });
    await rekeyFlow.enterPin(PIN);
    expect(rekeyFlow.phase).toMatchObject({ kind: 'done' });
    expect(w.deletedStores).toContain(g0.device);
    expect(await w.db.profile(g0.id)).toBeNull();
  }, 60_000);
});

describe('a child\'s profile and a re-key (spec 15 §3 "Family flows under way")', () => {
  const PORTS = (w: FamilyWorld, o: Partial<RekeyPorts> = {}) => rekeyPorts(w, { chooseLock: async () => ({ secret: PIN, kind: 'pin' }), ...o });
  /** The guardian forgets their lock and makes a new key, stopping once at `at`, and opens Fathom again. What the re-key left to finish is finished. `asks`: the record came by `receiveRecordHead`, so the re-key asks
   * about the device that added (`agreed`); without it no question may come. */
  async function rekeyed(c: ChildWorld, at: string | null = null, asks = false) {
    const { w } = c;
    w.control.checkpoint = null;
    await c.s.settled(); await c.s.close();
    const seen: string[] = [], old = (await w.db.profile(c.g.id))!;
    w.pins.set(old.id, PIN);
    let fired = false;
    const p = PORTS(w, { checkpoint: (pt) => { if (!seen.includes(pt)) seen.push(pt); if (pt === at && !fired) { fired = true; throw new Error('the app stopped'); } } });
    if (at !== null) { await rekeyProfile(old, p, opts(p.uris)).catch(() => undefined); expect(fired).toBe(true); }
    const r = ok(await (asks ? agreed : rekeyProfile)(at === null ? old : (await w.db.profile(old.id)) ?? old, p, { ...opts(p.uris), ...(at === null ? {} : { pin: PIN }) }));
    c.s = await w.open(w.main.runtime, r.profile, { pin: PIN });
    if ((await w.db.profile(r.profile.id))!.lock === 'none') await updateProfile(w.db, r.profile.id, { lock: 'pin' }); // asked for before a child's profile is made
    await c.time();
    const finish = async (): Promise<void> => {
      for (const f of (await readFamilyMaking(w.db, r.profile.id)) ?? []) if (f.kind === 'child-profile') expect(await c.untilDone(() => c.toDevice.run(f.profile!))).toEqual({ status: 'done' });
      expect(await readFamilyMaking(w.db, r.profile.id)).toEqual([]);
    };
    return { r, seen, finish };
  }

  it('a removal the re-key made void is not taken for one the family has: the ordinary way is gone, and nothing is said to be lost', async () => {
    const c = await samHere(), { w, row } = c;
    await c.write(row, 'one'); await c.time();
    await c.remove.begin(row.id);
    await c.stopAt('after-effect:remove-child:removalSaved', () => c.remove.run(row.id));
    await rekeyed(c);
    expect(c.s.snapshot()!.ledger.devices.get(row.device)?.cuts).toEqual([]);
    expect(await c.write(row, 'two')).toBe('ok');
    await c.remove.begin(row.id);
    expect(await c.untilDone(() => c.remove.run(row.id))).toEqual({ status: 'done' });
    expect(c.asked().at(-1)).not.toHaveProperty('removed'); expect(c.asked().at(-1)).not.toHaveProperty('lost');
    await c.time();
    expect(c.s.snapshot()!.ledger.devices.get(row.device)?.cuts).toHaveLength(1);
    expect(c.s.snapshot()!.ledger.status.get(c.written[1]!.id)?.kind).toBe('accepted');
    await c.s.close(); void w;
  });

it.each(['the child', 'the device'])('a set-up-again whose new profile the child has written in, when the record has lost %s: the profile is kept, marked and counted, and can be removed', async (lost) => {
    const c = await samHere(), { w, row } = c;
    await c.again.begin(row.id);
    await c.stopAt('after-persist:child-profile:rowed', () => c.again.run(row.id));
    const [half] = await c.rows();
    expect(half!.id).not.toBe(row.id);
    await c.draft(half!);
    if (lost === 'the child') await c.lose();
    else await c.receive((r) => ({ ...r, devices: Object.fromEntries(Object.entries(r['devices'] as Record<string, unknown>).filter(([p]) => p !== c.sam)) }));
    const { r } = await rekeyed(c, null, true);
    expect(r.family).toEqual({ resumed: 0, undone: 0, kept: 1 });
    if (lost === 'the child') {
      expect((await w.db.profile(half!.id))!.unlisted).toBe(true);
      expect(await c.remove.begin(half!.id)).toEqual({ ok: true });
      expect(await c.untilDone(() => c.remove.run(half!.id))).toEqual({ status: 'done' });
      expect(c.asked().at(-1)).toMatchObject({ unlisted: true, drafts: 1 });
    }
    await c.s.close();
  });

  it.each(Object.entries(FLOWS))('%s, stopped after any step it saves and then re-keyed: nothing lost unnamed, a way on, and the child can save', async (name, flow) => {
    const points: string[] = [], clean = await flow.world(), run = await flow.begin(clean);
    clean.w.control.checkpoint = (at) => { if (!points.includes(at)) points.push(at); };
    await clean.untilDone(run); clean.w.control.checkpoint = null; await clean.s.close();
    for (const point of points.filter((x) => x.startsWith('after-persist:'))) {
      const c = await flow.world(), go = await flow.begin(c);
      await c.stopAt(point, go);
      try { await (await rekeyed(c, null, name === 'adding a child the record lost')).finish(); await wayOn(c); c.nothingLostUnnamed(); } catch (e) { throw new Error(`stopped at ${point}: ${(e as Error).message}`, { cause: e }); }
      await c.s.close();
    }
  }, 600_000);

  it('the re-key itself stopped after any step, with a set-up-again half done: nothing lost unnamed, a way on, and the child can save', async () => {
    const half = async (): Promise<ChildWorld> => { const c = await FLOWS['setting up again']!.world(), go = await FLOWS['setting up again']!.begin(c); await c.stopAt('after-persist:child-profile:keyed', go); return c; };
    const clean = await half(), { seen, finish } = await rekeyed(clean);
    await finish(); await wayOn(clean); await clean.s.close();
    for (const point of seen.filter((x) => x.startsWith('after-persist:') || x.includes('family'))) {
      const c = await half();
      try { await (await rekeyed(c, point)).finish(); await wayOn(c); c.nothingLostUnnamed(); } catch (e) { throw new Error(`stopped at ${point}: ${(e as Error).message}`, { cause: e }); }
      await c.s.close();
    }
  }, 600_000);
});
