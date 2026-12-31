import { describe, expect, it, vi } from 'vitest';
import { CATCH_UP_PROGRESS_NAME, readSignerConnection, SESSION_KEY_NAME, writeNip55Link } from './key-names';
import { addChild, ADA, familyWorld, type FamilyWorld, GUARDIAN_ANSWERS, SAM, startAdd, until } from '../../../test/fakes/family-world';
import { withDamagedBlob, withHeaderFormat, withManifestFormat } from '../../../test/fixtures/damaged-export';
import { fakeSigner } from '../../../test/fake-signer';
import { type ExportSource, itemKey, memoryStore, newDeviceKey, readExportHeader, rootFingerprint, rootKeyName, type Store, wireJson, writeExport, writeExportTo } from '../core';
import { abandonRestore, anchorOf, goOnWithRestore, type RecoverNote, backupShown, type AnchorChoice, makeExport, measureContents, noteExported, readBackExport, readRecoverNote, corruptNoteMoot, RECOVERY_ID, recoverRestored, restoredRole, restoreFromFile, type RestoreHooks, type RestoreOutcome, restoreOf, type RestorePorts, resumeRecovery, stopFinishingRestore, verifyExport } from './backup';
import { sealRemovalNotice } from '../core/sync/removal-notice';
import { signDeterministic } from '../../../test/deterministic-sign';
import { type RekeyPorts, rekeyProfile } from './rekey';
import { childDevicesBoundBy, pendingCuts, removeChildDevice } from './child-devices';
import { readRestoreWait, type RestoreWait } from './restore-wait';
import { finishingView } from '../ui/backup/finishing';
import { stopsForGood } from '../ui/backup/outcomes';
import { lastExportKey, restoreRecoverKey } from './device-db';
import { answerUsedBefore, canRemoveSetup, firstRunNeeds, readSetup, signIn, unfinishedSetups } from './first-run';
import { createProfile, type ProfileRow } from './profiles';
import { familyFact, latestRecordEvent, nextRecord, signRecord } from './records';
import type { SessionHost, SessionSigner } from './runtime-ports';

// Core's `restore`, through as it is unless a test stands in for it (`restoreCalls.fake`, given the real one).
const restoreCalls = vi.hoisted(() => ({ fake: null as null | ((actual: (...args: never[]) => Promise<unknown>, args: unknown[]) => Promise<unknown>) }));
vi.mock('../core', async (original) => {
  const actual = await original<typeof import('../core')>();
  return { ...actual, restore: (...args: Parameters<typeof actual.restore>) => (restoreCalls.fake ? restoreCalls.fake(actual.restore as never, args) : actual.restore(...args)) };
});

// Export, restore and the recovery after it (spec 05 §9, 02 §2, 01 §4 "Resuming, in detail"; M2 plan Task 20). A real first run makes the exported profile; the restore goes
// into a fresh profile of the same person, as on a new browser. Test PINs are 123456.

const SOLO = { ...GUARDIAN_ANSWERS, kind: 'solo' as const };
const entryItem = (n: number): string => n.toString(16).padStart(32, '0');
const entry = (owner: string, n: number, text: string) => ({ vaultOwner: owner, tierName: 'private' as const, content: { type: 'entry' as const, item: entryItem(n), op: 'create' as const, set: { date: '2026-01-01', mode: 'write', text } } });
const APP = 'fathom test';
const BLOB = new Uint8Array(5000).map((_, i) => (i * 13) & 255);
async function sha(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** What the signer was asked to decrypt, so a test can count the prompts for the export key. */
function counting(w: FamilyWorld) {
  const decrypts: string[] = [];
  const reconnectSigner: RestorePorts['reconnectSigner'] = async (a) => {
    const s = await w.main.ports.reconnectSigner(a);
    const wrapped: SessionSigner = {
      pubkey: s.pubkey,
      signEvent: (t) => s.signEvent(t),
      nip44: {
        encrypt: (p, x) => s.nip44.encrypt(p, x),
        decrypt: (p, c) => {
          decrypts.push(c);
          return s.nip44.decrypt(p, c);
        },
      },
      close: () => s.close?.(),
    };
    return wrapped;
  };
  return { decrypts, reconnectSigner };
}

function restorePorts(w: FamilyWorld, o: Partial<RestorePorts> = {}): RestorePorts {
  return {
    db: w.db,
    locks: w.locks,
    clock: w.clock,
    rng: w.rng,
    keyStoreFor: w.keyStoreFor,
    openStore: w.familyPorts.openStore,
    deleteStore: w.familyPorts.deleteStore,
    reconnectSigner: w.main.ports.reconnectSigner,
    onError: (e) => w.errors.push(e),
    ...o,
  };
}
const hooks = (o: Partial<RestoreHooks> = {}): RestoreHooks => ({
  confirmAnchor: async () => {
    throw new Error('the anchor must not be asked about: the person manages the family');
  },
  deviceLabel: 'Restored browser',
  platform: 'web',
  ...o,
});
const done = (r: RestoreOutcome): Extract<RestoreOutcome, { ok: true }> => {
  if (!r.ok) throw new Error(`restore did not finish: ${JSON.stringify(r)}`);
  return r;
};

/** A solo adult who used Fathom: a real first run, three entries, one blob, then an export. Returns the row, the file and what the store held. */
async function exported(w: FamilyWorld, o: { answers?: typeof SOLO | typeof GUARDIAN_ANSWERS; withChild?: boolean; otherDevice?: boolean } = {}) {
  const g0 = await w.setUpGuardian(o.answers ?? SOLO, { lock: o.withChild === true });
  const s = await w.open(w.main.runtime, g0);
  const f = s.fathom();
  for (let n = 1; n <= 3; n++) {
    const r = await f.save(entry(g0.person, n, `entry ${n}`));
    if (!r.ok) throw new Error(`save refused: ${r.reason}`);
  }
  if (o.withChild) await addChild(w, s, 'sam', SAM);
  if (o.otherDevice) {
    // The record lists a second device of the person that nobody has removed (a phone, say): a restore must refuse (02 §2).
    const snap = s.snapshot()!;
    const rec = snap.records.at(-1)!;
    const text = nextRecord(latestRecordEvent(snap)!, { devices: { ...rec.devices, [g0.person]: [...(rec.devices[g0.person] ?? []), newDeviceKey(w.rng).pubkey] } });
    const ev = await signRecord(w.guardianSigner, text, w.clock.nowSeconds());
    const saved = await f.save(familyFact(ev));
    if (!saved.ok) throw new Error(`record refused: ${saved.reason}`);
  }
  await s.settled();
  await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(BLOB), bytes: BLOB, servers: {} }] } });
  const res = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
  if (!res.ok) throw new Error(`export refused: ${res.reason}`);
  const second = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
  if (!second.ok) throw new Error(`export refused: ${second.reason}`);
  const items = [...s.snapshot()!.model.items.keys()].sort();
  await s.close();
  const all = await w.store(g0).readAll();
  const held = { events: [...all.events.map((e) => e.id), ...all.parked.map((e) => e.id)].sort(), blobs: [...all.blobHashes].sort() };
  return { g0, file: res.bytes, file2: second.bytes, items, held };
}

/** The old browser is gone (its row, keys and database); a fresh one signs the same person in and says "used before: yes". */
async function freshDevice(w: FamilyWorld, g0: ProfileRow): Promise<ProfileRow> {
  await w.db.removeProfile(g0.id);
  w.stores.delete(g0.device);
  w.inner.delete(g0.id);
  const r = await signIn(w.signInPorts, { onUri: () => undefined });
  if (!r.ok) throw new Error(`sign-in failed: ${r.reason}`);
  expect((await answerUsedBefore(w.db, r.profile.id, true)).route).toBe('restore');
  return (await w.db.profile(r.profile.id))!;
}

/** Opens the restored profile and lets its recovery run to the end, as the shell does on open. `onDone` is told once the recovery has finished. */
async function recovered(w: FamilyWorld, row: ProfileRow, onDone?: () => void) {
  const s = await w.open(w.main.runtime, row);
  expect(await resumeRecovery(s, { db: w.db, clock: w.clock, onError: (e) => w.errors.push(e) }, onDone)).toBe(true);
  await until(async () => (await w.db.setting(restoreRecoverKey(row.id))) === null, 'the recovery finished');
  await s.settled();
  return s;
}

/** An entry with a photo, then its tombstone: the deletion waits out its hold (05 §7) with the fact and the blob still stored. */
async function erasedPhoto(f: ReturnType<ProfileSessionOf['fathom']>, person: string, n: number): Promise<string> {
  const bytes = new Uint8Array(64).fill(n);
  const X = await sha(bytes);
  const item = entryItem(n);
  const a = await f.save({ vaultOwner: person, tierName: 'private', content: { type: 'entry', item, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'photo', media: [photoRef(X, bytes.length)] } }, blobs: [{ sha256: X, bytes }] });
  if (!a.ok) throw new Error(`save refused: ${a.reason}`);
  const t = await f.save({ vaultOwner: person, tierName: 'private', content: { type: 'entry', item, op: 'tombstone' } });
  if (!t.ok) throw new Error(`save refused: ${t.reason}`);
  return X;
}
const photoRef = (sha256: string, size: number) => ({ media_id: 'bc'.repeat(16), type: 'photo', mime: 'image/jpeg', size, sha256, key: 'cd'.repeat(32) });
type ProfileSessionOf = Awaited<ReturnType<FamilyWorld['open']>>;
describe('a restore reconnects on the session key (spec 01 §2)', () => {
  it('its client key is the stored session value, never the device key', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0);
    const clients: string[] = [];
    done(await restoreFromFile(fresh, file, restorePorts(w, { reconnectSigner: (a) => { clients.push(a.client.pubkey); return w.main.ports.reconnectSigner(a); } }), hooks()));
    expect(clients).toEqual([w.guardianSigner.pairings.at(-1)!.clientPubkey]);
    expect(clients[0]).not.toBe(fresh.device);
  });

  it.each(['relay', 'native'])('retires a %s signer that connects after restore is cancelled', async (link) => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0);
    if (link === 'native') {
      await w.inner.get(fresh.id)!.delete(SESSION_KEY_NAME);
      await writeNip55Link(w.inner.get(fresh.id)!, fresh.person);
    }
    const abort = new AbortController();
    let finishConnecting!: (signer: SessionSigner) => void;
    const pending = new Promise<SessionSigner>(resolve => { finishConnecting = resolve; });
    const connecting = vi.fn(() => pending);
    const openStore = vi.fn(w.familyPorts.openStore);
    const ports = restorePorts(w, { openStore, ...(link === 'native' ? { connectNip55: connecting } : { reconnectSigner: connecting }) });
    const restoring = restoreFromFile(fresh, file, ports, hooks({ signal: abort.signal }));
    await until(() => connecting.mock.calls.length === 1, 'the restore is connecting');
    abort.abort();
    await expect(restoring).resolves.toEqual({ ok: false, reason: 'waiting' });

    const close = vi.fn(async () => {});
    finishConnecting({ pubkey: fresh.person, signEvent: w.guardianSigner.signEvent, nip44: w.guardianSigner.nip44, close });
    await until(() => close.mock.calls.length === 1, 'the late restore signer is closed');
    expect(openStore).not.toHaveBeenCalled();
  });

  it('a profile whose connection has no session key restores nothing and opens nothing: the existing no-signer result', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0);
    await w.inner.get(fresh.id)!.delete(SESSION_KEY_NAME);
    const reconnect = vi.fn(w.main.ports.reconnectSigner);
    expect(await restoreFromFile(fresh, file, restorePorts(w, { reconnectSigner: reconnect }), hooks())).toEqual({ ok: false, reason: 'no-signer' });
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('a NIP-55 profile restores through its own port, with no session key and no NIP-46 reconnect (spec 01 §2, M5 task 5)', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0);
    await w.inner.get(fresh.id)!.delete(SESSION_KEY_NAME);
    await writeNip55Link(w.inner.get(fresh.id)!, fresh.person);
    const reconnect = vi.fn(w.main.ports.reconnectSigner), connects: string[] = [], allowed = vi.fn();
    const out = await restoreFromFile(fresh, file, restorePorts(w, { reconnectSigner: reconnect, connectNip55: async ({ person }) => { connects.push(person); return Object.assign(w.guardianSigner, { allowOneScreen: allowed }); } }), hooks());
    done(out);
    expect(connects).toEqual([fresh.person]);
    // The person chose the file: their own action, so its decrypt may open My Signet (01 §2).
    expect(allowed).toHaveBeenCalledTimes(1);
    expect(reconnect).not.toHaveBeenCalled();
    expect(await w.inner.get(fresh.id)!.get(SESSION_KEY_NAME)).toBeNull();
  });

  it('a NIP-55 profile whose signer answers as another key is a different identity (spec 01 §2)', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0);
    await w.inner.get(fresh.id)!.delete(SESSION_KEY_NAME);
    await writeNip55Link(w.inner.get(fresh.id)!, fresh.person);
    const connect = async () => { throw Object.assign(new Error('another key'), { name: 'SignerUnavailable', trouble: 'other-key' }); };
    expect(await restoreFromFile(fresh, file, restorePorts(w, { connectNip55: connect }), hooks())).toEqual({ ok: false, reason: 'different-identity' });
  });

  it.each(['refused', 'fault', undefined])('a NIP-55 profile whose signer can\'t be used (%s) is no claim about the identity, and the link stays', async (trouble) => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0);
    await w.inner.get(fresh.id)!.delete(SESSION_KEY_NAME);
    await writeNip55Link(w.inner.get(fresh.id)!, fresh.person);
    const connect = async () => { throw Object.assign(new Error('no'), { name: 'SignerUnavailable', ...(trouble ? { trouble } : {}) }); };
    expect(await restoreFromFile(fresh, file, restorePorts(w, { connectNip55: connect }), hooks())).toEqual({ ok: false, reason: 'waiting' });
    expect(await readSignerConnection(w.inner.get(fresh.id)!)).toEqual({ kind: 'nip55', person: fresh.person });
  });

  it('a NIP-55 profile in a build with no NIP-55 signer, or whose link names someone else, opens nothing', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0);
    await w.inner.get(fresh.id)!.delete(SESSION_KEY_NAME);
    await writeNip55Link(w.inner.get(fresh.id)!, fresh.person);
    const reconnect = vi.fn(w.main.ports.reconnectSigner);
    expect(await restoreFromFile(fresh, file, restorePorts(w, { reconnectSigner: reconnect }), hooks())).toEqual({ ok: false, reason: 'no-signer' });
    await writeNip55Link(w.inner.get(fresh.id)!, 'ee'.repeat(32));
    const connect = vi.fn();
    expect(await restoreFromFile(fresh, file, restorePorts(w, { reconnectSigner: reconnect, connectNip55: connect }), hooks())).toEqual({ ok: false, reason: 'different-identity' });
    expect(connect).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
  });
});

const rekeyPortsOf = (w: FamilyWorld, o: Partial<RekeyPorts> = {}): RekeyPorts => ({ db: w.db, locks: w.locks, clock: w.clock, rng: w.rng, keyStoreFor: w.keyStoreFor, openStore: w.familyPorts.openStore, deleteStore: w.familyPorts.deleteStore, pairSigner: w.signInPorts.pairSigner, reconnectSigner: w.main.ports.reconnectSigner, checkAllowAlways: w.signInPorts.checkAllowAlways, onError: (e) => w.errors.push(e), ...o });
const DAY = 86_400_000;
/** The whole route on: the new profile opens (its session settles what is due), backs up, and that backup goes into a fresh device. */
async function backUpAndRestore(w: FamilyWorld, row: ProfileRow) {
  const s = await w.open(w.tab().runtime, row);
  await s.settled();
  const backup = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
  await s.close();
  if (!backup.ok) throw new Error(`export refused: ${backup.reason}`);
  const fresh = await freshDevice(w, row);
  return { backup, fresh, out: await restoreFromFile(fresh, backup.bytes, restorePorts(w), hooks()) };
}

describe('a restore under way erases nothing (spec 05 §7, §9)', () => {
  it('a re-key resumed 8 days after a crash just before the marker clears: the photo is erased once the marker has gone, and the backup of the new profile restores', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(SOLO, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    const f = s.fathom();
    const X = await erasedPhoto(f, g0.person, 20);
    for (let n = 1; n <= 3; n++) await f.save(entry(g0.person, n, `kept ${n}`));
    await f.requestBatch();
    await s.settled();
    await s.close();
    w.pins.set(g0.id, '123456');
    let fired = false;
    const openStore = async (dev: string): Promise<Store> => {
      const st = await w.familyPorts.openStore(dev);
      if (dev === g0.device) return st;
      return Object.assign(Object.create(st) as Store, { commit: (wr: Parameters<Store['commit']>[0]) => {
        if (!fired && wr.meta && 'restore' in wr.meta && wr.meta['restore'] === null) { fired = true; throw new Error('crash at marker clear'); }
        return st.commit(wr);
      } });
    };
    await rekeyProfile(g0, rekeyPortsOf(w, { openStore }), { onUri: () => undefined });
    expect(fired).toBe(true);
    await w.clock.advance(8 * DAY);
    const r = await rekeyProfile(g0, rekeyPortsOf(w), { onUri: () => undefined });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.damaged).toBe(0);
    // The erasure came, once the import was whole: the blob and its row aren't both there.
    const st = w.store(r.profile);
    expect(await st.blob(X)).toBeNull();
    expect((await st.deletedRows()).filter((d) => d.type === 'blob').map((d) => d.id)).toEqual([X]);
    const { backup, fresh, out } = await backUpAndRestore(w, r.profile);
    expect(backup.damaged).toBe(0);
    done(out);
    expect(await w.store(fresh).blob(X)).toBeNull();
    expect((await w.store(fresh).readAll()).events.length).toBeGreaterThan(0);
  });

  it('a file restore resumed 8 days after a crash just before the marker clears: the photo is erased once the marker has gone, and the next backup restores', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(SOLO, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    const f = s.fathom();
    const X = await erasedPhoto(f, g0.person, 20);
    await f.requestBatch();
    await s.settled();
    const res = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
    await s.close();
    if (!res.ok) throw new Error('export refused');
    const fresh = await freshDevice(w, g0);
    let fired = false;
    const openStore = async (dev: string): Promise<Store> => {
      const st = await w.familyPorts.openStore(dev);
      return Object.assign(Object.create(st) as Store, { commit: (wr: Parameters<Store['commit']>[0]) => {
        if (!fired && wr.meta && 'restore' in wr.meta && wr.meta['restore'] === null) { fired = true; throw new Error('crash at marker clear'); }
        return st.commit(wr);
      } });
    };
    await restoreFromFile(fresh, res.bytes, restorePorts(w, { openStore }), hooks());
    expect(fired).toBe(true);
    expect(await w.store(fresh).blob(X)).not.toBeNull();
    await w.clock.advance(8 * DAY);
    const out = done(await restoreFromFile(fresh, res.bytes, restorePorts(w), hooks()));
    expect(out.damaged).toBe(0);
    // The recovery the shell runs on open settles what is due: the hold ran all this while, so the erasure comes now.
    const held = await recovered(w, out.profile);
    expect(await w.store(out.profile).blob(X)).toBeNull();
    await held.close();
    const again = await backUpAndRestore(w, out.profile);
    done(again.out);
    expect(await w.store(again.fresh).blob(X)).toBeNull();
    expect((await w.store(again.fresh).deletedRows()).filter((d) => d.type === 'blob').map((d) => d.id)).toEqual([X]);
  });
});

describe('a file from an older build that bars a blob it also carries (spec 05 §9)', () => {
  it('restores on the first pick: the barred blob is left out and is not damage', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(SOLO, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    const f = s.fathom();
    for (let n = 1; n <= 3; n++) await f.save(entry(g0.person, n, `kept ${n}`));
    const X = await erasedPhoto(f, g0.person, 20);
    const bytes = new Uint8Array(64).fill(20);
    await f.requestBatch();
    await s.settled();
    await s.close();
    await w.clock.advance(8 * DAY);
    const s2 = await w.open(w.main.runtime, g0);
    await s2.settled();
    // As an older build left it: the blob beside its own barrier row, and the file written without the live-blob rule.
    await w.store(g0).commit({ blobs: { put: [{ sha256: X, bytes, servers: {} }] } });
    const parts: Uint8Array[] = [];
    await s2.withHost((host) => writeExportTo({ store: host.store, keyStore: host.keyStore, device: host.device, person: host.profile.person, record: host.fathom().snapshot()!.records.at(-1)!, app: APP, rng: w.rng, clock: w.clock, liveBlobs: undefined as never, sink: { write: (b) => void parts.push(b) } }));
    await s2.close();
    const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) {
      whole.set(p, off);
      off += p.length;
    }
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, whole, restorePorts(w), hooks()));
    expect(out.damaged).toBe(0);
    const st = w.store(out.profile);
    expect(await st.blob(X)).toBeNull();
    expect((await st.readAll()).events.length).toBeGreaterThan(0);
    expect(await st.meta('restore')).toBeNull();
  });
});

describe('a restore stopped between its last call and saying so (spec 05 §9)', () => {
  const crash = (point: string): void => {
    if (point === 'after-restore-call') throw new Error('crash');
  };

  it('the same file finishes it, and the count is worked out from the store', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    expect(await restoreFromFile(fresh, file, restorePorts(w, { checkpoint: crash }), hooks())).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
    const out = done(await restoreFromFile((await w.db.profile(fresh.id))!, file, restorePorts(w), hooks()));
    expect(out.damaged).toBe(0);
    expect(readSetup(out.profile)).toMatchObject({ state: 'done' });
  });

  it('a blob in the file that doesn\'t match its name is still counted', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const damaged = await withDamagedBlob(file, w.guardianSigner);
    const fresh = await freshDevice(w, g0);
    await restoreFromFile(fresh, damaged, restorePorts(w, { checkpoint: crash }), hooks());
    const out = done(await restoreFromFile((await w.db.profile(fresh.id))!, damaged, restorePorts(w), hooks()));
    expect(out.damaged).toBe(1);
  });

  it('a photo erased at the reopening is barred, so it isn\'t counted as damage', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(SOLO, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    const X = await erasedPhoto(s.fathom(), g0.person, 20);
    await s.fathom().requestBatch();
    await s.settled();
    const res = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
    await s.close();
    if (!res.ok) throw new Error('export refused');
    const fresh = await freshDevice(w, g0);
    await restoreFromFile(fresh, res.bytes, restorePorts(w, { checkpoint: crash }), hooks());
    await w.clock.advance(8 * DAY);
    const out = done(await restoreFromFile((await w.db.profile(fresh.id))!, res.bytes, restorePorts(w), hooks()));
    expect(out.damaged).toBe(0);
    expect(await w.store(fresh).blob(X)).toBeNull();
  });

  it('a different file stays `not-empty`, with the store untouched and Give up not offered, and the first file still finishes it', async () => {
    const w = familyWorld();
    const { g0, file, file2 } = await exported(w);
    const fresh = await freshDevice(w, g0);
    await restoreFromFile(fresh, file, restorePorts(w, { checkpoint: crash }), hooks());
    const before = await w.store(fresh).readAll();
    const other = await restoreFromFile((await w.db.profile(fresh.id))!, file2, restorePorts(w), hooks());
    expect(other).toEqual({ ok: false, reason: 'not-empty' });
    expect(stopsForGood(other as Extract<RestoreOutcome, { ok: false }>)).toBe(false);
    expect((await w.store(fresh).readAll()).events.length).toBe(before.events.length);
    done(await restoreFromFile((await w.db.profile(fresh.id))!, file, restorePorts(w), hooks()));
  });

  it('a first run on a store that holds something this restore didn\'t bring stays `not-empty`, even with no marker', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const row = (await w.store(g0).readAll()).events[0]!;
    const fresh = await freshDevice(w, g0);
    await (await w.familyPorts.openStore(fresh.device)).commit({ events: { put: [row] } });
    expect(await restoreFromFile(fresh, file, restorePorts(w), hooks())).toEqual({ ok: false, reason: 'not-empty' });
  });
});

describe('a read that fails is not a damaged file (spec 05 §9)', () => {
  const failing = (file: Uint8Array, when: (offset: number, n: number) => boolean): ExportSource => {
    let failed = false;
    return { size: file.length, read: async (o, n) => {
      if (!failed && when(o, n)) {
        failed = true;
        throw new Error('the drive went away');
      }
      return file.subarray(o, o + n);
    } };
  };

  it('at the header, on the first read through, or on the second: it can be tried again, Give up isn\'t offered, and the restore comes out whole', async () => {
    for (const fail of [
      (o: number) => o === 0,
      (o: number, n: number, size: number) => o > 0 && o + n >= size,
    ]) {
      const w = familyWorld();
      const { g0, file, held } = await exported(w);
      const fresh = await freshDevice(w, g0);
      const first = await restoreFromFile(fresh, failing(file, (o, n) => fail(o, n, file.length)), restorePorts(w), hooks());
      expect(first).toEqual({ ok: false, reason: 'refused', detail: 'read-failed' });
      expect(stopsForGood(first as Extract<RestoreOutcome, { ok: false }>)).toBe(false);
      expect(w.errors.length).toBe(1);
      const second = done(await restoreFromFile((await w.db.profile(fresh.id))!, file, restorePorts(w), hooks()));
      expect(second.damaged).toBe(0);
      expect((await w.store(fresh).readAll()).blobHashes.sort()).toEqual(held.blobs);
    }
  });

  it('a file that truly doesn\'t hold is still `cannot-open`', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const broken = file.slice();
    broken[broken.length - 5] = broken[broken.length - 5]! ^ 1;
    expect(await restoreFromFile(fresh, broken, restorePorts(w), hooks())).toEqual({ ok: false, reason: 'cannot-open' });
    expect(await restoreFromFile((await w.db.profile(fresh.id))!, new Uint8Array(100), restorePorts(w), hooks())).toEqual({ ok: false, reason: 'cannot-open' });
  });
});

describe('a file made by a newer version (spec 05 §9)', () => {
  it('is said to be newer, by the number in its header or in its manifest, and the file this version knows still restores', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const restored = async (bytes: Uint8Array) => restoreFromFile((await w.db.profile(fresh.id))!, bytes, restorePorts(w), hooks());
    expect(await restored(withHeaderFormat(file, 2))).toEqual({ ok: false, reason: 'cannot-open', detail: 'newer' });
    expect(await restored(await withManifestFormat(file, w.guardianSigner, 2))).toEqual({ ok: false, reason: 'cannot-open', detail: 'newer' });
    expect(await restored(withHeaderFormat(file, 0))).toEqual({ ok: false, reason: 'cannot-open' });
    expect(await restored(await withManifestFormat(file, w.guardianSigner, '2'))).toEqual({ ok: false, reason: 'cannot-open' });
    done(await restored(file));
  });
});

describe('export (spec 05 §9)', () => {
  it('builds a file that reads back as this device\'s export for this person, and notes the time', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(SOLO, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    const r = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
    expect(r).toMatchObject({ ok: true, large: false });
    if (!r.ok) return;
    expect(verifyExport(r.bytes, g0.device, g0.person)).toBe(true);
    expect(verifyExport(r.bytes, newDeviceKey(w.rng).pubkey, g0.person)).toBe(false); // another device's file
    expect(verifyExport(r.bytes, g0.device, newDeviceKey(w.rng).pubkey)).toBe(false); // no key for that person
    expect(verifyExport(r.bytes.subarray(0, 9), g0.device, g0.person)).toBe(false); // truncated
    expect(readExportHeader(r.bytes)?.from).toBe(g0.device);
    await noteExported(w.db, w.clock, g0.id);
    expect(await w.db.setting(lastExportKey(g0.id))).toBe(String(w.clock.nowSeconds()));
    await s.close();
  });

  it('is refused while an add-a-child is unfinished, and for a child\'s profile', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(GUARDIAN_ANSWERS);
    const s = await w.open(w.main.runtime, g0);
    w.control.pairHang = true;
    await startAdd(w, s, 'sam', SAM);
    const blocked = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
    expect(blocked).toEqual({ ok: false, reason: 'add-child-unfinished' });
    await s.close();
  });

  it('is refused for a child\'s profile (05 §9: the header goes to guardians and adults), before anything is read', async () => {
    const child = { profile: { role: 'child' } } as unknown as SessionHost;
    const w = familyWorld();
    expect(await makeExport(child, { clock: w.clock, rng: w.rng, app: APP })).toEqual({ ok: false, reason: 'child' });
  });
});

describe('restore into a fresh profile, then recovery (spec 05 §9, 02 §2; 16 "export → restore round trip")', () => {
  it('a blob in the file that does not match its name: everything else is restored, and the person is told how many (spec 05 §9), even after a reload near the end', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const damaged = await withDamagedBlob(file, w.guardianSigner);
    const fresh = await freshDevice(w, g0);
    const crash = (at: string): void => { if (at === 'after-persist:imported') throw new Error('crash'); };
    const first = await restoreFromFile(fresh, damaged, restorePorts(w, { checkpoint: crash, onError: () => undefined }), hooks());
    expect(first.ok).toBe(false);
    const mid = (await w.db.profile(fresh.id))!;
    expect(restoreOf(mid)?.damaged).toBe(1);
    const out = done(await restoreFromFile(mid, damaged, restorePorts(w), hooks()));
    expect(out.damaged).toBe(1);
    const held = await w.store(out.profile).readAll();
    expect(held.blobHashes).toEqual([]);
    expect(held.events.length + held.parked.length).toBeGreaterThan(0);
  }, 60_000);

  it('a whole file says nothing is damaged; a damaged count on the row that is not a count is corrupt', async () => {
    const setup = (damaged: unknown) => ({ setup: { state: 'usedBefore', restore: { phase: 'imported', hash: 'a'.repeat(64), familyId: 'b'.repeat(32), anchor: 'c'.repeat(64), from: 'd'.repeat(64), damaged } } });
    expect(restoreOf(setup(2) as never)?.damaged).toBe(2);
    expect(restoreOf(setup(undefined) as never)?.damaged).toBeUndefined();
    for (const bad of [0, -1, 1.5, '2', null]) expect(() => restoreOf(setup(bad) as never), String(bad)).toThrow();
  });

  it('an export from a device holding a damaged blob is made and reads back, without it, and says how many', async () => {
    const w = familyWorld();
    const { g0 } = await exported(w);
    const s = await w.open(w.main.runtime, g0);
    await w.store(g0).commit({ blobs: { put: [{ sha256: 'ab'.repeat(32), bytes: Uint8Array.of(9), servers: {} }] } });
    const made = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
    expect(made.ok && made.damaged).toBe(1);
    await s.close();
  }, 60_000);

  it('brings every event, blob and the same visible model; one prompt for the export key; the old key is removed by the identity', async () => {
    const w = familyWorld();
    const { g0, file, items, held } = await exported(w);
    const fresh = await freshDevice(w, g0);
    expect(firstRunNeeds(fresh)).toBe('restore');
    const c = counting(w);
    const seen: string[] = [];
    // spec 05 §6 (task 12a): paged catch-up cursors left in the profile describe another store; the restore removes them before it writes the store.
    let left: Uint8Array | null | undefined, kc: ReturnType<FamilyWorld['keyStoreFor']> | null = null;
    const keyStoreFor = (id: string) => (kc = w.keyStoreFor(id));
    const checkpoint = async (at: string) => {
      if (at === 'after-persist:importing') await kc!.put(CATCH_UP_PROGRESS_NAME, new Uint8Array([1, 2, 3]));
      if (at === 'after-restore-call' && left === undefined) left = await kc!.get(CATCH_UP_PROGRESS_NAME);
    };
    const out = done(await restoreFromFile(fresh, file, restorePorts(w, { reconnectSigner: c.reconnectSigner, checkpoint, keyStoreFor }), hooks({ onProgress: (p) => void seen.push(p.phase) })));
    expect(w.errors).toEqual([]);
    expect(left).toBeNull();
    expect(seen[0]).toBe('opening');
    expect(seen).toContain('importing');
    expect(seen.at(-1)).toBe('finishing');
    // The export key was decrypted once; the rest are root locks addressed to the person.
    const keyCt = readExportHeader(file)!.keys.find((k) => k.p === g0.person)!.k;
    expect(c.decrypts.filter((x) => x === keyCt)).toHaveLength(1);
    expect(c.decrypts.length).toBeGreaterThan(1);
    // The profile is a finished one with the family's ids, copied from the file only once the restore was whole.
    expect(readSetup(out.profile)).toMatchObject({ state: 'done' });
    expect(out.profile).toMatchObject({ role: 'adult', name: g0.name, colour: g0.colour, familyId: g0.familyId, anchor: g0.person });
    expect(firstRunNeeds(out.profile)).toBe('none');
    expect(await unfinishedSetups(w.db)).toEqual([]);
    const note = JSON.parse((await w.db.setting(restoreRecoverKey(fresh.id)))!) as { from: string; label: string; platform: string };
    expect(note).toEqual({ from: g0.device, label: 'Restored browser', platform: 'web' });

    const all = await w.store(fresh).readAll();
    const now = [...all.events.map((e) => e.id), ...all.parked.map((e) => e.id)];
    for (const id of held.events) expect(now).toContain(id);
    expect([...all.blobHashes].sort()).toEqual(held.blobs);

    const s = await recovered(w, out.profile);
    try {
      const snap = s.snapshot()!;
      // The same visible model, plus the recovery's own work (the new device and its batches).
      const after = [...snap.model.items.keys()].sort();
      for (const k of items) expect(after).toContain(k);
      expect(snap.model.items.has(itemKey(g0.person, entryItem(2), 'entry'))).toBe(true);
      expect(snap.ledger.devices.get(g0.device)).toMatchObject({ by: 'identity' });
      expect(snap.ledger.devices.get(fresh.device)).toMatchObject({ person: g0.person, selfBound: true });
      // The managing guardian signs the record version that lists the new device and keeps the old one listed for history (02 §2, 01 §3).
      const listed = snap.records.at(-1)!.devices[g0.person] ?? [];
      expect(listed).toContain(fresh.device);
      expect(listed).toContain(g0.device);
      expect(w.errors).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('shows no anchor prompt when the person manages the family; asks for the managing guardian the file names when not (name and short npub), and a "no" stores nothing', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(SOLO, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    // A file whose newest family record is by another managing guardian (the same family id; the person is still listed as a guardian).
    const other = newDeviceKey(w.rng);
    const forged = await s.withHost(async (host) => {
      const snap = host.fathom().snapshot()!;
      const prev = latestRecordEvent(snap)!;
      const rec = snap.records.at(-1)!;
      const text = nextRecord(prev, { managing: other.pubkey, guardians: [{ pubkey: other.pubkey, name: 'Casey', colour: 'orange' }, ...rec.guardians] });
      const ev = await signRecord(fakeSigner({ key: other, clock: w.clock }), text, w.clock.nowSeconds());
      return writeExport({ store: host.store, keyStore: host.keyStore, device: host.device, person: g0.person, record: rec, app: APP, rng: w.rng, clock: w.clock, records: [ev] });
    });
    await s.close();
    const fresh = await freshDevice(w, g0);
    const asked: AnchorChoice[] = [];
    const no = await restoreFromFile(fresh, forged, restorePorts(w), hooks({ confirmAnchor: async (c) => (asked.push(c), false) }));
    expect(no).toEqual({ ok: false, reason: 'declined' });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.managing).toBe(other.pubkey);
    expect(asked[0]!.name).toBe('Casey');
    expect(asked[0]!.shortNpub).toMatch(/^npub1.{7}….{8}$/);
    // Nothing was stored: no progress, the store is empty, and Remove is still offered (01 §4: until a restore has brought family data in).
    const row = (await w.db.profile(fresh.id))!;
    expect(restoreOf(row)).toBeNull();
    expect((await w.store(fresh).readAll()).events).toHaveLength(0);
    expect(canRemoveSetup(row, false)).toBe(true);
    // A "yes" takes the named key as the anchor (and nothing else): the restored profile trusts the record that key signed (05 §9).
    const yes = done(await restoreFromFile(fresh, forged, restorePorts(w), hooks({ confirmAnchor: async () => true })));
    expect(yes.profile.anchor).toBe(other.pubkey);
    expect(readSetup(yes.profile)).toMatchObject({ state: 'done' });
  });

  it('anchorOf: the person when a record names them managing guardian, else the newest record\'s managing guardian', () => {
    const rec = (managing: string, version: number) => ({ managing, version }) as never;
    expect(anchorOf([], 'a')).toBeNull();
    expect(anchorOf([rec('b', 3), rec('a', 1)], 'a')).toEqual({ anchor: 'a', self: true });
    expect(anchorOf([rec('b', 3), rec('c', 1)], 'a')).toEqual({ anchor: 'b', self: false });
  });

  it('resumes after a simulated reload: at the first call, and with root locks left (a small budget), and the anchor is not asked again', async () => {
    const w = familyWorld();
    const { g0, file, held } = await exported(w, { answers: GUARDIAN_ANSWERS, withChild: true });
    const fresh = await freshDevice(w, g0);
    // Crash right after the first `restore` call; one lock per call leaves locks for the next.
    let crashed = 0;
    const crash = (point: string): void => {
      if (point === 'after-restore-call' && crashed === 0) {
        crashed++;
        throw new Error('crash: the page went away');
      }
    };
    const first = await restoreFromFile(fresh, file, restorePorts(w, { checkpoint: crash }), hooks({ budget: 1 }));
    expect(first).toMatchObject({ ok: false, reason: 'refused', detail: 'setup-problem' });
    expect(crashed).toBe(1);
    // The row says it is a restore under way and not a finished profile; the registry has no family id yet, and the progress names the file.
    const mid = (await w.db.profile(fresh.id))!;
    expect(restoreOf(mid)).toMatchObject({ phase: 'importing', anchor: g0.person });
    expect(mid.familyId).toBeUndefined();
    expect(readSetup(mid)).toMatchObject({ state: 'usedBefore' });
    // "Reload": new ports, same device. The person picks the file again; the export key is decrypted again (once more, in this page's life).
    const c = counting(w);
    const second = done(await restoreFromFile(mid, file, restorePorts(w, { reconnectSigner: c.reconnectSigner }), hooks({ budget: 1 })));
    const keyCt = readExportHeader(file)!.keys.find((k) => k.p === g0.person)!.k;
    expect(c.decrypts.filter((x) => x === keyCt)).toHaveLength(1);
    expect(readSetup(second.profile)).toMatchObject({ state: 'done' });
    const all = await w.store(fresh).readAll();
    const now = [...all.events.map((e) => e.id), ...all.parked.map((e) => e.id)];
    for (const id of held.events) expect(now).toContain(id);
    expect(second.profile).toMatchObject({ role: 'guardian', familyId: g0.familyId });
    const s = await recovered(w, second.profile);
    expect(s.snapshot()!.ledger.devices.get(g0.device)).toMatchObject({ by: 'identity' });
    await s.close();
  });

  it('a restore whose calls run out before every root lock was tried stops as stuck, never as imported (R4-05)', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w, { answers: GUARDIAN_ANSWERS, withChild: true });
    const fresh = await freshDevice(w, g0);
    // Every call answers that locks are left, one fewer each time (so the loop never sees them stuck): the call limit is what ends it.
    let first: Record<string, unknown> | null = null, calls = 0;
    restoreCalls.fake = async (actual, args) => { calls++; first ??= (await actual(...(args as never[]))) as Record<string, unknown>; return { ...first, remainingLocks: 1_000_000 - calls }; };
    try {
      expect(await restoreFromFile(fresh, file, restorePorts(w), hooks({ budget: 1 }))).toMatchObject({ ok: false, reason: 'refused', detail: 'locks-stuck' });
      expect(first).toMatchObject({ ok: true });
      expect(restoreOf((await w.db.profile(fresh.id))!)).toMatchObject({ phase: 'importing' });
    } finally { restoreCalls.fake = null; }
  });

  it('a crash between "imported" and "done" is finished on the next run without the file', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const crash = (point: string): void => {
      if (point === 'after-persist:imported') throw new Error('crash');
    };
    expect(await restoreFromFile(fresh, file, restorePorts(w, { checkpoint: crash }), hooks())).toMatchObject({ ok: false });
    const mid = (await w.db.profile(fresh.id))!;
    expect(restoreOf(mid)).toMatchObject({ phase: 'imported' });
    // The marker is cleared and the store holds the family: the file is no longer needed, and a different file is not taken over it either.
    const c = counting(w);
    // Nothing from the file is used any more, so it is not asked for: a file lost (or garbage) in this small window does not strand the person.
    const out = done(await restoreFromFile(mid, new Uint8Array(), restorePorts(w, { reconnectSigner: c.reconnectSigner }), hooks()));
    expect(c.decrypts).toHaveLength(0);
    expect(readSetup(out.profile)).toMatchObject({ state: 'done' });
  });

  it('plain refusals: not a file, a missing profile, a re-key row, another file over a partial import, and a profile that is already done', async () => {
    const w = familyWorld();
    const { g0, file, file2 } = await exported(w, { answers: GUARDIAN_ANSWERS, withChild: true });
    const fresh = await freshDevice(w, g0);
    expect(await restoreFromFile(fresh, new Uint8Array([1, 2, 3]), restorePorts(w), hooks())).toEqual({ ok: false, reason: 'cannot-open' });
    expect(await restoreFromFile({ id: 'f'.repeat(32) }, file, restorePorts(w), hooks())).toEqual({ ok: false, reason: 'no-profile' });
    // plan Task 20: check `rekeyOf(row)` before any file restore.
    const rk = await createProfile(w.db, { rng: w.rng, clock: w.clock }, {
      person: newDeviceKey(w.rng).pubkey,
      device: newDeviceKey(w.rng).pubkey,
      role: 'adult',
      name: 'Re-key',
      colour: 'teal',
      setup: { v: 1, seq: 0, state: 'usedBefore', rekey: { step: 'pairing', oldId: 'a'.repeat(32), oldDevice: 'b'.repeat(64) } },
    });
    expect(await restoreFromFile(rk, file, restorePorts(w), hooks())).toEqual({ ok: false, reason: 'rekey-under-way' });
    // A restore of one file stopped half-way (a root lock left): another file is not taken over it.
    const crash = (point: string): void => {
      if (point === 'after-restore-call') throw new Error('crash');
    };
    await restoreFromFile(fresh, file, restorePorts(w, { checkpoint: crash }), hooks({ budget: 1 }));
    const mid = (await w.db.profile(fresh.id))!;
    expect(await restoreFromFile(mid, file2, restorePorts(w), hooks())).toEqual({ ok: false, reason: 'not-empty' });
    // The first file still finishes it, and a finished profile takes no file.
    const out = done(await restoreFromFile(mid, file, restorePorts(w), hooks()));
    expect(await restoreFromFile(out.profile, file, restorePorts(w), hooks())).toEqual({ ok: false, reason: 'not-restorable' });
  });

  it('names another device the record still lists before the recovery (02 §2), touches nothing until the person answers, and can then be given up', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w, { otherDevice: true });
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const s = await w.open(w.main.runtime, out.profile);
    expect(await resumeRecovery(s, { db: w.db, clock: w.clock })).toBe(true); await s.settled();
    const other = s.snapshot()!.records.at(-1)!.devices[g0.person]!.find((d) => d !== g0.device)!;
    expect(readRestoreWait(s.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail)).toEqual({ kind: 'device', device: other, label: '', children: [], others: false });
    expect(s.snapshot()!.ledger.devices.get(g0.device)?.by).toBeNull(); expect(s.state().finishingRestore).toBe(true);
    await s.close();
    // It authored nothing in the family's name, so it can be given up: keys, database and row go, and My Signet is named.
    const gone = await abandonRestore(restorePorts(w), fresh.id);
    expect(gone).toMatchObject({ ok: true, disconnect: { clientPubkey: expect.not.stringMatching(fresh.device) as unknown as string } });
    expect(await w.db.profile(fresh.id)).toBeNull();
    expect(w.deletedStores).toContain(fresh.device);
    expect(await abandonRestore(restorePorts(w), fresh.id)).toEqual({ ok: false, reason: 'no-profile' });
  });

  it('removes that device with the recovery once the person says it is gone, and keeps the answer when the app closes in between', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w, { otherDevice: true });
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const s = await w.open(w.main.runtime, out.profile);
    await resumeRecovery(s, { db: w.db, clock: w.clock }); await s.settled();
    const wait = readRestoreWait(s.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail)!;
    if (wait.kind !== 'device') throw new Error('not asked about the device');
    const raw = JSON.parse((await w.db.setting(restoreRecoverKey(fresh.id)))!) as object;
    await s.close();
    await w.db.putSetting(restoreRecoverKey(fresh.id), JSON.stringify({ ...raw, gone: [wait.device, 'not a key'] }));
    const again = await recovered(w, out.profile), ledger = again.snapshot()!.ledger;
    expect(ledger.identityCuts(wait.device, g0.person)).toEqual(['0']);
    expect(ledger.devices.get(g0.device)?.by).toBe('identity'); expect(ledger.devices.get(fresh.device)).toMatchObject({ person: g0.person, cut: null });
    expect(again.state().finishingRestore).toBe(false);
    await again.close();
  });

  it('giving up repeated after the keys went (a native vault says `Destroyed`) finishes', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w, { otherDevice: true });
    const fresh = await freshDevice(w, g0);
    done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const ports = restorePorts(w), keyStoreFor = ports.keyStoreFor;
    const gone = await abandonRestore({ ...ports, keyStoreFor: (id) => Object.assign(keyStoreFor(id), { destroy: () => Promise.reject(Object.assign(new Error('gone'), { name: 'Destroyed' })) }) }, fresh.id);
    expect(gone).toMatchObject({ ok: true });
    expect(await w.db.profile(fresh.id)).toBeNull();
  });
});

describe('recovery after a restore (spec 02 §2, 03 §3)', () => {
  it('waits while the signer is asleep, is registered again on the next open, and clears the note only when done', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const beforeDispatch = w.guardianSigner.count('sign_event');
    w.guardianSigner.asleep();
    const s = await w.open(w.main.runtime, out.profile);
    expect(await resumeRecovery(s, { db: w.db, clock: w.clock })).toBe(true);
    await until(() => s.state().scheduler.waiting.some((x) => x.what === RECOVERY_ID), 'the recovery is waiting for the signer');
    expect(await w.db.setting(restoreRecoverKey(fresh.id))).not.toBeNull();
    await until(() => w.guardianSigner.count('sign_event') > beforeDispatch, 'the asleep signature request was actually dispatched');
    await s.close();
    w.guardianSigner.wake();
    // A dispatched request retains its persisted five-minute retry window across close.
    await w.clock.advance(300_000);
    let told = 0;
    const s2 = await recovered(w, (await w.db.profile(fresh.id))!, () => void told++);
    expect(told).toBe(1); // the shell starts offering to list members' devices only now
    expect(s2.snapshot()!.ledger.devices.get(g0.device)).toMatchObject({ by: 'identity' });
    // Once done there is nothing to register on the next open.
    await s2.close();
    const s3 = await w.open(w.main.runtime, (await w.db.profile(fresh.id))!);
    expect(await resumeRecovery(s3, { db: w.db, clock: w.clock })).toBe(false);
    await s3.close();
  });
});

describe('the restore finishes before anything is saved (spec 01 §4 "Resuming, in detail")', () => {
  it('holds new saves while the recovery note is set: the session says it is finishing the restore from the first moment, core refuses a save, and it lifts when the recovery is done', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const beforeDispatch = w.guardianSigner.count('sign_event');
    w.guardianSigner.asleep();
    const s = await w.open(w.main.runtime, out.profile);
    // Set at open, before anything else has run: an editor can never open in a gap.
    expect(s.state().finishingRestore).toBe(true);
    const seen: boolean[] = [];
    s.subscribe((st) => void seen.push(st.finishingRestore));
    expect(await resumeRecovery(s, { db: w.db, clock: w.clock })).toBe(true);
    await until(() => s.state().scheduler.waiting.some((x) => x.what === RECOVERY_ID), 'the recovery waits for the signer');
    expect(s.state().finishingRestore).toBe(true);
    // Why the hold exists: this device is bound to nobody yet, so core does not accept what it writes.
    await until(() => w.guardianSigner.count('sign_event') > beforeDispatch, 'the asleep signature request was actually dispatched');
    await s.close();
    w.guardianSigner.wake();
    // A dispatched request retains its persisted five-minute retry window across close.
    await w.clock.advance(300_000);
    const s2 = await w.open(w.main.runtime, (await w.db.profile(fresh.id))!);
    expect(s2.state().finishingRestore).toBe(true);
    let done2 = 0;
    s2.subscribe((st) => !st.finishingRestore && void done2++);
    expect(await resumeRecovery(s2, { db: w.db, clock: w.clock, onError: (e) => w.errors.push(e) })).toBe(true);
    await s2.settled();
    await until(async () => (await w.db.setting(restoreRecoverKey(fresh.id))) === null, 'the recovery finished');
    await s2.settled();
    expect(s2.state().finishingRestore).toBe(false);
    expect(await w.db.setting(restoreRecoverKey(fresh.id))).toBeNull();
    expect((await s2.fathom().save(entry(g0.person, 41, 'written in time'))).ok).toBe(true);
    await s2.close();
    // The next open has nothing to finish.
    const s3 = await w.open(w.main.runtime, (await w.db.profile(fresh.id))!);
    expect(s3.state().finishingRestore).toBe(false);
    expect(await resumeRecovery(s3, { db: w.db, clock: w.clock })).toBe(false);
    expect(s3.state().finishingRestore).toBe(false);
    await s3.close();
  });

  it('is needed: before the recovery a save by the restored device is not accepted (the fact is parked as an unknown device)', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const s = await w.open(w.main.runtime, out.profile);
    expect(s.state().finishingRestore).toBe(true);
    expect(await s.fathom().save(entry(g0.person, 40, 'written too early'))).toMatchObject({ ok: false, reason: 'refused', detail: 'parked:unknown-device' });
    await s.close();
  });

  it('a wrapping image with bad bytes reads as a lost key, and refuses as corrupt set-up rather than a problem to try again (spec 15 §4)', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0), ports = restorePorts(w), onError = vi.fn();
    const db = new Proxy(ports.db, { get: (target, name, receiver) => name === 'profile' ? async () => { throw Object.assign(new Error('key lost'), { name: 'KeyLost' }); } : Reflect.get(target, name, receiver) });
    expect(await restoreFromFile(fresh, file, { ...ports, db, onError } as never, hooks())).toEqual({ ok: false, reason: 'refused', detail: 'corrupt-setup' });
    expect(onError).not.toHaveBeenCalled();
  });
  it('a recovery note that cannot be read is an error that keeps saves held, never silence', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    await w.db.putSetting(restoreRecoverKey(fresh.id), '{"from": 7}');
    expect(readRecoverNote('{"from": 7}')).toBe('corrupt');
    expect(readRecoverNote('not json')).toBe('corrupt');
    expect(readRecoverNote(null)).toBeNull();
    const s = await w.open(w.main.runtime, out.profile);
    expect(await resumeRecovery(s, { db: w.db, clock: w.clock })).toBe(true);
    await until(() => s.state().scheduler.waiting.some((x) => x.what === RECOVERY_ID && x.detail === 'corrupt-setup'), 'the corrupt note is reported');
    expect(s.state().finishingRestore).toBe(true);
    await s.close();
  });

  it('a note that cannot be read does not hold a profile whose recovery is in fact done: this device is bound and the file\'s device is gone, so the note is cleared (01 §4, 02 §2)', async () => {
    for (const bad of [(g0: ProfileRow) => '{"from": 7}', (g0: ProfileRow) => JSON.stringify({ from: g0.device, label: 5 }), () => 'not json']) {
      const w = familyWorld();
      const { g0, file } = await exported(w);
      const fresh = await freshDevice(w, g0);
      const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
      await (await recovered(w, out.profile)).close(); // the recovery has run: this device is bound, the file's device is removed
      await w.db.putSetting(restoreRecoverKey(out.profile.id), bad(g0));
      const s = await w.open(w.main.runtime, out.profile);
      expect(s.state().finishingRestore).toBe(true);
      const onDone = vi.fn();
      expect(await resumeRecovery(s, { db: w.db, clock: w.clock }, onDone)).toBe(true);
      await until(async () => (await w.db.setting(restoreRecoverKey(out.profile.id))) === null, 'the note is cleared');
      await s.settled();
      expect(s.state().finishingRestore).toBe(false);
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(s.state().scheduler.waiting.some((x) => x.what === RECOVERY_ID)).toBe(false);
      await s.close();
    }
  });

  it('a note that cannot be read is not cleared while a device of the person is still live: the file\'s device when it is named, or any ledger-bound device when it is not (02 §2)', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const s = await recovered(w, out.profile); // this device is bound and the file's device (g0.device) is removed by the identity
    const real = s.fathom();
    const snap = real.snapshot()!;
    const named = JSON.stringify({ from: g0.device, label: 5 });
    const moot = (raw: string, devices: typeof snap.ledger.devices = snap.ledger.devices) =>
      s.withHost(async (host) => corruptNoteMoot({ ...host, fathom: () => ({ ...real, snapshot: () => ({ ...snap, ledger: { ...snap.ledger, devices } }) }) as typeof real }, raw));
    // As it stands both readings say the recovery is done.
    expect(await moot(named)).toBe(true);
    expect(await moot('not json')).toBe(true);
    // The named device is live again in the ledger: not done.
    const live = new Map(snap.ledger.devices);
    live.set(g0.device, { ...snap.ledger.devices.get(g0.device)!, by: null } as never);
    expect(await moot(named, live)).toBe(false);
    // Nothing names the file's device, and the ledger binds a device of the person that the record does not list: not done.
    const unlisted = newDeviceKey(w.rng).pubkey;
    expect((snap.records.at(-1)!.devices[g0.person] ?? []).includes(unlisted)).toBe(false);
    const bound = new Map(snap.ledger.devices);
    bound.set(unlisted, { person: g0.person, by: null, bindingL: '1' } as never);
    expect(await moot('{"from": 7}', bound)).toBe(false);
    expect(await moot('not json', bound)).toBe(false);
    // The same unlisted device does not matter when the note names another device that is gone.
    expect(await moot(named, bound)).toBe(true);
    await s.close();
  });

  it('an unreadable note on a device that is not bound yet stays held and offers a way out: Try again changes nothing, and Stop finishing clears the note (01 §4)', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    await w.db.putSetting(restoreRecoverKey(fresh.id), '{"from": 7}');
    const s = await w.open(w.main.runtime, out.profile);
    const onDone = vi.fn();
    expect(await resumeRecovery(s, { db: w.db, clock: w.clock }, onDone)).toBe(true);
    const corrupt = () => s.state().scheduler.waiting.some((x) => x.what === RECOVERY_ID && x.detail === 'corrupt-setup');
    await until(corrupt, 'the corrupt note is reported');
    s.retry(); // Try again: this device is not bound, so nothing is done
    await s.settled();
    expect(corrupt()).toBe(true);
    expect(await w.db.setting(restoreRecoverKey(fresh.id))).toBe('{"from": 7}');
    expect(s.state().finishingRestore).toBe(true);
    expect(onDone).not.toHaveBeenCalled();
    // Stop finishing: only an unreadable note can be given up.
    expect(await stopFinishingRestore(s, { db: w.db })).toBe(true);
    expect(await w.db.setting(restoreRecoverKey(fresh.id))).toBeNull();
    expect(s.state().finishingRestore).toBe(false);
    await until(() => onDone.mock.calls.length === 1 && !s.state().scheduler.waiting.some((x) => x.what === RECOVERY_ID), 'the registered round ends');
    expect(await stopFinishingRestore(s, { db: w.db })).toBe(false); // nothing left to stop
    await s.close();
  });

  it('Stop finishing is refused for a note that can be read: it still says what to finish', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const note = (await w.db.setting(restoreRecoverKey(fresh.id)))!;
    const s = await w.open(w.main.runtime, out.profile);
    expect(await stopFinishingRestore(s, { db: w.db })).toBe(false);
    expect(await w.db.setting(restoreRecoverKey(fresh.id))).toBe(note);
    expect(s.state().finishingRestore).toBe(true);
    await s.close();
  });

  it('checks again right before the recovery: a device of the person that the record lists by then is not removed, and the refusal is shown', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const s = await w.open(w.main.runtime, out.profile);
    // After the restore finished, the record changed (a version from another profile of the family) and now lists a second live device of the person.
    const other = newDeviceKey(w.rng).pubkey;
    const note = readRecoverNote((await w.db.setting(restoreRecoverKey(fresh.id)))!);
    if (note === null || note === 'corrupt') throw new Error('no note');
    const real = s.fathom();
    const snap = real.snapshot()!;
    const rec = snap.records.at(-1)!;
    const changed = { ...snap, records: [...snap.records.slice(0, -1), { ...rec, devices: { ...rec.devices, [g0.person]: [...(rec.devices[g0.person] ?? []), other] } }] };
    let recoverCalls = 0;
    const seen = { ...real, snapshot: () => changed, recover: (...a: Parameters<typeof real.recover>) => (recoverCalls++, real.recover(...a)) } as typeof real;
    const outcome = await s.withHost((host) => recoverRestored({ ...host, fathom: () => seen }, { db: w.db, clock: w.clock }, note, new AbortController().signal));
    expect(outcome.status === 'refused' && readRestoreWait(outcome.detail)).toMatchObject({ kind: 'device', device: other });
    // Core's recovery was never called (it would have removed that device), nothing was bound, and the note is still there.
    expect(recoverCalls).toBe(0);
    expect(real.snapshot()!.ledger.devices.get(fresh.device)?.person).toBeUndefined();
    expect(await w.db.setting(restoreRecoverKey(fresh.id))).not.toBeNull();
    // Without the extra device the same call recovers.
    const fine = await s.withHost((host) => recoverRestored(host, { db: w.db, clock: w.clock }, note, new AbortController().signal));
    expect(fine).toEqual({ status: 'done' });
    await s.close();
  });
});

describe('a device of the person that the record doesn\'t list (spec 02 §2 "Another device")', () => {
  it('is asked about like a listed one, after those; the last eight added by name and the rest by their number, once, and one that turns up after that goes with them unasked', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0), out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks())), s = await w.open(w.main.runtime, out.profile), real = s.fathom(), snap = real.snapshot()!;
    const key = (n: number): string => (n + 16).toString(16).repeat(32), listed = key(99), inRecord = [listed], unlisted = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), calls: (readonly string[] | undefined)[] = [];
    let answer: Awaited<ReturnType<typeof real.recover>> = { ok: false, reason: 'waiting-for-signer' };
    const record = snap.records.at(-1)!, at = () => ({ ...snap, records: [{ ...record, devices: { ...record.devices, [g0.person]: [...record.devices[g0.person]!, ...inRecord] } }],
      ledger: Object.create(snap.ledger, { devices: { value: new Map<string, object>([...snap.ledger.devices, ...[...unlisted].map((n) => [key(n), { person: g0.person, by: null, cut: null, cuts: [], bindingL: String(n), bindingFactId: '' }] as const)]) } }) as typeof snap.ledger });
    const seen = { ...real, snapshot: at, recover: async (_: unknown, o: { asked?: readonly string[] }) => (calls.push(o.asked), answer) } as unknown as typeof real, ports = { db: w.db, clock: w.clock };
    const round = async (): Promise<RestoreWait | null> => {
      const o = await s.withHost(async (host) => recoverRestored({ ...host, fathom: () => seen }, ports, readRecoverNote((await w.db.setting(restoreRecoverKey(fresh.id)))!) as RecoverNote, new AbortController().signal));
      return o.status === 'refused' ? readRestoreWait(o.detail) : null;
    };
    const asked: unknown[] = []; for (let wait = await round(); wait !== null; wait = await round()) { asked.push(wait.kind === 'device' ? [wait.device, wait.unconfirmed === true] : wait.kind === 'stay' ? wait.more : wait.kind); expect(calls).toEqual([]); await goOnWithRestore(s, { db: w.db }, wait); }
    expect(asked).toEqual([[listed, false], ...[10, 9, 8, 7, 6, 5, 4, 3].map((n) => [key(n), true]), [key(2), key(1)]]);
    expect(calls).toEqual([expect.arrayContaining([g0.device, listed, ...[...unlisted].map(key)])]);
    unlisted.add(11); expect(await round()).toBeNull(); expect(calls.at(-1)).toContain(key(11));
    // One that the record comes to list is asked about by name, however many were agreed to.
    inRecord.push(key(98)); expect(await round()).toMatchObject({ kind: 'device', device: key(98) }); inRecord.pop();
    // One that core finds in the round itself: noted, and the round begins again.
    answer = { ok: false, reason: 'waiting-for-signer', moved: true, unasked: [key(12)] }; expect(await round()).toBeNull(); expect((readRecoverNote((await w.db.setting(restoreRecoverKey(fresh.id)))!) as RecoverNote).gone).toContain(key(12));
    // A listed one is asked about whenever it comes.
    answer = { ok: false, reason: 'waiting-for-signer', moved: true, unasked: [key(99)] }; await w.db.putSetting(restoreRecoverKey(fresh.id), JSON.stringify({ from: g0.device, label: 'New phone', platform: 'web', later: true }));
    expect(await round()).toMatchObject({ kind: 'device', device: listed }); await s.close();
  });
  it('is asked about, once the person agreed that what still arrives may be cut, only where core says that it would count', async () => {
    const w = familyWorld(), { g0, file } = await exported(w), fresh = await freshDevice(w, g0), out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks())), s = await w.open(w.main.runtime, out.profile), real = s.fathom(), snap = real.snapshot()!, other = 'ab'.repeat(32), calls: unknown[] = [];
    const ledger = Object.create(snap.ledger, { devices: { value: new Map<string, object>([...snap.ledger.devices, [other, { person: g0.person, by: null, cut: null, cuts: [], bindingL: '1', bindingFactId: '' }]]) } }) as typeof snap.ledger; let answer: object = { ok: false, reason: 'waiting-for-signer' };
    const round = () => s.withHost((host) => recoverRestored({ ...host, fathom: () => ({ ...real, snapshot: () => ({ ...snap, ledger }), recover: async (_: unknown, o: object) => (calls.push(o), answer) }) as unknown as typeof real }, { db: w.db, clock: w.clock }, { from: g0.device, label: 'New phone', platform: 'web', later: true }, new AbortController().signal));
    expect(await round()).toEqual({ status: 'waiting', cause: 'signer' }); expect(calls).toEqual([expect.objectContaining({ asked: [g0.device], dropLater: true })]);
    answer = { ok: false, reason: 'waiting-for-signer', moved: true, unasked: [other] }; const o = await round(); expect(o.status === 'refused' && readRestoreWait(o.detail)).toMatchObject({ kind: 'device', device: other, unconfirmed: true }); await s.close();
  });
});

describe('what a restore keeps (spec 05 §9; review L4, L11)', () => {
  it('a family with a child brings the child\'s vault root with it, and the restored guardian holds it', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w, { answers: GUARDIAN_ANSWERS, withChild: true });
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks({ budget: 1 })));
    expect(out.profile.role).toBe('guardian');
    const s = await recovered(w, out.profile);
    try {
      const record = s.snapshot()!.records.at(-1)!;
      expect(record.children.length).toBe(1);
      const childVault = record.vaults.find((v) => v.pubkey === record.children[0]!.pubkey);
      expect(childVault, 'the record lists the child\'s vault').toBeDefined();
      for (const v of record.vaults) {
        const bytes = await s.withHost((host) => host.keyStore.get(rootKeyName(v.vaultId, v.rootFp)));
        expect(bytes?.length, `root of vault ${v.vaultId}`).toBe(32);
        expect(rootFingerprint([...bytes!].map((b) => b.toString(16).padStart(2, '0')).join('')), `fingerprint of vault ${v.vaultId}`).toBe(v.rootFp);
      }
      expect(w.errors).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('the role is a guardian\'s for a family with a child or a second guardian, an adult\'s for a family of one', () => {
    const g = (n: number) => Array.from({ length: n }, (_, i) => ({ pubkey: String(i) }));
    const rec = (guardians: number, children: number) => ({ guardians: g(guardians), children: g(children) }) as never;
    expect(restoredRole(rec(1, 0))).toBe('adult');
    expect(restoredRole(rec(1, 1))).toBe('guardian');
    expect(restoredRole(rec(2, 0))).toBe('guardian');
  });
});

describe('size warning before an in-memory export', () => {
  it('counts UTF-8 bytes, line breaks and a duplicate parked event just once', async () => {
    const store = memoryStore();
    const row = { id: 'a', wire: 'é', author: 'b', reason: 'later', since: 1, nextRetry: null };
    vi.spyOn(store, 'readAll').mockResolvedValue({
      events: [{ ...row, kind: 1, authored: true, c: null, v: null, storedAt: 1 }],
      parked: [row, { ...row, id: 'c', wire: '風' }],
      outbox: [],
      blobHashes: [],
    });
    expect(await measureContents(store)).toBe(7);
  });

  it('measures held attachments in bounded metadata reads without opening the payloads', async () => {
    const store = memoryStore();
    const blobs = Array.from({ length: 513 }, (_, i) => ({ sha256: String(i).padStart(64, '0'), bytes: new Uint8Array(16 + i), servers: {} }));
    await store.commit({ blobs: { put: blobs } });
    const metadata = vi.spyOn(store, 'blobMetadata');
    const read = vi.spyOn(store, 'blob');
    expect(await measureContents(store)).toBe(blobs.reduce((n, row) => n + row.bytes.length, 0));
    expect(read).not.toHaveBeenCalled();
    expect(metadata.mock.calls.flatMap(([hashes]) => hashes)).toEqual(blobs.map((b) => b.sha256));
    expect(metadata.mock.calls.every(([hashes]) => hashes.length <= 256)).toBe(true);
  });

  it('can still measure the stored bytes if the derived sizes are missing, invalid or unreadable', async () => {
    const store = memoryStore();
    await store.commit({ blobs: { put: [
      { sha256: 'a', bytes: new Uint8Array(11), servers: {} },
      { sha256: 'b', bytes: new Uint8Array(17), servers: {} },
    ] } });
    const a = { sha256: 'a', size: 11, servers: {} };
    const meta = vi.spyOn(store, 'blobMetadata');
    meta.mockResolvedValueOnce([a]);
    expect(await measureContents(store)).toBe(28);
    meta.mockResolvedValueOnce([a, { ...a, sha256: 'b', size: -1 }]);
    expect(await measureContents(store)).toBe(28);
    meta.mockResolvedValueOnce([a, a]);
    expect(await measureContents(store)).toBe(28);
    meta.mockRejectedValueOnce(new Error('Size index unavailable'));
    expect(await measureContents(store)).toBe(28);
    expect(meta).toHaveBeenCalledTimes(4);
  });
});

describe('export read-back (spec 05 §9 "reads the result back and verifies it"; review L3)', () => {
  it('is not held up by this device\'s own notices of removals, which no file holds', async () => {
    const w = familyWorld(), g0 = await w.setUpGuardian(SOLO, { lock: false }), s = await w.open(w.main.runtime, g0), by = newDeviceKey(w.rng);
    const notice = sealRemovalNotice(signDeterministic({ kind: 4469, created_at: 1_800_000_000, tags: [['p', 'ab'.repeat(32)], ['cut', '0'], ['app', 'fathom']], content: '' }, by.secretKey), 'ab'.repeat(16), by, 1_800_000_000, w.rng);
    expect(await s.withHost(async (host) => {
      await host.store.commit({ events: { put: [{ id: notice.id, wire: wireJson(notice), kind: notice.kind, author: notice.pubkey, v: null, c: null, authored: false, storedAt: 1_800_000_000 }] } });
      const made = await makeExport(host, { clock: w.clock, rng: w.rng, app: APP });
      return made.ok && await readBackExport(made.bytes, host.store, host.device, host.profile.person);
    })).toBe(true);
    await s.close();
  });

  it('opens the body with the device\'s own key and counts the events and blobs; a garbled body, a missing blob and another person fail', async () => {
    const w = familyWorld();
    const g0 = await w.setUpGuardian(SOLO, { lock: false });
    const s = await w.open(w.main.runtime, g0);
    await w.store(g0).commit({ blobs: { put: [{ sha256: await sha(BLOB), bytes: BLOB, servers: {} }] } });
    const res = await s.withHost(async (host) => {
      const made = await makeExport(host, { clock: w.clock, rng: w.rng, app: APP });
      if (!made.ok) throw new Error(`export refused: ${made.reason}`);
      const good = await readBackExport(made.bytes, host.store, host.device, host.profile.person);
      const garbled = made.bytes.slice();
      garbled[garbled.length - 20] = (garbled[garbled.length - 20] ?? 0) ^ 0xff;
      const bad = await readBackExport(garbled, host.store, host.device, host.profile.person);
      const truncated = await readBackExport(made.bytes.subarray(0, made.bytes.length - 40), host.store, host.device, host.profile.person);
      const stranger = await readBackExport(made.bytes, host.store, host.device, newDeviceKey(w.rng).pubkey);
      // A blob that arrived after the file was made is not in it: the counts differ.
      await host.store.commit({ blobs: { put: [{ sha256: await sha(new Uint8Array([1, 2, 3])), bytes: new Uint8Array([1, 2, 3]), servers: {} }] } });
      const missing = await readBackExport(made.bytes, host.store, host.device, host.profile.person);
      return { good, bad, truncated, stranger, missing, size: await measureContents(host.store) };
    });
    expect(res).toMatchObject({ good: true, bad: false, truncated: false, stranger: false, missing: false });
    expect(res.size).toBeGreaterThan(BLOB.length); // the blob's bytes and the event lines of this profile, not the site
    await s.close();
  });
});

describe('a re-key of a restored profile whose recovery has not finished (spec 15 §4, 05 §4; review M3)', () => {
  const PIN = '123456';
  const rekeyPorts = (w: FamilyWorld, o: Partial<RekeyPorts> = {}): RekeyPorts => ({
    db: w.db,
    locks: w.locks,
    clock: w.clock,
    rng: w.rng,
    keyStoreFor: w.keyStoreFor,
    openStore: w.familyPorts.openStore,
    deleteStore: w.familyPorts.deleteStore,
    pairSigner: w.signInPorts.pairSigner,
    reconnectSigner: w.main.ports.reconnectSigner,
    checkAllowAlways: w.signInPorts.checkAllowAlways,
    onError: (e) => w.errors.push(e),
    ...o,
  });

  /** A restored profile whose recovery waited for a sleeping signer, and whose lock is then forgotten. */
  async function stuck(w: FamilyWorld) {
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    w.guardianSigner.asleep();
    const s = await w.open(w.main.runtime, out.profile);
    expect(await resumeRecovery(s, { db: w.db, clock: w.clock })).toBe(true);
    await until(() => s.state().scheduler.waiting.some((x) => x.what === RECOVERY_ID), 'the recovery waits for the signer');
    await s.close();
    w.guardianSigner.wake();
    w.pins.set(out.profile.id, PIN); // the lock is forgotten (test PIN 123456)
    return { g0, restored: out.profile, note: (await w.db.setting(restoreRecoverKey(out.profile.id)))! };
  }

  it('carries the note, replaces the device the file came from and not the restored key (which never bound), and completes the recovery; the new profile has nothing left to finish', async () => {
    const w = familyWorld();
    const { g0, restored, note } = await stuck(w);
    const uris: string[] = [];
    const run = (p: RekeyPorts) => rekeyProfile(restored, p, { onUri: (u) => void uris.push(u) });
    // A crash right after the recovery stored its work: the new row holds the carried note.
    let crashed = false;
    const first = await run(rekeyPorts(w, { checkpoint: (pt) => { if (pt === 'after-recovered' && !crashed) { crashed = true; throw new Error('crash'); } } }));
    expect(first.ok).toBe(false);
    const row = (await w.db.profiles()).find((p) => p.id !== restored.id)!;
    expect(row.person).toBe(g0.person);
    expect(await w.db.setting(restoreRecoverKey(row.id))).toBe(note);
    w.errors.length = 0; // the simulated crash was reported once
    const done2 = await run(rekeyPorts(w));
    if (!done2.ok) throw new Error(`re-key did not finish: ${JSON.stringify(done2)}`);
    expect(w.errors).toEqual([]);
    // One profile for the person; the restored one, its settings and its database are gone; neither profile has a recovery left.
    const rows = (await w.db.profiles()).filter((p) => p.person === g0.person);
    expect(rows.map((p) => p.id)).toEqual([row.id]);
    expect(await w.db.setting(restoreRecoverKey(restored.id))).toBeNull();
    expect(await w.db.setting(restoreRecoverKey(row.id))).toBeNull();
    expect(readSetup(rows[0]!)).toMatchObject({ state: 'done' });
    const s = await w.open(w.main.runtime, rows[0]!);
    try {
      expect(s.state().finishingRestore).toBe(false);
      expect(await resumeRecovery(s, { db: w.db, clock: w.clock })).toBe(false);
      const snap = s.snapshot()!;
      // The device the file came from is removed by the identity; the new device is bound; the restored (never bound) key was never named.
      expect(snap.ledger.devices.get(g0.device)).toMatchObject({ by: 'identity', person: g0.person });
      expect(snap.ledger.devices.get(rows[0]!.device)).toMatchObject({ person: g0.person, selfBound: true });
      expect(snap.ledger.devices.get(restored.device)?.person).toBeUndefined();
      const listed = snap.records.at(-1)!.devices[g0.person] ?? [];
      expect(listed).toContain(rows[0]!.device);
      expect(listed).toContain(g0.device);
      expect(listed).not.toContain(restored.device);
      expect((await s.fathom().save(entry(g0.person, 50, 'after the re-key'))).ok).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('refuses, and makes nothing, when the old profile\'s recovery note cannot be read', async () => {
    const w = familyWorld();
    const { restored } = await stuck(w);
    await w.db.putSetting(restoreRecoverKey(restored.id), 'garbage');
    const r = await rekeyProfile(restored, rekeyPorts(w), { onUri: () => undefined });
    expect(r).toMatchObject({ ok: false, reason: 'refused', detail: 'restore-note' });
    expect((await w.db.profiles()).map((p) => p.id)).toEqual([restored.id]);
  });
});

describe('giving a restore up (spec 01 §4 "Resuming, in detail"; review L1)', () => {
  it('a restore that stopped half-way, with family data in the store and nothing authored, can be given up; one that has authored something cannot', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const crash = (point: string): void => {
      if (point === 'after-restore-call') throw new Error('crash');
    };
    await restoreFromFile(fresh, file, restorePorts(w, { checkpoint: crash }), hooks({ budget: 1 }));
    expect((await w.store(fresh).readAll()).events.length + (await w.store(fresh).readAll()).parked.length).toBeGreaterThan(0);
    const row = (await w.db.profile(fresh.id))!;
    expect(canRemoveSetup(row, true)).toBe(false); // family data is in: Remove is no longer offered
    expect(await abandonRestore(restorePorts(w), fresh.id)).toMatchObject({ ok: true });
    expect(await w.db.profile(fresh.id)).toBeNull();

    // A finished restore whose recovery has not run yet (the finishing-restore banner, refused at the other-device check: spec 01 §4) can be given up too: nothing is authored.
    const fresh2 = await freshDevice(w, g0 as ProfileRow);
    const out2 = done(await restoreFromFile(fresh2, file, restorePorts(w), hooks()));
    expect(await w.db.setting(restoreRecoverKey(out2.profile.id))).not.toBeNull();
    expect(await abandonRestore(restorePorts(w), out2.profile.id)).toMatchObject({ ok: true, disconnect: { clientPubkey: expect.not.stringMatching(fresh2.device) as unknown as string } });
    expect(await w.db.profile(out2.profile.id)).toBeNull();
    expect(await w.db.setting(restoreRecoverKey(out2.profile.id))).toBeNull();

    // Once the recovery has run, the restore is finished: nothing to give up.
    const fresh3 = await freshDevice(w, g0 as ProfileRow);
    const out3 = done(await restoreFromFile(fresh3, file, restorePorts(w), hooks()));
    await (await recovered(w, out3.profile)).close();
    expect(await abandonRestore(restorePorts(w), out3.profile.id)).toEqual({ ok: false, reason: 'not-restoring' });
  });
});


describe('a guardian\'s recovery also removes the child devices the replaced device set up (spec 02 §2, §4, 06 §4; M2 final review F3)', () => {
  const samWrites = async (w: FamilyWorld, row: ProfileRow): Promise<void> => {
    const cs = await w.open(w.tab().runtime, row);
    const r = await cs.fathom().save({ vaultOwner: row.person, tierName: 'own', content: { type: 'entry', item: entryItem(7), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'sam writes' } } });
    if (!r.ok) throw new Error(`save refused: ${r.reason}`);
    await cs.settled();
    await cs.close();
  };

  /** A guardian with Sam's profile on the tablet (links signed, or skipped), an export, then the tablet is gone and a fresh device restores the file. */
  async function lostTablet(w: FamilyWorld, input: typeof SAM) {
    const g0 = await w.setUpGuardian(GUARDIAN_ANSWERS, { lock: true });
    const s = await w.open(w.main.runtime, g0);
    await addChild(w, s, 'sam', input);
    const sam = (await w.db.profiles()).find((p) => p.role === 'child')!;
    await samWrites(w, sam);
    s.retry();
    await s.settled(); // the guardian's pass takes Sam's fact
    const res = await s.withHost((host) => makeExport(host, { clock: w.clock, rng: w.rng, app: APP }));
    if (!res.ok) throw new Error(`export refused: ${res.reason}`);
    await s.close();
    // The tablet is gone: the guardian's profile, and Sam's with it.
    await w.db.removeProfile(sam.id);
    w.stores.delete(sam.device);
    w.inner.delete(sam.id);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, res.bytes, restorePorts(w), hooks()));
    return { g0, sam, out };
  }

  it('a guardian the child has linked removes the child device in the recovery itself, closing its last facts first', async () => {
    const w = familyWorld();
    const { g0, sam, out } = await lostTablet(w, SAM);
    // Without relays Sam's profile lived on that tablet: the person is told that it goes too, before anything is signed.
    const s = await w.open(w.main.runtime, out.profile);
    await resumeRecovery(s, { db: w.db, clock: w.clock, onError: (e) => w.errors.push(e) }); await s.settled();
    const wait = readRestoreWait(s.state().scheduler.waiting.find((x) => x.what === RECOVERY_ID)?.detail);
    expect(wait).toMatchObject({ kind: 'stay', names: [], hidden: 0, kids: { named: [{ device: sam.device, child: 'Sam' }], more: [], lived: true } });
    expect(s.snapshot()!.ledger.devices.get(sam.device)).toMatchObject({ by: null });
    expect(await goOnWithRestore(s, { db: w.db }, wait!)).toBe(true);
    await until(async () => (await w.db.setting(restoreRecoverKey(out.profile.id))) === null, 'the recovery finished'); await s.settled();
    const snap = s.snapshot()!;
    expect(snap.ledger.devices.get(sam.device)).toMatchObject({ person: sam.person, by: 'identity' });
    // Sam's entry is inside the cut: confirmed by the closing batch, not dropped.
    const fact = [...snap.ledger.facts.values()].find((f) => f.author === sam.device && f.content.type === 'entry')!;
    expect(fact.batchN).not.toBeNull();
    expect(pendingCuts(snap, g0.person, new Set())).toEqual([]);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('a guardian without a link leaves the child device live, the recovery still finishes, and a device removal after a confirmation naming the count cuts it', async () => {
    const w = familyWorld();
    const { g0, sam, out } = await lostTablet(w, { ...SAM, links: 'skip', persona: w.persona('sam').key.pubkey });
    const s = await recovered(w, out.profile);
    expect(w.errors).toEqual([]);
    let snap = s.snapshot()!;
    // The person's own recovery finished; the child device is still live, and what removing it would cut is reported from the ledger.
    expect(snap.ledger.devices.get(out.profile.device)).toMatchObject({ person: g0.person });
    expect(snap.ledger.devices.get(sam.device)).toMatchObject({ person: sam.person, by: null });
    const here = new Set((await w.db.profiles()).map((p) => p.device));
    const cuts = pendingCuts(snap, g0.person, here);
    expect(cuts).toEqual([{ child: sam.person, name: 'Sam', device: sam.device, count: 1 }]);
    // A local profile on this device holding that key is not one of these (a re-key keeps its child profiles).
    expect(pendingCuts(snap, g0.person, new Set([sam.device]))).toEqual([]);
    expect(childDevicesBoundBy(snap, [g0.device], new Set([sam.device]))).toEqual([]);

    // Declined: nothing is written.
    const asked: unknown[] = [];
    const declined = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async (r) => (asked.push(r), false) }, { device: sam.device }, new AbortController().signal));
    expect(declined).toEqual({ status: 'refused', detail: 'declined' });
    expect(asked).toEqual([{ kind: 'cut-child-device', name: 'Sam', person: sam.person, device: sam.device, count: 1, all: true }]);
    expect(s.snapshot()!.ledger.devices.get(sam.device)?.by).toBeNull();
    // Confirmed: the guardian's device writes a device removal at the child's last valid batch (none: `0`), and asks for its own batch so it takes effect.
    const yes = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => true }, { device: sam.device }, new AbortController().signal));
    expect(yes).toEqual({ status: 'done' });
    await s.settled();
    snap = s.snapshot()!;
    expect(snap.ledger.devices.get(sam.device)).toMatchObject({ by: 'device', cut: '0' });
    expect(pendingCuts(snap, g0.person, here)).toEqual([]);
    // Nothing more to do: a repeat asks nothing and writes nothing.
    const again = await s.withHost((host) => removeChildDevice(host, { db: w.db, confirm: async () => (asked.push('again'), true) }, { device: sam.device }, new AbortController().signal));
    expect(again).toEqual({ status: 'done' });
    expect(asked).toHaveLength(1);
    expect(w.errors).toEqual([]);
    await s.close();
  });

  it('a recovery core marks `final` is refused with its reason, not retried by itself, and worded for the banner (spec 02 §2 "never looping silently")', async () => {
    const w = familyWorld();
    const { g0, file } = await exported(w);
    const fresh = await freshDevice(w, g0);
    const out = done(await restoreFromFile(fresh, file, restorePorts(w), hooks()));
    const s = await w.open(w.main.runtime, out.profile);
    const note = readRecoverNote((await w.db.setting(restoreRecoverKey(fresh.id)))!);
    if (note === null || note === 'corrupt') throw new Error('no note');
    const real = s.fathom();
    for (const reason of ['stuck:fold:not-authorised', 'cut-mismatch', 'child-tier-missing']) {
      const stub = { ...real, recover: async () => ({ ok: false as const, reason, final: true as const }) } as typeof real;
      const outcome = await s.withHost((host) => recoverRestored({ ...host, fathom: () => stub }, { db: w.db, clock: w.clock }, note, new AbortController().signal));
      expect(outcome).toEqual({ status: 'refused', detail: reason });
      expect(finishingView({ what: RECOVERY_ID, reason: 'signer-refused', detail: reason, since: 0 })).toMatchObject({ id: 'restore.finishing.final', retry: true });
    }
    await s.close();
  });
});

describe('the date a person sees before a restore (05 §9)', () => {
  it('is the one the file carries, else its newest entry\'s, and says which', () => {
    const record = { storage: { mode: 1 as const } }, line = (at: number) => JSON.stringify({ created_at: at });
    const file = (created: number, events: string[]) => ({ manifest: { created } as never, events: events as never });
    expect(backupShown(file(1_800_000_000, [line(1_900_000_000)]), record)).toEqual({ at: 1_800_000_000, from: 'file', deviceOnly: true });
    expect(backupShown(file(0, [line(5), line(9), 'broken', line(7)]), record)).toEqual({ at: 9, from: 'newest', deviceOnly: true });
    expect(backupShown(file(0, []), record)).toEqual({ at: null, from: 'newest', deviceOnly: true });
  });
});
