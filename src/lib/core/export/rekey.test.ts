import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { readRootsIndex, rootKeyName } from '../keys/keyring';
import { buildMetaLock, createMetaVault, metaKeyName, readSealedMeta } from '../keys/meta-seal';
import { buildRootLock } from '../keys/root-lock';
import { rootFingerprint } from '../keys/vault';
import { recover } from '../pipeline/recover';
import { type Clock, fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { type EventRow, META, type Store } from '../store/store';
import { COVERAGE } from './coverage';
import { contentsFromStore, contentsFromStoreLazily, openExport, writeExport } from './export';
import { restore, settleRestoredBlob } from './restore';

// spec 15 §4 re-key (forgotten app lock on a one-device family), spec 16 row "Forgotten app lock", spec 05 §9 Restore:
// decrypt once. Restoring from contents read out of the locked profile's own database.

vi.setConfig({ testTimeout: 60_000 });

const NOW = 1_800_000_000;
const FAM = '27'.repeat(16);
const ERASED_ITEM = '0e'.repeat(16);
const ERASED_PHOTO = 'e1'.repeat(32);

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const t = readFactTags(ev);
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored, storedAt: 0 };
};

function movingClock(start = NOW): Clock & { advance(s: number): void } {
  let t = start;
  return { nowSeconds: () => t, advance: (s) => void (t += s) };
}

/**
 * Mum's old phone, in her locked profile's database: her root locks, two blobs, an item deleted and erased (its create and
 * its photo are gone, only the event and blob barrier rows remain) and facts after her last batch. A draft sits beside them.
 */
async function locked() {
  const s = scenario();
  s.standardFamily();
  const { mum } = s.fx.people;
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: s.fx.recordEvents[0] } });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: s.fx.recordEvents[1] } });
  s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mum private' } });
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mum family' } });
  s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'dad family' } });
  s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'sam own' } });
  s.batch('mumPhone');
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'edit', set: { text: 'mum family, edited after the batch' } });
  const erased = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ERASED_ITEM, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'gone', media: [{ media_id: 'm1', type: 'photo', sha256: ERASED_PHOTO }] } });
  const cause = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ERASED_ITEM, op: 'tombstone' });

  const clock = movingClock();
  const rng = insecureSeededRng('locks');
  const locks = Object.values(s.fx.vaults).map((v) => buildRootLock({ device: s.fx.devices.mumPhone, recipient: mum.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
  const store = memoryStore();
  const metaKey = insecureSeededRng('meta-key').bytes(32);
  const sealer = createMetaVault(metaKey, insecureSeededRng('meta-nonce'));
  const blobs = [utf8('first picture'), new Uint8Array(70_000).map((_, i) => (i * 13) & 255)];
  await store.commit({
    events: { put: [...s.events.filter((e) => e.id !== erased.id).map((e) => rowOf(e, e.pubkey === s.fx.devices.mumPhone.pubkey)), ...locks.map((l) => rowOf(l, false))] },
    blobs: { put: blobs.map((b) => ({ sha256: toHex(sha256(b)), bytes: b, servers: {} })) },
    deleted: {
      put: [
        { id: erased.id, type: 'event', author: erased.pubkey, c: readFactTags(erased)!.counter, l: null, cause: cause.id, at: NOW },
        { id: ERASED_PHOTO, type: 'blob', author: null, c: null, l: null, cause: cause.id, at: NOW },
      ],
    },
    // spec 05 §4: sealed under the profile's `meta` key, which a locked profile does not give (it sits in `keyStore`, below).
    meta: { [META.anchor]: sealer.seal(META.anchor, mum.pubkey), [META.familyId]: sealer.seal(META.familyId, s.fx.familyId), [META.records]: sealer.seal(META.records, JSON.stringify(s.fx.recordEvents.map(wireJson))), [META.metaLock]: buildMetaLock({ device: s.fx.devices.mumPhone, person: mum.pubkey, key: metaKey, rng: insecureSeededRng('meta-lock') }) },
  });
  await store.putDraft({ id: 'draft-1', iv: Uint8Array.of(1, 2, 3), data: Uint8Array.of(9, 9, 9), updatedAt: NOW });
  const keyStore = memoryKeyStore();
  await keyStore.put(metaKeyName, metaKey.slice());
  for (const v of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const mumSigner = () => fakeSigner({ key: mum.key });
  return { s, store, keyStore, blobs, erased, cause, mum, mumSigner };
}
type Locked = Awaited<ReturnType<typeof locked>>;

/** A new device for mum: its own key, an empty store and key store, no family yet. */
async function newDevice(o: Locked, seed = 'rekey-new-device') {
  const store = memoryStore();
  const keyStore = memoryKeyStore();
  const device = newDeviceKey(insecureSeededRng(seed));
  const clock = movingClock();
  const fathom = await openFathom({ store, keyStore, locks: inProcessLocks(), clock, rng: insecureSeededRng(`rng-${seed}`), device, person: o.mum.pubkey, signer: null });
  return { store, keyStore, device, clock, fathom };
}
type NewDevice = Awaited<ReturnType<typeof newDevice>>;

const base = (o: Locked, n: NewDevice) => ({ fathom: n.fathom, store: n.store, anchor: o.mum.pubkey, familyId: o.s.fx.familyId, keyStore: n.keyStore });

const wires = async (store: Store) => {
  const all = await store.readAll();
  return [...all.events.map((r) => r.wire), ...all.parked.map((r) => r.wire)].sort();
};

describe('re-key: contentsFromStore -> restore -> recover (spec 15 §4, 16 "Forgotten app lock")', () => {
  it('keeps every event and blob and the same model, carries both barrier rows, and removes the old key with a closing batch', async () => {
    const o = await locked();
    const contents = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    expect(contents.manifest.local).toBe(true);
    // spec 05 §4: the chain and the family id are sealed in `meta` and a locked profile gives no key, so none is read; `restore` rebuilds the chain from the `family` facts (06 §6, 05 §9 Restore step 3).
    expect((await o.store.meta(META.records))!.startsWith('m1:')).toBe(true);
    expect(contents.records).toEqual([]);
    expect(contents.manifest.records).toEqual([]);
    // The meta lock and the sealed chain travel as stored, unopened (the lock is ciphertext to mum's identity).
    expect(contents.localMeta).toEqual({ lock: (await o.store.meta(META.metaLock))!, records: await o.store.meta(META.records), device: o.s.fx.devices.mumPhone.pubkey });
    const n = await newDevice(o);
    const r = await restore({ contents, signer: o.mumSigner(), ...base(o, n) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // A local read has no exporting device, so no exporter notice.
    expect(r.warning).toBeUndefined();
    expect(r.dropped).toBe(0);
    expect(r.roots).toBe(4);
    expect(r.remainingLocks).toBe(0);
    expect(r.blobs).toBe(2);

    // Every event row byte for byte, every blob.
    expect(await wires(n.store)).toEqual(await wires(o.store));
    for (const b of o.blobs) expect((await n.store.blob(toHex(sha256(b))))!.bytes).toEqual(b);
    expect((await n.store.readAll()).blobHashes.sort()).toEqual((await o.store.readAll()).blobHashes.sort());
    // Both kinds of barrier row, each in its own key space; the draft stays behind.
    const rows = (await n.store.deletedRows()).map((d) => [d.type, d.id, d.cause]).sort();
    expect(rows).toEqual([['blob', ERASED_PHOTO, o.cause.id], ['event', o.erased.id, o.cause.id]].sort());
    expect(await n.store.drafts()).toEqual([]);
    // The same visible model as the profile it was read from.
    const old = await openFathom({ store: o.store, keyStore: o.keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('old'), device: o.s.fx.devices.mumPhone, person: o.mum.pubkey, signer: null });
    expect(n.fathom.snapshot()!.model.items).toEqual(old.snapshot()!.model.items);
    // The chain was rebuilt from the facts: the new profile keeps every record version, sealed under its own key.
    expect(n.fathom.snapshot()!.records.map((x) => x.eventId)).toEqual(o.s.fx.recordEvents.map((e) => e.id));
    expect(JSON.parse((await readSealedMeta(n.store, n.keyStore, META.records))!)).toEqual(o.s.fx.recordEvents.map(wireJson));
    expect((await n.store.meta(META.records))!.startsWith('m1:')).toBe(true);
    expect(await readSealedMeta(n.store, n.keyStore, META.familyId)).toBe(o.s.fx.familyId);
    // plan decision 3: each restored root is also listed in its vault's index.
    for (const v of Object.values(o.s.fx.vaults)) expect(await readRootsIndex(n.keyStore, v.vaultId)).toEqual([rootFingerprint(v.root)]);

    // Recovery closes the old chain over every remaining fact (including the erased counter) and removes the old key.
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const before = n.fathom.snapshot()!;
    const oldIds = [...before.ledger.facts.values()].filter((f) => f.author === mumPhone).map((f) => f.id);
    const had = before.ledger.chainFor(mumPhone, o.mum.pubkey).length;
    expect(await recover(n.fathom, { signer: o.mumSigner() })).toEqual({ ok: true, removed: [mumPhone] });
    const snap = n.fathom.snapshot()!;
    const chain = snap.ledger.chainFor(mumPhone, o.mum.pubkey);
    expect(chain).toHaveLength(had + 1);
    const close = chain[chain.length - 1]!;
    expect(snap.ledger.devices.get(mumPhone)).toMatchObject({ by: 'identity', cut: `${chain.length}:${close.eventId}` });
    expect(close.range[1]).toBe(readFactTags(o.cause)!.counter);
    for (const id of oldIds) expect(snap.ledger.status.get(id)).toEqual({ kind: 'accepted' });
    expect(snap.ledger.devices.get(n.device.pubkey)).toMatchObject({ person: o.mum.pubkey, selfBound: true, cut: null });
  });

  it('is deterministic and resumable: after a crash the contents are read again from the unchanged database and the same restore finishes', async () => {
    const o = await locked();
    const first = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    const n = await newDevice(o);
    n.store.hooks.beforeComplete = (w) => {
      if (w.meta?.restore === null) throw new Error('disk gone');
    };
    await expect(restore({ contents: first, signer: o.mumSigner(), ...base(o, n) })).rejects.toThrow('disk gone');
    n.store.hooks.beforeComplete = undefined;

    const again = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    expect(again.hash).toBe(first.hash);
    const r = await restore({ contents: again, signer: o.mumSigner(), ...base(o, n) });
    expect(r.ok && r.remainingLocks).toBe(0);
    expect(await n.store.meta('restore')).toBeNull();
    expect(await wires(n.store)).toEqual(await wires(o.store));

    // Other contents (the database changed) are not this restore's: refused, as another file would be.
    const n2 = await newDevice(o, 'rekey-second-device');
    n2.store.hooks.beforeComplete = (w) => {
      if (w.meta?.restore === null) throw new Error('disk gone');
    };
    await expect(restore({ contents: first, signer: o.mumSigner(), ...base(o, n2) })).rejects.toThrow('disk gone');
    n2.store.hooks.beforeComplete = undefined;
    const extra = o.s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0f'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'new' } });
    await o.store.commit({ events: { put: [rowOf(extra, true)] } });
    const changed = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    expect(changed.hash).not.toBe(first.hash);
    expect(await restore({ contents: changed, signer: o.mumSigner(), ...base(o, n2) })).toEqual({ ok: false, reason: 'not-empty' });
  });
});

describe('contentsFromStore: arguments (spec 15 §4)', () => {
  it('needs the family id from the caller, and a database that holds a family', async () => {
    const o = await locked();
    await expect(contentsFromStore({ store: o.store, familyId: 'nope', person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey })).rejects.toThrow('family id');
    await expect(contentsFromStore({ store: memoryStore(), familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey })).rejects.toThrow('no family');
  });
});

describe('restore: contents are opened once (spec 05 §9: decrypt once)', () => {
  it('a restore resumed in several calls asks the signer for the export key once; the file path asks again on every call', async () => {
    const o = await locked();
    const file = await writeExport({ keyStore: o.keyStore, store: o.store, device: o.s.fx.devices.mumPhone, person: o.mum.pubkey, record: o.s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp'), clock: fixedClock(NOW) });

    // The contents path: one decrypt for the export key, then the root locks only.
    const a = o.mumSigner();
    const opened = await openExport(file, a);
    expect(opened && 'signerError' in opened).toBe(false);
    expect(a.count('nip44_decrypt')).toBe(1);
    const na = await newDevice(o, 'one-prompt-contents');
    let calls = 0;
    for (;;) {
      const r = await restore({ contents: opened as Exclude<typeof opened, null | { signerError: true }>, signer: a, budget: 1, ...base(o, na) });
      calls++;
      if (!r.ok) throw new Error(`unexpected ${r.reason}`);
      if (r.remainingLocks === 0) break;
    }
    expect(calls).toBeGreaterThan(2);

    // The file path, same budget: the same work plus one export-key decrypt per call.
    const b = o.mumSigner();
    const nb = await newDevice(o, 'one-prompt-file');
    for (let i = 0; i < calls; i++) {
      const r = await restore({ file, signer: b, budget: 1, ...base(o, nb) });
      if (!r.ok) throw new Error(`unexpected ${r.reason}`);
    }
    expect(b.count('nip44_decrypt') - a.count('nip44_decrypt')).toBe(calls - 1);
    expect(await wires(na.store)).toEqual(await wires(nb.store));
  });
});

describe('restore: `local` and the exporter notice (spec 15 §4, 05 §9)', () => {
  it('local contents give no exporter notice; opened contents from a stranger still do; local never hides an untrusted family record', async () => {
    const o = await locked();
    const file = await writeExport({ keyStore: o.keyStore, store: o.store, device: o.s.fx.devices.mumPhone, person: o.mum.pubkey, record: o.s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp'), clock: fixedClock(NOW) });
    const opened = (await openExport(file, o.mumSigner())) as Exclude<Awaited<ReturnType<typeof openExport>>, null | { signerError: true }>;
    const stranger = newDeviceKey(insecureSeededRng('stranger')).pubkey;

    const withStranger = await restore({ contents: { ...opened, from: stranger }, signer: o.mumSigner(), ...base(o, await newDevice(o, 'n1')) });
    expect(withStranger.ok && withStranger.warning).toBe('unknown-exporter');
    const local = await restore({ contents: { ...opened, from: stranger, manifest: { ...opened.manifest, local: true } }, signer: o.mumSigner(), ...base(o, await newDevice(o, 'n2')) });
    expect(local.ok && local.warning).toBeUndefined();

    // A different anchor trusts no record: nothing folds, and `local` does not hide it.
    const none = await newDevice(o, 'n3');
    const r = await restore({ contents: await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey }), signer: o.mumSigner(), ...base(o, none), anchor: newDeviceKey(insecureSeededRng('nobody')).pubkey });
    expect(r.ok && r.warning).toBe('no-family-record');
  });
});

describe('re-key: what the contents hash covers, and the barrier rows kept (spec 05 §9 Local contents)', () => {
  it('the hash ignores app, format and coverage: the same store under another app version or coverage list gives the same hash, and a resume still resumes', async () => {
    const o = await locked();
    const first = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey, app: 'fathom-1.0' });
    const n = await newDevice(o);
    n.store.hooks.beforeComplete = (w) => {
      if (w.meta?.restore === null) throw new Error('disk gone');
    };
    await expect(restore({ contents: first, signer: o.mumSigner(), ...base(o, n) })).rejects.toThrow('disk gone');
    n.store.hooks.beforeComplete = undefined;

    // After an update: another app string. (The coverage list and format are constants of the build, so show they are not hashed by changing the manifest of the same contents.)
    const updated = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey, app: 'fathom-2.0' });
    expect(updated.manifest.app).not.toBe(first.manifest.app);
    expect(updated.hash).toBe(first.hash);
    // A build whose coverage list grew: the manifest differs, the hash does not.
    const kinds = COVERAGE.kinds as unknown as number[];
    kinds.push(99999);
    try {
      const grown = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey, app: 'fathom-3.0' });
      expect(grown.manifest.coverage.kinds).toContain(99999);
      expect(grown.hash).toBe(first.hash);
    } finally {
      kinds.pop();
    }
    const r = await restore({ contents: updated, signer: o.mumSigner(), ...base(o, n) });
    expect(r.ok && r.remainingLocks).toBe(0);
    expect(await wires(n.store)).toEqual(await wires(o.store));
  });

  it('the hash does change with the data: person, an event, a blob, a barrier row', async () => {
    const o = await locked();
    const h = async () => (await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey })).hash;
    const h0 = await h();
    await o.store.commit({ deleted: { put: [{ id: 'ab'.repeat(32), type: 'blob', author: null, c: null, l: null, cause: null, at: NOW }] } });
    const h1 = await h();
    expect(h1).not.toBe(h0);
    await o.store.commit({ blobs: { put: [{ sha256: toHex(sha256(utf8('more'))), bytes: utf8('more'), servers: {} }] } });
    expect(await h()).not.toBe(h1);
    expect((await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.s.fx.people.dad.pubkey, device: o.s.fx.devices.mumPhone.pubkey })).hash).not.toBe(await h());
  });

  it('local contents keep every barrier row as stored, a null cause included; a file keeps only rows whose cause is in it', async () => {
    const o = await locked();
    const NULL_EVENT = 'f1'.repeat(32);
    const NULL_BLOB = 'f2'.repeat(32);
    await o.store.commit({
      deleted: {
        put: [
          { id: NULL_EVENT, type: 'event', author: o.s.fx.devices.mumPhone.pubkey, c: 40, l: null, cause: null, at: NOW },
          { id: NULL_BLOB, type: 'blob', author: null, c: null, l: null, cause: null, at: NOW },
        ],
      },
    });
    const rowsOf = async (store: Store) => (await store.deletedRows()).map((d) => `${d.type}:${d.id}`).sort();

    const local = await newDevice(o, 'local-rows');
    const r = await restore({ contents: await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey }), signer: o.mumSigner(), ...base(o, local) });
    expect(r.ok).toBe(true);
    expect(await rowsOf(local.store)).toEqual(await rowsOf(o.store));
    expect(await rowsOf(local.store)).toContain(`event:${NULL_EVENT}`);
    expect(await rowsOf(local.store)).toContain(`blob:${NULL_BLOB}`);

    const file = await writeExport({ keyStore: o.keyStore, store: o.store, device: o.s.fx.devices.mumPhone, person: o.mum.pubkey, record: o.s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp'), clock: fixedClock(NOW) });
    const viaFile = await newDevice(o, 'file-rows');
    expect((await restore({ file, signer: o.mumSigner(), ...base(o, viaFile) })).ok).toBe(true);
    const kept = await rowsOf(viaFile.store);
    expect(kept).not.toContain(`event:${NULL_EVENT}`);
    expect(kept).not.toContain(`blob:${NULL_BLOB}`);
    expect(kept).toEqual([`blob:${ERASED_PHOTO}`, `event:${o.erased.id}`].sort());
  });
});


describe('re-key: the meta lock keeps the record chain (spec 05 §4, 15 §4)', () => {
  it('asks the signer for one extra nip44_decrypt, before anything is written, and only while the new profile holds no chain', async () => {
    const o = await locked();
    const withLock = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    const { localMeta: _dropped, ...rest } = withLock;
    void _dropped;
    const without: typeof withLock = rest;

    const run = async (contents: typeof withLock, seed: string) => {
      const signer = o.mumSigner();
      const n = await newDevice(o, seed);
      for (;;) {
        const r = await restore({ contents, signer, budget: 2, ...base(o, n) });
        if (!r.ok) throw new Error(r.reason);
        if (r.remainingLocks === 0) break;
      }
      return { signer, n };
    };
    const a = await run(withLock, 'meta-lock-a');
    const b = await run(without, 'meta-lock-b');
    expect(a.signer.count('nip44_decrypt') - b.signer.count('nip44_decrypt')).toBe(1);
    expect(a.signer.count('sign_event')).toBe(0);
    expect(a.signer.requests.every((q) => q.method === 'nip44_decrypt')).toBe(true);
    expect(a.n.fathom.snapshot()!.records.map((x) => x.eventId)).toEqual(o.s.fx.recordEvents.map((e) => e.id));
    expect(JSON.parse((await readSealedMeta(a.n.store, a.n.keyStore, META.records))!)).toEqual(o.s.fx.recordEvents.map(wireJson));
  });

  it('a signer that does not answer the meta lock writes nothing; the same contents then restore', async () => {
    const o = await locked();
    const contents = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    const n = await newDevice(o, 'meta-lock-asleep');
    const asleep = fakeSigner({ key: o.mum.key, available: () => false });
    expect(await restore({ contents, signer: asleep, ...base(o, n) })).toEqual({ ok: false, reason: 'waiting-for-signer', remainingLocks: null });
    expect((await n.store.readAll()).events).toEqual([]);
    expect(await n.store.meta('restore')).toBeNull();
    const r = await restore({ contents, signer: o.mumSigner(), ...base(o, n) });
    expect(r.ok && r.remainingLocks).toBe(0);
  });

  it('a lock that will not open (another identity\'s) is not a failure: the chain then comes from the `family` facts, as before', async () => {
    const o = await locked();
    const contents = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    const stranger = newDeviceKey(insecureSeededRng('lock-stranger'));
    const forged = { ...contents, localMeta: { lock: buildMetaLock({ device: stranger, person: o.s.fx.people.dad.pubkey, key: new Uint8Array(32).fill(7), rng: insecureSeededRng('f') }), records: contents.localMeta!.records, device: contents.localMeta!.device } };
    const n = await newDevice(o, 'meta-lock-forged');
    const r = await restore({ contents: forged, signer: o.mumSigner(), ...base(o, n) });
    expect(r.ok && r.warning).toBeUndefined();
    expect(n.fathom.snapshot()!.records.map((x) => x.eventId)).toEqual(o.s.fx.recordEvents.map((e) => e.id));
  });

  it('a profile with no meta lock gives contents without `localMeta`', async () => {
    const o = await locked();
    await o.store.commit({ meta: { [META.metaLock]: null } });
    expect((await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey })).localMeta).toBeUndefined();
  });
});

// spec 04 §3, 05 §9: the child-identity root lock exists nowhere else in mode 1, so the guardian's database keeps it, the export carries it and a re-key keeps it.
describe('child root locks stored by the guardian (storeChildRootLocks)', () => {
  const addressee = (wire: string): string | undefined => (JSON.parse(wire) as { tags: string[][] }).tags.find((t) => t[0] === 'p')?.[1];
  const lockWires = async (store: Store) => (await store.readAll()).events.filter((r) => r.kind === 1059 && r.authored === false);

  it('is kept by the database, carried by contentsFromStore and kept by a re-key', async () => {
    const o = await locked();
    const sam = o.s.fx.people.sam.pubkey;
    const vaultId = o.s.fx.vaults.sam.vaultId;
    const old = await openFathom({ store: o.store, keyStore: o.keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('child-locks'), device: o.s.fx.devices.mumPhone, person: o.mum.pubkey, signer: null });
    const beforeIds = new Set((await lockWires(o.store)).map((r) => r.id));
    expect(await old.storeChildRootLocks({ vaultId, child: sam })).toEqual({ ok: true, stored: 3 });
    const added = (await lockWires(o.store)).filter((r) => addressee(r.wire) === sam);
    expect(added).toHaveLength(1);
    // Mum's and dad's locks are kept too; the wrap's content stays sealed (no root in the clear).
    const fresh = (await lockWires(o.store)).filter((r) => !beforeIds.has(r.id));
    expect(new Set(fresh.map((r) => addressee(r.wire)))).toEqual(new Set([o.mum.pubkey, o.s.fx.people.dad.pubkey, sam]));
    expect(fresh).toHaveLength(3);
    // Once per child: a repeat (a crash after the call) stores nothing more.
    expect(await old.storeChildRootLocks({ vaultId, child: sam })).toEqual({ ok: true, stored: 0 });
    expect((await lockWires(o.store)).filter((r) => !beforeIds.has(r.id))).toHaveLength(3);
    for (const r of await lockWires(o.store)) expect(r.wire).not.toContain(o.s.fx.vaults.sam.root);

    const contents = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    expect(contents.events).toContain(added[0]!.wire);

    const n = await newDevice(o);
    const r = await restore({ contents, signer: o.mumSigner(), ...base(o, n) });
    expect(r.ok).toBe(true);
    expect((await n.store.readAll()).events.map((e) => e.wire)).toContain(added[0]!.wire);
    await old.close();
  });

  it('signs with the session\'s own copy of the device key: the caller zeroing its array after opening changes nothing (M2 final review L1; spec 15 §4)', async () => {
    const o = await locked();
    const sam = o.s.fx.people.sam.pubkey;
    const device = { pubkey: o.s.fx.devices.mumPhone.pubkey, secretKey: o.s.fx.devices.mumPhone.secretKey.slice() };
    const f = await openFathom({ store: o.store, keyStore: o.keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('child-locks-copy'), device, person: o.mum.pubkey, signer: null });
    const beforeIds = new Set((await lockWires(o.store)).map((r) => r.id));
    device.secretKey.fill(0);
    expect(await f.storeChildRootLocks({ vaultId: o.s.fx.vaults.sam.vaultId, child: sam })).toEqual({ ok: true, stored: 3 });
    const fresh = (await lockWires(o.store)).filter((r) => !beforeIds.has(r.id));
    expect(fresh).toHaveLength(3);
    await f.close();
  });

  it('refuses a session whose person is not a guardian, a child the record does not list, and a vault that is not the child\'s', async () => {
    const o = await locked();
    const sam = o.s.fx.people.sam.pubkey;
    const ada = o.s.fx.people.ada.pubkey;
    const vaultId = o.s.fx.vaults.sam.vaultId;
    const open = (device: 'mumPhone' | 'samPhone', person: string, store: Store, keyStore: ReturnType<typeof memoryKeyStore>) =>
      openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('refuse'), device: o.s.fx.devices[device], person, signer: null });
    // The child's own session (not a guardian of the family) holding the same keys.
    const rows = (await o.store.readAll()).events;
    const samStore = memoryStore();
    const samKeys = memoryKeyStore();
    for (const v of Object.values(o.s.fx.vaults)) await samKeys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    const f = await open('samPhone', sam, samStore, samKeys);
    await f.setFamily({ anchor: o.mum.pubkey, familyId: o.s.fx.familyId, records: o.s.fx.recordEvents });
    expect(await f.storeChildRootLocks({ vaultId, child: sam })).toEqual({ ok: false, reason: 'not-a-guardian' });
    expect((await samStore.readAll()).events.filter((r) => r.kind === 1059)).toEqual([]);
    await f.close();

    const g = await open('mumPhone', o.mum.pubkey, o.store, o.keyStore);
    expect(await g.storeChildRootLocks({ vaultId, child: ada })).toEqual({ ok: false, reason: 'not-a-child-vault' });
    expect(await g.storeChildRootLocks({ vaultId: 'ab'.repeat(16), child: sam })).toEqual({ ok: false, reason: 'not-a-child-vault' });
    expect(await g.storeChildRootLocks({ vaultId, child: o.mum.pubkey })).toEqual({ ok: false, reason: 'not-a-child-vault' });
    expect((await o.store.readAll()).events.length).toBe(rows.length);
    await g.close();
  });
});

// spec 05 §9 Local contents, 15 §4 (decided 2026-11-01): a blob whose bytes don't match its name, read twice, is left out; a read that fails is never damage.
describe('contentsFromStore: a damaged blob', () => {
  const BAD = 'ab'.repeat(32);
  const planted = (bytes: Uint8Array) => ({ blobs: { put: [{ sha256: BAD, bytes, servers: {} }] } });
  const contentsOf = async (o: Locked, store: Store = o.store) => contentsFromStoreLazily({ store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
  /** The store, with its blob reads answered by `read` (the n-th read of that name, from 1). */
  const reading = (store: Store, read: (name: string, n: number, real: Store['blob']) => ReturnType<Store['blob']>): Store => {
    const seen = new Map<string, number>();
    return Object.assign(Object.create(store) as Store, {
      blob: (name: string) => {
        const n = (seen.get(name) ?? 0) + 1;
        seen.set(name, n);
        return read(name, n, (x) => store.blob(x));
      },
    });
  };

  it('is left out and counted: its name, the blob count and the hash are as if it had never been held', async () => {
    const o = await locked();
    const before = await contentsOf(o);
    expect(before.leftOut).toEqual([]);
    expect(before.heldHash).toBe(before.hash);
    await o.store.commit(planted(utf8('rotted')));
    const c = await contentsOf(o);
    expect(c.leftOut).toEqual([BAD]);
    expect(c.hash).toBe(before.hash);
    // The other hash counts every name held, so a later reading can tell a change in what is damaged from any other change.
    expect(c.heldHash).not.toBe(c.hash);
    const whole = utf8('what it should have been');
    const name = toHex(sha256(whole));
    await o.store.commit({ blobs: { put: [{ sha256: name, bytes: utf8('rotted too'), servers: {} }] } });
    const held = (await contentsOf(o)).heldHash;
    await o.store.commit({ blobs: { put: [{ sha256: name, bytes: whole, servers: {} }] } });
    const healed = await contentsOf(o);
    expect(healed.heldHash).toBe(held);
    expect(healed.hash).not.toBe(c.hash);
    expect([...c.blobs.keys()]).toEqual([...before.blobs.keys()]);
    expect(c.blobs.size).toBe(before.blobs.size);
    expect(c.manifest.blobs).toBe(before.blobs.size);
    const yielded: string[] = [];
    for await (const [name] of c.blobs) yielded.push(name);
    expect(yielded).not.toContain(BAD);
  });

  it('a blob that reads wrong once and right the second time is kept', async () => {
    const o = await locked();
    const good = utf8('a whole photo');
    const name = toHex(sha256(good));
    await o.store.commit({ blobs: { put: [{ sha256: name, bytes: good, servers: {} }] } });
    const flaky = reading(o.store, (n, nth, real) => (n === name && nth === 1 ? Promise.resolve({ sha256: name, bytes: utf8('noise'), servers: {} }) : real(n)));
    const c = await contentsOf(o, flaky);
    expect(c.leftOut).toEqual([]);
    expect([...c.blobs.keys()]).toContain(name);
    expect(c.hash).toBe((await contentsOf(o)).hash);
  });

  it('a read that fails is never damage: an error on either read stops it, and so does a blob that has gone', async () => {
    const o = await locked();
    await o.store.commit(planted(utf8('rotted')));
    const fail = (): never => {
      throw new Error('a read error');
    };
    await expect(contentsOf(o, reading(o.store, (n, _nth, real) => (n === BAD ? fail() : real(n))))).rejects.toThrow('a read error');
    await expect(contentsOf(o, reading(o.store, (n, nth, real) => (n === BAD && nth === 2 ? fail() : real(n))))).rejects.toThrow('a read error');
    await expect(contentsOf(o, reading(o.store, (n, nth, real) => (n === BAD && nth === 2 ? Promise.resolve(null) : real(n))))).rejects.toThrow(/^contentsFromStore: /);
  });

  it('a blob is stored again only under the hash of its own bytes, or removed', async () => {
    const o = await locked();
    const n = await newDevice(o);
    const good = utf8('a whole photo');
    const name = toHex(sha256(good));
    await expect(settleRestoredBlob(n.fathom, name, utf8('noise'))).rejects.toThrow(/^restore: /);
    expect(await n.store.blob(name)).toBeNull();
    await settleRestoredBlob(n.fathom, name, good);
    expect((await n.store.blob(name))!.bytes).toEqual(good);
    await settleRestoredBlob(n.fathom, name, null);
    expect(await n.store.blob(name)).toBeNull();
    await n.fathom.close();
  });

  it('a restore of those contents stores the rest and says nothing is damaged in what it was given', async () => {
    const o = await locked();
    await o.store.commit(planted(utf8('rotted')));
    const contents = await contentsFromStore({ store: o.store, familyId: o.s.fx.familyId, person: o.mum.pubkey, device: o.s.fx.devices.mumPhone.pubkey });
    expect(contents.blobs.has(BAD)).toBe(false);
    const n = await newDevice(o);
    const r = await restore({ contents, signer: o.mumSigner(), ...base(o, n) });
    expect(r.ok && [r.blobs, r.damaged]).toEqual([contents.blobs.size, 0]);
    expect(await n.store.blob(BAD)).toBeNull();
    await n.fathom.close();
  });
});
