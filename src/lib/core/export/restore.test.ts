import { sha256 } from '@noble/hashes/sha2.js';
import * as nip44 from 'nostr-tools/nip44';
import { describe, expect, it, vi } from 'vitest';

// A test can make one root claim another's 8-hex fingerprint prefix (a 32-bit collision cannot be ground in a test): `collide` maps root -> fingerprint.
const collide = vi.hoisted(() => new Map<string, string>());
vi.mock('../keys/vault', async (orig) => {
  const m = await orig<typeof import('../keys/vault')>();
  return { ...m, rootFingerprint: (root: string) => collide.get(root) ?? m.rootFingerprint(root) };
});
import { signDeterministic } from '../../../../test/deterministic-sign';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { buildRootLock } from '../keys/root-lock';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, type IdentitySigner, inProcessLocks, insecureSeededRng, type KeyStore, memoryKeyStore } from '../ports';
import { type Fathom, IMPORT_EXPORT_LINES, openFathom, SESSION_COMMIT } from '../session';
import { memoryStore } from '../store/memory';
import { type EventRow, META, type Store } from '../store/store';
import { bytesSource, contentsFromStore, type ExportContents, type ExportedDeleted, type ExportedDeletedBlob, openExport as openExportRaw, openExportSource, writeExport } from './export';
import { buildContainer, encryptBody, headerHashOf } from './format';
import { writePack } from './pack';
import { sealedMeta } from '../../../../test/sealed-meta';
import { buildMetaLock, createMetaVault, readSealedMeta } from '../keys/meta-seal';
import { restore } from './restore';

// Each test restores whole exports (hundreds of signatures and decryptions); give them room on a loaded machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = 1_800_000_000;
const FAM = '27'.repeat(16);
const FAM_FORGED = '29'.repeat(16);

type Scenario = ReturnType<typeof scenario>;

const rowOf = (ev: VerifiedEvent, authored: boolean): EventRow => {
  const t = readFactTags(ev);
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored, storedAt: 0 };
};

const open = (store: Store, keyStore: KeyStore, device = newDeviceKey(insecureSeededRng('dev')), person = '', rng = insecureSeededRng('restore-test')): Promise<Fathom> =>
  openFathom({ store, keyStore, locks: inProcessLocks(), clock: fixedClock(NOW), rng, device, person, signer: null });

/** The original device (mum's phone): the fixture family, family facts for both record versions, entries in several vaults, a forged record, root locks and blobs. */
/** `openExport` for tests that expect the signer to answer: contents or null, failing loudly on a signer error. */
async function openExport(file: Uint8Array, signer: IdentitySigner): Promise<ExportContents | null> {
  const r = await openExportRaw(file, signer);
  if (r && 'signerError' in r) throw new Error('unexpected signer error');
  return r;
}

async function original() {
  const s: Scenario = scenario();
  s.standardFamily();
  const { mum, dad, sam } = s.fx.people;
  const v1 = s.fx.recordEvents[0]!;
  const v2 = s.fx.recordEvents[1]!;
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'create', set: { record: v1 } });
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM, op: 'edit', set: { record: v2 } });
  // A record the anchor never signed, tucked into a real family fact: it must never count (spec 01 §3).
  const evil = newDeviceKey(insecureSeededRng('evil'));
  const forged = signDeterministic({ kind: 4464, created_at: 1_700_000_000, tags: [], content: JSON.stringify({ ...JSON.parse(v2.content), version: 3, managing: evil.pubkey }) }, evil.secretKey);
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: FAM_FORGED, op: 'create', set: { record: forged } });
  s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mum private' } });
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'mum family' } });
  s.fact('dadPhone', 'dad', 'family', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'dad family' } });
  s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'sam own' } });
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'edit', set: { text: 'mum family, edited' } });
  s.batch('mumPhone');

  // Mum's identity holds every vault root, delivered as root locks (spec 04 §4).
  const rng = insecureSeededRng('locks');
  const clock = fixedClock(NOW);
  const locks = Object.values(s.fx.vaults).map((v) => buildRootLock({ device: s.fx.devices.mumPhone, recipient: mum.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
  // Locks to other identities this device holds and never publishes (spec 04 §3): one to the child (sam), one to the
  // other guardian (dad). Restore keeps them as stored, unopened (spec 05 §9).
  locks.push(buildRootLock({ device: s.fx.devices.mumPhone, recipient: sam.pubkey, vaultId: s.fx.vaults.sam.vaultId, root: s.fx.vaults.sam.root, rng, clock }));
  locks.push(buildRootLock({ device: s.fx.devices.mumPhone, recipient: dad.pubkey, vaultId: s.fx.vaults.dad.vaultId, root: s.fx.vaults.dad.root, rng, clock }));

  const store = memoryStore();
  const keyStore = memoryKeyStore();
  for (const v of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const blobs = [utf8('first picture'), new Uint8Array(0), new Uint8Array(70_000).map((_, i) => (i * 13) & 255)];
  await store.commit({
    events: { put: [...s.events.map((e) => rowOf(e, e.pubkey === s.fx.devices.mumPhone.pubkey)), ...locks.map((l) => rowOf(l, false))] },
    blobs: { put: blobs.map((b) => ({ sha256: toHex(sha256(b)), bytes: b, servers: {} })) },
    meta: await sealedMeta(keyStore, { [META.anchor]: mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
  });
  const fathom = await open(store, keyStore, s.fx.devices.mumPhone, mum.pubkey);
  return { s, store, keyStore, fathom, blobs, forged, locks, signerOf: (p: 'mum' | 'dad' | 'sam' | 'ada') => fakeSigner({ key: s.fx.people[p].key }), dad, sam };
}

type Orig = Awaited<ReturnType<typeof original>>;

const exportOf = (o: Orig, device = o.s.fx.devices.mumPhone) =>
  writeExport({ keyStore: o.keyStore, store: o.store, device, person: o.s.fx.people.mum.pubkey, record: o.s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp'), clock: fixedClock(NOW) });

/** A fresh device: its own key, an empty store and key store, no family yet. */
async function fresh(person = '') {
  const store = memoryStore();
  const keyStore = memoryKeyStore();
  const device = newDeviceKey(insecureSeededRng('new-device'));
  const fathom = await open(store, keyStore, device, person);
  return { store, keyStore, fathom, device };
}

const args = (o: Orig, f: Awaited<ReturnType<typeof fresh>>, file: Uint8Array, over: Partial<Pick<Parameters<typeof restore>[0], 'signer' | 'fathom' | 'store' | 'anchor' | 'familyId' | 'keyStore' | 'budget'>> = {}): Parameters<typeof restore>[0] => ({
  file,
  signer: o.signerOf('mum'),
  fathom: f.fathom,
  store: f.store,
  anchor: o.s.fx.people.mum.pubkey,
  familyId: o.s.fx.familyId,
  keyStore: f.keyStore,
  ...over,
});

/** The export's contents, changed by `edit`, sealed again correctly for mum and dad (the shape of a crafted but well-keyed file). */
async function tamper(o: Orig, edit: (c: { events: string[]; blobs: Map<string, Uint8Array>; deleted: ExportedDeleted[]; deletedBlobs: ExportedDeletedBlob[] }) => void, device = o.s.fx.devices.mumPhone, over: { records?: string[] } = {}): Promise<Uint8Array> {
  const c = (await openExport(await exportOf(o), o.signerOf('mum')))!;
  const events = [...c.events];
  const blobs = new Map(c.blobs);
  const deleted = [...c.manifest.deleted];
  const deletedBlobs = [...c.manifest.deletedBlobs];
  edit({ events, blobs, deleted, deletedBlobs });
  const manifest = { ...c.manifest, events: events.length, blobs: blobs.size, deleted, deletedBlobs, ...over };
  const sorted = [...blobs.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([h, bytes]) => ({ sha256: h, bytes }));
  const pack = writePack(utf8(JSON.stringify(manifest)), utf8(events.map((l) => `${l}\n`).join('')), sorted);
  const rng = insecureSeededRng('tamper');
  const exportKey = rng.bytes(32);
  const nonce8 = rng.bytes(8);
  const keys = (['mum', 'dad'] as const).map((n) => ({ p: o.s.fx.people[n].pubkey, k: nip44.encrypt(toHex(exportKey), nip44.getConversationKey(device.secretKey, o.s.fx.people[n].pubkey), rng.bytes(32)) }));
  const header = { from: device.pubkey, nonce: toHex(nonce8), keys };
  return buildContainer(header, encryptBody(pack, exportKey, nonce8, headerHashOf(header)));
}

/**
 * Adds to the original device's store the facts the barrier-row rules need: a tombstone, a purge, an unrelated fact, a
 * create, and an entry that names a photo by hash (`named`). All are in the next export.
 */
async function withCauses(o: Orig) {
  const item = '30'.repeat(16);
  const create = o.s.fact('mumPhone', 'mum', 'family', { type: 'entry', item, op: 'create', set: { text: 'to be erased' } });
  const tomb = o.s.fact('mumPhone', 'mum', 'family', { type: 'entry', item, op: 'tombstone' });
  const plain = o.s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '31'.repeat(16), op: 'create', set: { text: 'plain' } });
  const purge = o.s.fact('mumPhone', 'mum', 'family', { type: 'purge', item: '32'.repeat(16), op: 'create', set: { item: '31'.repeat(16), ids: ['a2'.repeat(32), 'b2'.repeat(32)] } });
  const named = 'd1'.repeat(32);
  const photo = o.s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '33'.repeat(16), op: 'create', set: { text: 'photo', media: [{ media_id: 'm1', type: 'photo', sha256: named }] } });
  await o.store.commit({ events: { put: [create, tomb, plain, purge, photo].map((e) => rowOf(e, true)) } });
  return { create, tomb, plain, purge, named };
}

describe('restore: round trip (spec 05 §9, 16 §2)', () => {
  it('restores every event byte for byte, every blob, and the same model, onto a new device', async () => {
    const o = await original();
    const originalRows = await o.store.readAll();
    const file = await exportOf(o);
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const r = await restore(args(o, f, file));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warning).toBeUndefined();
    expect(r.roots).toBe(4);
    expect(r.needsBinding).toBe(0);
    expect(r.blobs).toBe(3);
    expect(r.dropped).toBe(0);
    expect(r.imported).toBe(originalRows.events.length + originalRows.parked.length);

    const restored = await f.store.readAll();
    const wires = (x: { events: EventRow[]; parked: { wire: string }[] }) => [...x.events.map((e) => e.wire), ...x.parked.map((p) => p.wire)].sort();
    expect(wires(restored)).toEqual(wires(originalRows));
    expect(restored.parked.length).toBe(r.parked);
    for (const b of o.blobs) expect((await f.store.blob(toHex(sha256(b))))!.bytes).toEqual(b);
    expect([...restored.blobHashes].sort()).toEqual([...originalRows.blobHashes].sort());

    // The same model: every item folds to the same state, and the same record chain is trusted.
    const a = o.fathom.snapshot()!;
    const b = f.fathom.snapshot()!;
    expect([...b.model.items.keys()].sort()).toEqual([...a.model.items.keys()].sort());
    expect(b.model.items).toEqual(a.model.items);
    expect(b.records.map((x) => x.eventId)).toEqual(a.records.map((x) => x.eventId));
    expect(b.records.map((x) => x.version)).toEqual([1, 2]);
    const fam = [...b.model.items.values()].find((i) => i.item === '0b'.repeat(16))!;
    expect(fam.result.state?.fields.text).toBe('mum family, edited');
    // Roots are in the new device's key store under their fingerprint names.
    for (const v of Object.values(o.s.fx.vaults)) expect(await f.keyStore.get(rootKeyName(v.vaultId, rootFingerprint(v.root)))).toEqual(fromHex(v.root, 32));
    expect(r.rootOutcomes.map((x) => x.outcome)).toEqual(['current', 'current', 'current', 'current']);
    expect(r.remainingLocks).toBe(0);
    // The locks to sam and dad are in `wires` above, byte for byte (M1c final review M4).
    expect(r.notForThisDevice).toBe(2);
    expect(restored.events.filter((e) => e.kind === 1059)).toHaveLength(6);
    expect(await f.store.meta('restore')).toBeNull();
  }, 30_000);

  it('a notice of a removal is neither in the file nor taken from one, and nothing is said to be missing for it', async () => {
    const o = await original(), removal = o.s.fx.signAs('mum', { kind: 4469, created_at: NOW, tags: [['p', o.s.fx.devices.samPhone.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' });
    expect(await o.fathom.keepRemovals([{ event: removal, from: o.s.fx.devices.mumPhone.pubkey }])).toBe(true);
    const notice = (await o.store.events()).find((e) => e.kind === 4470)!, opened = (await openExport(await exportOf(o), o.signerOf('mum')))!;
    expect(opened.events).not.toContain(notice.wire); expect(opened.manifest.events).toBe(opened.events.length); expect(Object.keys(opened.manifest.counts.kinds)).not.toContain('4470');
    const f = await fresh(o.s.fx.people.mum.pubkey), r = await restore(args(o, f, await tamper(o, (c) => { c.events.push(notice.wire); })));
    expect(r).toMatchObject({ ok: true, dropped: 0, imported: opened.events.length }); expect((await f.store.events()).some((e) => e.kind === 4470)).toBe(false);
  }, 30_000);

  it('feeds every event line through ONE receive call (one rebuild; spec 05 §6)', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const sizes: number[] = [];
    const spied: Fathom = { ...f.fathom, snapshot: () => f.fathom.snapshot(), [IMPORT_EXPORT_LINES]: (raws) => (sizes.push(raws.length), f.fathom[IMPORT_EXPORT_LINES](raws)), get writable() { return f.fathom.writable; } };
    const junk = Array.from({ length: 1100 }, (_, i) => JSON.stringify({ n: i }));
    const file = await tamper(o, (c) => c.events.push(...junk));
    const r = await restore(args(o, f, file, { fathom: spied }));
    expect(r.ok).toBe(true);
    const rows = await o.store.readAll();
    expect(sizes).toEqual([rows.events.length + rows.parked.length + 1100]);
    if (r.ok) expect(r.dropped).toBe(1100);
  });
});

describe('restore: key copies (spec 15 §3-§4)', () => {
  // The root lookup restore opens `family` facts with caches the tier keys it derives; watch the Map `set` calls made from restore.ts.
  const watch = () => {
    const kept: Uint8Array[] = [];
    const set = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
      if (v instanceof Uint8Array && v.length === 32 && String(new Error().stack).split('\n').slice(1, 6).some((l) => l.includes('export/restore.ts'))) kept.push(v);
      return set.call(this, k, v);
    });
    return { kept, stop: () => spy.mockRestore() };
  };

  it('zeroes the cached tier keys when the restore finishes', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    const w = watch();
    try {
      const r = await restore(args(o, f, file));
      expect(r).toMatchObject({ ok: true });
    } finally {
      w.stop();
    }
    expect(w.kept.length).toBeGreaterThan(0);
    for (const k of w.kept) expect(k.every((b) => b === 0)).toBe(true);
  }, 30_000);

  it('and when it fails', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    f.store.hooks.beforeComplete = (c) => {
      if ((c.blobs?.put?.length ?? 0) > 0) throw new Error('disk gone');
    };
    const w = watch();
    try {
      await expect(restore(args(o, f, file))).rejects.toThrow('disk gone');
    } finally {
      w.stop();
    }
    expect(w.kept.length).toBeGreaterThan(0);
    for (const k of w.kept) expect(k.every((b) => b === 0)).toBe(true);
  }, 30_000);
});

describe('restore: refusals', () => {
  it('not-empty: a store that already holds events is refused, and nothing is written', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    await f.store.commit({ events: { put: [rowOf(o.s.events[0]!, false)] } });
    const before = await f.store.readAll();
    expect(await restore(args(o, f, await exportOf(o)))).toEqual({ ok: false, reason: 'not-empty' });
    expect(await f.store.readAll()).toEqual(before);
    expect(await f.store.meta(META.anchor)).toBeNull();
  });

  it('family-mismatch: the manifest names another family', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    expect(await restore(args(o, f, await exportOf(o), { familyId: 'ab'.repeat(16) }))).toEqual({ ok: false, reason: 'family-mismatch' });
    expect((await f.store.readAll()).events).toEqual([]);
    expect(await f.keyStore.get(rootKeyName(o.s.fx.vaults.mum.vaultId, rootFingerprint(o.s.fx.vaults.mum.root)))).toBeNull();
  });

  it('cannot-open: a signer who is not a recipient, and bytes that are not an export', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    expect(await restore(args(o, f, file, { signer: o.signerOf('sam') }))).toEqual({ ok: false, reason: 'cannot-open' });
    expect(await restore(args(o, f, file, { signer: o.signerOf('ada') }))).toEqual({ ok: false, reason: 'cannot-open' });
    expect(await restore(args(o, f, utf8('not a fathom file')))).toEqual({ ok: false, reason: 'cannot-open' });
    expect((await f.store.readAll()).events).toEqual([]);
  });

  it('a read-only session cannot restore', async () => {
    const o = await original();
    const store = memoryStore();
    const locks = inProcessLocks();
    const mk = () => openFathom({ store, keyStore: memoryKeyStore(), locks, clock: fixedClock(NOW), rng: insecureSeededRng('ro'), device: newDeviceKey(insecureSeededRng('ro-dev')), person: '', signer: null });
    const first = await mk();
    const second = await mk();
    expect(second.writable).toBe(false);
    await expect(restore({ file: await exportOf(o), signer: o.signerOf('mum'), fathom: second, store, anchor: o.s.fx.people.mum.pubkey, familyId: o.s.fx.familyId, keyStore: memoryKeyStore() })).rejects.toThrow(/read-only/);
    await second.close();
    await first.close();
  });
});

describe('restore: the export is untrusted (spec 05 §6, 06 §6)', () => {
  it('an altered event line is dropped as invalid and never stored', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await tamper(o, (c) => {
      const i = c.events.findIndex((l) => (parseWire(l) as { kind: number }).kind === 4460);
      const ev = parseWire(c.events[i]!) as { sig: string };
      ev.sig = (ev.sig[0] === '0' ? '1' : '0') + ev.sig.slice(1);
      c.events[i] = JSON.stringify(ev);
    });
    const original_ = (await o.store.readAll()).events.length;
    const r = await restore(args(o, f, file));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.dropped).toBe(1);
    expect(r.imported).toBe(original_ - 1);
    // Also an event whose content changed under its id (id no longer matches).
    const g = await fresh(o.s.fx.people.mum.pubkey);
    const file2 = await tamper(o, (c) => {
      const i = c.events.findIndex((l) => (parseWire(l) as { kind: number }).kind === 4460);
      const ev = parseWire(c.events[i]!) as { content: string };
      ev.content = ev.content.slice(0, -2) + (ev.content.endsWith('AA') ? 'BB' : 'AA');
      c.events[i] = JSON.stringify(ev);
    });
    const r2 = await restore(args(o, g, file2));
    expect(r2.ok && r2.dropped).toBe(1);
  }, 30_000);

  it('an event barrier row is kept only if its cause is a tombstone or purge in the file, and never for an event in the file (spec 05 §9 Restore)', async () => {
    const o = await original();
    const c = await withCauses(o);
    const f = await fresh();
    const mumPhone = o.s.fx.devices.mumPhone.pubkey;
    const row = (id: string, cause: string | null): ExportedDeleted => ({ id, author: mumPhone, c: 900, l: '900', cause });
    const byTomb = row('a1'.repeat(32), c.tomb.id);
    const byPurge = row('a2'.repeat(32), c.purge.id);
    const file = await tamper(o, ({ deleted }) => {
      deleted.push(
        byTomb,
        byPurge,
        row('a3'.repeat(32), 'ee'.repeat(32)), // a cause nowhere in the file
        row('a4'.repeat(32), null), // no cause at all
        row('a5'.repeat(32), c.plain.id), // a cause that is a fact in the file but neither a tombstone nor a purge
        row('a6'.repeat(32), c.purge.id), // a purge that does not list this id
        row('a7'.repeat(32), c.create.id), // a create is not a tombstone either
        row(c.plain.id, c.tomb.id), // a valid cause, but the id is itself an event in the file
      );
    });
    expect((await restore(args(o, f, file))).ok).toBe(true);
    expect((await f.store.deletedRows()).map((d) => [d.id, d.type, d.cause])).toEqual([
      [byTomb.id, 'event', c.tomb.id],
      [byPurge.id, 'event', c.purge.id],
    ]);
  }, 30_000);

  it('blob barrier rows round-trip: a restored device still refuses an erased blob, and the file does not store a blob it bars itself (spec 05 §9 Contents, §7)', async () => {
    const o = await original();
    const inFile = (await withCauses(o)).tomb.id; // spec 05 §9 Restore: the cause must be a tombstone or purge in the file
    const erased = toHex(sha256(utf8('an erased photo')));
    await o.store.commit({ deleted: { put: [{ id: erased, type: 'blob', author: null, c: null, l: null, cause: inFile, at: 5 }] } });
    const out = (await openExport(await exportOf(o), o.signerOf('mum')))!;
    expect(out.manifest.deletedBlobs).toEqual([{ id: erased, cause: inFile }]);
    expect(out.manifest.deleted).toEqual([]);

    const f = await fresh(o.s.fx.people.mum.pubkey);
    expect((await restore(args(o, f, await exportOf(o)))).ok).toBe(true);
    expect((await f.store.deletedRows()).map((d) => [d.id, d.type, d.cause])).toEqual([[erased, 'blob', inFile]]);
    const bytes = utf8('an erased photo');
    expect(await f.fathom.receiveBlobs([{ sha256: erased, bytes }])).toEqual({ stored: [], dropped: [{ sha256: erased, reason: 'deleted' }] });

    // A file that carries bytes under a hash it also bars does not get them stored.
    const g = await fresh(o.s.fx.people.mum.pubkey);
    const file = await tamper(o, (c) => {
      c.blobs.set(erased, bytes);
    });
    const r = await restore(args(o, g, file));
    expect(r.ok && r.blobs).toBe(3);
    expect(r.ok && r.barred).toBe(1);
    expect(await g.store.blob(erased)).toBeNull();
  }, 30_000);

  it('a blob barrier row is kept only if its cause is a tombstone or purge in the file, and never for a hash a fact in the file still names (spec 05 §9 Restore, §7)', async () => {
    const o = await original();
    const c = await withCauses(o);
    const f = await fresh();
    const kept = { id: 'b1'.repeat(32), cause: c.tomb.id };
    const keptByPurge = { id: 'b2'.repeat(32), cause: c.purge.id };
    const file = await tamper(o, ({ deletedBlobs }) => {
      deletedBlobs.push(
        kept,
        keptByPurge,
        { id: 'b3'.repeat(32), cause: 'ee'.repeat(32) }, // a cause nowhere in the file
        { id: 'b4'.repeat(32), cause: null },
        { id: 'b5'.repeat(32), cause: c.plain.id }, // a fact in the file, but not a tombstone or purge
        { id: c.named, cause: c.tomb.id }, // a valid cause, but a fact in the file still names this hash (§7's exception)
      );
    });
    expect((await restore(args(o, f, file))).ok).toBe(true);
    expect((await f.store.deletedRows()).map((d) => [d.id, d.type, d.cause])).toEqual([
      [kept.id, 'blob', c.tomb.id],
      [keptByPurge.id, 'blob', c.purge.id],
    ]);
    // The forged hashes are not barred: such a blob is still taken. So is the one the file's fact still names.
    const bytes = utf8('not erased at all');
    expect((await f.fathom.receiveBlobs([{ sha256: toHex(sha256(bytes)), bytes }])).stored).toEqual([toHex(sha256(bytes))]);
  }, 30_000);

  it('the same value in the event rows and the blob rows does not reject the file, and each list acts only on its own key space (spec 05 §9 Restore, §7)', async () => {
    const o = await original();
    const c = await withCauses(o);
    const f = await fresh();
    const both = 'c1'.repeat(32); // an erased event id that an erased entry also named as a media hash
    const onlyEvent = 'c2'.repeat(32);
    const onlyBlob = 'c3'.repeat(32);
    const file = await tamper(o, ({ deleted, deletedBlobs }) => {
      const ev = (id: string): ExportedDeleted => ({ id, author: o.s.fx.devices.mumPhone.pubkey, c: 900, l: '900', cause: c.tomb.id });
      deleted.push(ev(both), ev(onlyEvent));
      deletedBlobs.push({ id: both, cause: c.tomb.id }, { id: onlyBlob, cause: c.tomb.id });
    });
    expect((await restore(args(o, f, file))).ok).toBe(true);
    expect((await f.store.deletedRows()).map((d) => [d.id, d.type]).sort()).toEqual([[both, 'blob'], [both, 'event'], [onlyBlob, 'blob'], [onlyEvent, 'event']].sort());
    expect(await f.store.deletedIds([both, onlyEvent, onlyBlob])).toEqual(new Set([both, onlyEvent]));
    expect(await f.store.deletedBlobHashes([both, onlyEvent, onlyBlob])).toEqual(new Set([both, onlyBlob]));
    // The export of the restored device round-trips too.
    const again = (await openExport(await writeExport({ keyStore: f.keyStore, store: f.store, device: f.device, person: o.s.fx.people.mum.pubkey, record: o.s.fx.record, app: 'fathom-test', rng: insecureSeededRng('exp2'), clock: fixedClock(NOW) }), o.signerOf('mum')))!;
    expect(again.manifest.deleted.map((d) => d.id).sort()).toEqual([both, onlyEvent].sort());
    expect(again.manifest.deletedBlobs.map((d) => d.id).sort()).toEqual([both, onlyBlob].sort());
  }, 30_000);

  it('a blob under the wrong name is not stored', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const wrong = '00'.repeat(32);
    const file = await tamper(o, (c) => c.blobs.set(wrong, utf8('not what the name says')));
    const r = await restore(args(o, f, file));
    expect(r.ok && r.blobs).toBe(3);
    expect(await f.store.blob(wrong)).toBeNull();
    expect((await f.store.readAll()).blobHashes).not.toContain(wrong);
  });

  it('a forged record that the anchor never signed is offered as a seed but never trusted, nor kept (M1c final review L7)', async () => {
    const o = await original();
    // The forged record sits in a real family fact, readable with the vault roots, so it is a candidate...
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const r = await restore(args(o, f, await exportOf(o)));
    expect(r.ok).toBe(true);
    // ...but only the accepted chain is persisted (spec 05 §9)...
    const seeds: string[] = JSON.parse((await readSealedMeta(f.store, f.keyStore, META.records))!);
    expect(seeds).not.toContain(wireJson(o.forged));
    expect(seeds).toEqual(o.s.fx.recordEvents.map(wireJson));
    // ...and the session, judging from the anchor, does not use it.
    const snap = f.fathom.snapshot()!;
    expect(snap.records.map((x) => x.eventId)).not.toContain(o.forged.id);
    expect(snap.records[snap.records.length - 1]!.version).toBe(2);
    expect(snap.records[snap.records.length - 1]!.managing).toBe(o.s.fx.people.mum.pubkey);
  });

  it('a different anchor trusts no record: nothing folds and everything stays parked', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const r = await restore(args(o, f, await exportOf(o), { anchor: o.s.fx.people.dad.pubkey }));
    expect(r.ok && r.warning).toBe('no-family-record');
    expect(f.fathom.snapshot()).toBeNull();
    expect((await f.store.readAll()).events.every((e) => e.kind === 1059)).toBe(true);
  });

  it('a root lock for a vault the record knows nothing of is counted as needing the binding check', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const rng = insecureSeededRng('extra-lock');
    const extra = buildRootLock({ device: o.s.fx.devices.mumPhone, recipient: o.s.fx.people.mum.pubkey, vaultId: toHex(rng.bytes(16)), root: toHex(rng.bytes(32)), rng, clock: fixedClock(NOW) });
    const file = await tamper(o, (c) => c.events.push(wireJson(extra)));
    const r = await restore(args(o, f, file));
    expect(r.ok && r.roots).toBe(5);
    expect(r.ok && r.needsBinding).toBe(1);
  });

  it('a root lock addressed to someone else is not opened, but kept as stored (spec 05 §9)', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const rng = insecureSeededRng('dad-lock');
    const toDad = buildRootLock({ device: o.s.fx.devices.mumPhone, recipient: o.s.fx.people.dad.pubkey, vaultId: toHex(rng.bytes(16)), root: toHex(rng.bytes(32)), rng, clock: fixedClock(NOW) });
    const file = await tamper(o, (c) => c.events.push(wireJson(toDad)));
    const signer = o.signerOf('mum');
    const r = await restore(args(o, f, file, { signer }));
    expect(r.ok && r.roots).toBe(4);
    expect(r.ok && r.notForThisDevice).toBe(3); // with the fixture's locks to sam and dad; counted apart from `dropped`
    expect(r.ok && r.dropped).toBe(0);
    expect(signer.requests.filter((q) => q.method === 'nip44_decrypt')).toHaveLength(1 + 4 * 3); // the export key, then mum's 4 locks
    expect((await f.store.events()).find((e) => e.id === toDad.id)?.wire).toBe(wireJson(toDad));
  });
});

describe('restore: the exporting device (spec 05 §9)', () => {
  it('a known exporter gives no warning; an unknown one still imports, with unknown-exporter', async () => {
    const o = await original();
    const known = await restore(args(o, await fresh(o.s.fx.people.mum.pubkey), await exportOf(o)));
    expect(known.ok && known.warning).toBeUndefined();

    const stranger = newDeviceKey(insecureSeededRng('stranger'));
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await tamper(o, () => {}, stranger);
    const r = await restore(args(o, f, file));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warning).toBe('unknown-exporter');
    expect(r.imported).toBeGreaterThan(0);
    expect(f.fathom.snapshot()!.model.items.size).toBeGreaterThan(0);
  });
});


/** A root lock built by `device` for `recipient`, with its wrap dated up to two days before `at`. */
const lockBy = (device: ReturnType<typeof newDeviceKey>, recipient: string, vaultId: string, root: string, seed: string, at = NOW): VerifiedEvent => {
  const rng = insecureSeededRng(seed);
  return buildRootLock({ device, recipient, vaultId, root, rng, clock: fixedClock(at) });
};

const marker = async (store: Store) => {
  const m = await store.meta('restore');
  return m === null ? null : (JSON.parse(m) as { fileHash: string; triedWraps: string[] });
};

describe('restore: junk wraps slow it, never stop it (spec 05 §6, 06 §6)', () => {
  it('512 stranger-built locks dated before the real ones use the budget; the next call reaches the real roots', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const stranger = newDeviceKey(insecureSeededRng('flood-stranger'));
    const mum = o.s.fx.people.mum.pubkey;
    const junkRoots: { vault: string; root: string }[] = [];
    const junk = Array.from({ length: 512 }, (_, i) => {
      const r = insecureSeededRng('junk' + i);
      junkRoots.push({ vault: toHex(r.bytes(16)), root: toHex(r.bytes(32)) });
      return lockBy(stranger, mum, junkRoots[i]!.vault, junkRoots[i]!.root, 'junk-lock' + i, NOW - 30 * 86_400);
    });
    const file = await tamper(o, (c) => c.events.unshift(...junk.map(wireJson)));

    const r1 = await restore(args(o, f, file));
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    // The junk is older, so it is opened first and eats the budget; judged `unbound` while keys may still arrive, it is
    // not settled (M1c final review L6), and the 4 real locks are still unopened.
    expect(r1.remainingLocks).toBe(516);
    expect(r1.roots).toBe(0);
    expect(r1.rootOutcomes.every((x) => x.outcome === 'unbound')).toBe(true);
    for (const v of Object.values(o.s.fx.vaults)) expect(await f.keyStore.get(rootKeyName(v.vaultId, rootFingerprint(v.root)))).toBeNull();
    expect((await marker(f.store))!.triedWraps.length).toBe(0);
    expect((await marker(f.store) as unknown as { unboundWraps: string[] }).unboundWraps.length).toBe(512);

    // Same file again: the store is not empty, but the marker says this is the same restore. Never-opened locks go
    // first, so the real roots are reached however much junk there is; the rest of the budget re-judges junk.
    const r2 = await restore(args(o, f, file));
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.roots).toBe(4);
    expect(r2.rootOutcomes.filter((x) => x.outcome !== 'unbound').map((x) => x.outcome)).toEqual(['current', 'current', 'current', 'current']);
    for (const v of Object.values(o.s.fx.vaults)) expect(await f.keyStore.get(rootKeyName(v.vaultId, rootFingerprint(v.root)))).toEqual(fromHex(v.root, 32));
    expect(f.fathom.snapshot()!.model.items).toEqual(o.fathom.snapshot()!.model.items);
    // Roots were stored this call, so the junk is judged again next time.
    expect(r2.remainingLocks).toBe(512);

    // A call that changes nothing settles the junk for good, and the marker goes.
    const r3 = await restore(args(o, f, file));
    expect(r3.ok && r3.remainingLocks).toBe(0);
    expect(await marker(f.store)).toBeNull();
    // The junk roots were never stored.
    for (const j of [junkRoots[0]!, junkRoots[511]!]) expect(await f.keyStore.get(rootKeyName(j.vault, rootFingerprint(j.root)))).toBeNull();
    expect((await restore(args(o, f, file))).ok).toBe(false); // finished: a further call sees a non-empty store with no marker
  }, 180_000);

  it('a small budget walks the locks oldest first, a few per call, until none remain', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    const left: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await restore(args(o, f, file, { budget: 1 }));
      expect(r.ok).toBe(true);
      if (r.ok) left.push(r.remainingLocks);
    }
    expect(left).toEqual([3, 2, 1, 0]);
    expect(await marker(f.store)).toBeNull();
    expect(f.fathom.snapshot()!.model.items).toEqual(o.fathom.snapshot()!.model.items);
    for (const v of Object.values(o.s.fx.vaults)) expect(await f.keyStore.get(rootKeyName(v.vaultId, rootFingerprint(v.root)))).toEqual(fromHex(v.root, 32));
  });
});

describe('restore: a signer that does not answer never settles a lock (spec 05 §9, M1c final review H2)', () => {
  it('a decrypt that fails once (asleep) stops the call with waiting-for-signer; the next call opens the real lock', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    const real = o.signerOf('mum');
    // The first decrypt is the export key (openExport); the second is the first root lock's wrap layer: that one fails.
    let calls = 0;
    const flaky = { ...real, nip44: { ...real.nip44, decrypt: async (peer: string, ct: string) => {
      calls++;
      if (calls === 2) throw Object.assign(new Error('the signer is asleep'), { name: 'SignerUnavailable' });
      return real.nip44.decrypt(peer, ct);
    } } };
    const r1 = await restore(args(o, f, file, { signer: flaky }));
    expect(r1).toEqual({ ok: false, reason: 'waiting-for-signer', remainingLocks: 4 });
    // Nothing counted as tried; the events are in, and the marker stays for the next call.
    expect((await marker(f.store))!.triedWraps).toEqual([]);
    for (const v of Object.values(o.s.fx.vaults)) expect(await f.keyStore.get(rootKeyName(v.vaultId, rootFingerprint(v.root)))).toBeNull();

    const r2 = await restore(args(o, f, file, { signer: flaky }));
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.roots).toBe(4);
    expect(r2.remainingLocks).toBe(0);
    for (const v of Object.values(o.s.fx.vaults)) expect(await f.keyStore.get(rootKeyName(v.vaultId, rootFingerprint(v.root)))).toEqual(fromHex(v.root, 32));
    expect(await marker(f.store)).toBeNull();
    expect(f.fathom.snapshot()!.model.items).toEqual(o.fathom.snapshot()!.model.items);
  });
});

describe('restore: a signer that does not answer the export key (spec 05 §9, 03 §3)', () => {
  it.each(['SignerUnavailable', 'TimeoutError'])('%s is waiting-for-signer, not cannot-open, and nothing is written; the next call restores', async (name) => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    const real = o.signerOf('mum');
    let asleep = true;
    const flaky = { ...real, nip44: { ...real.nip44, decrypt: async (peer: string, ct: string) => {
      if (asleep) throw Object.assign(new Error('the signer is asleep'), { name });
      return real.nip44.decrypt(peer, ct);
    } } };
    expect(await restore(args(o, f, file, { signer: flaky }))).toEqual({ ok: false, reason: 'waiting-for-signer', remainingLocks: null });
    expect((await f.store.readAll()).events).toEqual([]);
    expect(await marker(f.store)).toBeNull();
    asleep = false;
    const r = await restore(args(o, f, file, { signer: flaky }));
    expect(r.ok).toBe(true);
  });
});

describe('restore: roots are stored only once accepted (spec 06 §6)', () => {
  const rngFor = (seed: string) => insecureSeededRng(seed);

  it('a stranger\'s lock for an unknown vault is reported unbound and never stored; one from the restoring person\'s own bound device is stored', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const mum = o.s.fx.people.mum.pubkey;
    const r1 = rngFor('unbound');
    const strangerVault = toHex(r1.bytes(16));
    const strangerRoot = toHex(r1.bytes(32));
    const boundVault = toHex(r1.bytes(16));
    const boundRoot = toHex(r1.bytes(32));
    const stranger = newDeviceKey(rngFor('stranger-dev'));
    const file = await tamper(o, (c) => c.events.push(wireJson(lockBy(stranger, mum, strangerVault, strangerRoot, 'l1')), wireJson(lockBy(o.s.fx.devices.mumPhone, mum, boundVault, boundRoot, 'l2'))));
    const r = await restore(args(o, f, file));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const by = (v: string) => r.rootOutcomes.find((x) => x.vaultId === v)!;
    expect(by(strangerVault)).toMatchObject({ outcome: 'unbound', from: stranger.pubkey, rootFp: rootFingerprint(strangerRoot) });
    expect(by(boundVault)).toMatchObject({ outcome: 'bound', from: o.s.fx.devices.mumPhone.pubkey });
    expect(r.roots).toBe(5);
    expect(r.needsBinding).toBe(2);
    expect(await f.keyStore.get(rootKeyName(strangerVault, rootFingerprint(strangerRoot)))).toBeNull();
    expect(await f.keyStore.get(rootKeyName(boundVault, rootFingerprint(boundRoot)))).toEqual(fromHex(boundRoot, 32));
  });

  it('an unbound verdict is not settled: judged again on a later call, once the sender is bound, it is stored (M1c final review L6)', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const mum = o.s.fx.people.mum.pubkey;
    const r0 = rngFor('rejudge');
    const vault = toHex(r0.bytes(16));
    const root = toHex(r0.bytes(32));
    // Oldest, so with budget 1 it is opened first, while no key can yet show that mum's phone is bound.
    const file = await tamper(o, (c) => c.events.push(wireJson(lockBy(o.s.fx.devices.mumPhone, mum, vault, root, 'l-rejudge', NOW - 30 * 86_400))));
    const first = await restore(args(o, f, file, { budget: 1 }));
    expect(first.ok && first.rootOutcomes.map((x) => x.outcome)).toEqual(['unbound']);
    let r = first;
    for (let i = 0; i < 10 && r.ok && r.remainingLocks > 0; i++) r = await restore(args(o, f, file, { budget: 1 }));
    expect(r.ok && r.remainingLocks).toBe(0);
    expect(await f.keyStore.get(rootKeyName(vault, rootFingerprint(root)))).toEqual(fromHex(root, 32));
  });

  it('a bound device that is not a root holder of the vault does not pass the binding check (a child\'s phone, for an unknown vault)', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const r1 = rngFor('child-lock');
    const vault = toHex(r1.bytes(16));
    const root = toHex(r1.bytes(32));
    const file = await tamper(o, (c) => c.events.push(wireJson(lockBy(o.s.fx.devices.samPhone, o.s.fx.people.mum.pubkey, vault, root, 'l3'))));
    const r = await restore(args(o, f, file));
    expect(r.ok && r.rootOutcomes.find((x) => x.vaultId === vault)?.outcome).toBe('unbound');
    expect(await f.keyStore.get(rootKeyName(vault, rootFingerprint(root)))).toBeNull();
  });

  it('a lock for a vault the record does not list counts only from a device of the restoring person (spec 06 §6: their own vault)', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const r1 = rngFor('other-guardian');
    const vault = toHex(r1.bytes(16));
    const root = toHex(r1.bytes(32));
    const dadPhone = o.s.fx.devices.dadPhone;
    // Dad is a guardian and his phone is bound and not removed, but he is not the person restoring.
    const file = await tamper(o, (c) => c.events.push(wireJson(lockBy(dadPhone, o.s.fx.people.mum.pubkey, vault, root, 'l4'))));
    const r = await restore(args(o, f, file));
    expect(f.fathom.snapshot()!.model.devices.get(dadPhone.pubkey)).toMatchObject({ person: o.s.fx.people.dad.pubkey, by: null });
    expect(r.ok && r.rootOutcomes.find((x) => x.vaultId === vault)?.outcome).toBe('unbound');
    expect(await f.keyStore.get(rootKeyName(vault, rootFingerprint(root)))).toBeNull();
  });

  it('a root the record lists a different root_fp for is read-only: stored under its own fingerprint, the current root untouched', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const old = toHex(rngFor('old-root').bytes(32));
    const mumVault = o.s.fx.vaults.mum;
    const file = await tamper(o, (c) => c.events.push(wireJson(lockBy(o.s.fx.devices.mumPhone, o.s.fx.people.mum.pubkey, mumVault.vaultId, old, 'l4'))));
    const r = await restore(args(o, f, file));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rootOutcomes.find((x) => x.rootFp === rootFingerprint(old))?.outcome).toBe('read-only');
    expect(await f.keyStore.get(rootKeyName(mumVault.vaultId, rootFingerprint(old)))).toEqual(fromHex(old, 32));
    expect(await f.keyStore.get(rootKeyName(mumVault.vaultId, rootFingerprint(mumVault.root)))).toEqual(fromHex(mumVault.root, 32));
    expect(r.rootOutcomes.filter((x) => x.outcome === 'current').length).toBe(4);
  });

  it('with no trusted record nothing is stored and every lock stays to be tried', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const r = await restore(args(o, f, await exportOf(o), { anchor: o.s.fx.people.dad.pubkey }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roots).toBe(0);
    expect(r.remainingLocks).toBe(4);
    for (const v of Object.values(o.s.fx.vaults)) expect(await f.keyStore.get(rootKeyName(v.vaultId, rootFingerprint(v.root)))).toBeNull();
  });
});

describe('restore: any guardian can restore (spec 05 §9 Contents)', () => {
  it('dad, a guardian who is not the managing one, restores his own export and his vault comes back', async () => {
    const o = await original();
    const { dadPhone } = o.s.fx.devices;
    const dadPubkey = o.s.fx.people.dad.pubkey;
    const v1 = o.s.fx.recordEvents[0]!;
    const v2 = o.s.fx.recordEvents[1]!;
    const dadStore = memoryStore();
    const dadKeys = memoryKeyStore();
    // His old phone could read the managing guardian's `family` tier (its key came to that device), so it learned v2
    // from mum's `family` fact; he was given only v1 at setup (spec 05 §9 Contents, M1c final review H3).
    for (const v of Object.values(o.s.fx.vaults)) await dadKeys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    // Mum's phone's events, among them the two `family` facts carrying v1 and v2.
    const famFacts = o.s.events.filter((e) => e.pubkey === o.s.fx.devices.mumPhone.pubkey);
    const dadEvents = o.s.events.filter((e) => e.pubkey === dadPhone.pubkey);
    const dadLock = lockBy(dadPhone, dadPubkey, o.s.fx.vaults.dad.vaultId, o.s.fx.vaults.dad.root, 'dad-lock');
    await dadStore.commit({
      events: { put: [...dadEvents.map((e) => rowOf(e, true)), ...famFacts.map((e) => rowOf(e, false)), rowOf(dadLock, false)] },
      meta: await sealedMeta(dadKeys, { [META.anchor]: o.s.fx.people.mum.pubkey, [META.familyId]: o.s.fx.familyId, [META.records]: JSON.stringify([wireJson(v1)]) }),
    });
    const dadOld = await open(dadStore, dadKeys, dadPhone, dadPubkey);
    expect(dadOld.snapshot()!.records.map((r) => r.version)).toEqual([1, 2]);
    // The session keeps the accepted chain in `meta`, so the export carries it.
    expect(JSON.parse((await readSealedMeta(dadStore, dadKeys, META.records))!)).toEqual([wireJson(v1), wireJson(v2)]);
    const file = await writeExport({ keyStore: dadKeys, store: dadStore, device: dadPhone, person: dadPubkey, record: o.s.fx.record, app: 'fathom-test', rng: insecureSeededRng('dad-exp'), clock: fixedClock(NOW) });
    expect(o.s.fx.record.managing).not.toBe(dadPubkey);
    expect((await openExport(file, o.signerOf('dad')))!.manifest.records).toEqual([v1, v2].sort((a, b) => (a.id < b.id ? -1 : 1)).map(wireJson));

    const f = await fresh(dadPubkey);
    const r = await restore({ file, signer: o.signerOf('dad'), fathom: f.fathom, store: f.store, anchor: o.s.fx.people.mum.pubkey, familyId: o.s.fx.familyId, keyStore: f.keyStore });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warning).toBeUndefined();
    expect(r.roots).toBe(1);
    // Mum's facts stay unreadable here (no key for her tiers), so v2 can only have come from the manifest.
    expect(r.parked).toBe(famFacts.length);
    const snap = f.fathom.snapshot()!;
    expect(snap.records[snap.records.length - 1]!.version).toBe(2);
    const item = [...snap.model.items.values()].find((i) => i.item === '0c'.repeat(16))!;
    expect(item.result.state?.fields.text).toBe('dad family');
  });
});

/** Dad's locked profile as a re-key reads it: his old phone's database (the chain v1 given, v2 learned from mum's `family` fact, sealed in `meta`, with its meta lock made by his device). */
async function dadsLockedProfile(o: Orig) {
  const { dadPhone } = o.s.fx.devices;
  const dadPubkey = o.s.fx.people.dad.pubkey;
  const v1 = o.s.fx.recordEvents[0]!;
  const dadStore = memoryStore();
  const dadKeys = memoryKeyStore();
  for (const v of Object.values(o.s.fx.vaults)) await dadKeys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  const famFacts = o.s.events.filter((e) => e.pubkey === o.s.fx.devices.mumPhone.pubkey);
  const dadEvents = o.s.events.filter((e) => e.pubkey === dadPhone.pubkey);
  const dadLock = lockBy(dadPhone, dadPubkey, o.s.fx.vaults.dad.vaultId, o.s.fx.vaults.dad.root, 'dad-lock');
  await dadStore.commit({
    events: { put: [...dadEvents.map((e) => rowOf(e, true)), ...famFacts.map((e) => rowOf(e, false)), rowOf(dadLock, false)] },
    meta: await sealedMeta(dadKeys, { [META.anchor]: o.s.fx.people.mum.pubkey, [META.familyId]: o.s.fx.familyId, [META.records]: JSON.stringify([wireJson(v1)]) }),
  });
  // His old profile in use: it learned v2 from mum's `family` fact and keeps the chain sealed in `meta`; opening it as the writer made the meta lock.
  const dadOld = await open(dadStore, dadKeys, dadPhone, dadPubkey);
  expect(dadOld.snapshot()!.records.map((r) => r.version)).toEqual([1, 2]);
  await dadOld.close();
  expect(await dadStore.meta(META.metaLock)).not.toBeNull();
  return { dadStore, dadKeys, dadPhone, dadPubkey, v1 };
}


describe('re-key by a guardian who is not the managing one (spec 05 §4 meta lock, 15 §4 "Nothing saved is lost")', () => {
  it('dad\'s forgotten-lock re-key keeps his vault and the whole record chain, through the meta lock: one extra nip44_decrypt', async () => {
    const o = await original();
    const { dadStore, dadPhone, dadPubkey, v1 } = await dadsLockedProfile(o);
    expect(o.s.fx.record.managing).not.toBe(dadPubkey);

    // The re-key reads the locked profile without its keys: the chain is in the meta lock's reach, not in the `family` tier he cannot read.
    const contents = await contentsFromStore({ store: dadStore, familyId: o.s.fx.familyId, person: dadPubkey, device: dadPhone.pubkey });
    expect(contents.manifest.records).toEqual([]);
    const signer = o.signerOf('dad');
    const f = await fresh(dadPubkey);
    const r = await restore({ contents, signer, fathom: f.fathom, store: f.store, anchor: o.s.fx.people.mum.pubkey, familyId: o.s.fx.familyId, keyStore: f.keyStore });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warning).toBeUndefined();
    expect(r.roots).toBe(1);
    expect(r.remainingLocks).toBe(0);
    const snap = f.fathom.snapshot()!;
    expect(snap.records.map((x) => x.version)).toEqual([1, 2]);
    expect(JSON.parse((await readSealedMeta(f.store, f.keyStore, META.records))!)).toEqual([wireJson(v1), wireJson(o.s.fx.recordEvents[1]!)]);
    const item = [...snap.model.items.values()].find((i) => i.item === '0c'.repeat(16))!;
    expect(item.result.state?.fields.text).toBe('dad family');
    // One root lock (3 decrypts) and the meta lock (1); nothing else is asked.
    expect(signer.count('nip44_decrypt')).toBe(4);
    expect(signer.requests.every((q) => q.method === 'nip44_decrypt')).toBe(true);

    // Without the meta lock this is what the sealed chain alone gave (the regression the lock closes): no family record, no root.
    const bare = { ...contents };
    delete bare.localMeta;
    const g = await fresh(dadPubkey);
    const lost = await restore({ contents: bare, signer: o.signerOf('dad'), fathom: g.fathom, store: g.store, anchor: o.s.fx.people.mum.pubkey, familyId: o.s.fx.familyId, keyStore: g.keyStore });
    expect(lost.ok && lost.roots).toBe(0);
    expect(lost.ok && lost.warning).toBe('no-family-record');
  });

  it('a meta lock planted by another device key (to the right identity, with a rolled-back chain sealed under its own key) is ignored: the re-key falls back exactly as without a lock', async () => {
    const o = await original();
    const { dadStore, dadPhone, dadPubkey, v1 } = await dadsLockedProfile(o);
    const attacker = newDeviceKey(insecureSeededRng('planted'));
    const key = insecureSeededRng('planted-key').bytes(32);
    await dadStore.commit({
      meta: {
        [META.metaLock]: buildMetaLock({ device: attacker, person: dadPubkey, key, rng: insecureSeededRng('planted-lock') }),
        [META.records]: createMetaVault(key, insecureSeededRng('planted-seal')).seal(META.records, JSON.stringify([wireJson(v1)])),
      },
    });
    const run = async (contents: ExportContents) => {
      const signer = o.signerOf('dad');
      const f = await fresh(dadPubkey);
      const r = await restore({ contents, signer, fathom: f.fathom, store: f.store, anchor: o.s.fx.people.mum.pubkey, familyId: o.s.fx.familyId, keyStore: f.keyStore });
      return { r, signer, versions: f.fathom.snapshot()?.records.map((x) => x.version) ?? null };
    };
    // The registry names dad\'s phone: a lock from any other key is dropped when the contents are built.
    const planted = await contentsFromStore({ store: dadStore, familyId: o.s.fx.familyId, person: dadPubkey, device: dadPhone.pubkey });
    expect(planted.localMeta).toBeUndefined();
    const bare = await run(planted);
    expect(bare.r.ok && bare.r.warning).toBe('no-family-record');
    expect(bare.versions).toBeNull();
    // Contents that claim the planted lock anyway (a caller that built them wrongly) are refused by restore: the signer is never asked for it.
    const claimed = { ...planted, localMeta: { lock: (await dadStore.meta(META.metaLock))!, records: await dadStore.meta(META.records), device: dadPhone.pubkey } };
    const viaRestore = await run(claimed);
    expect(viaRestore.versions).toEqual(bare.versions);
    expect(viaRestore.signer.count('nip44_decrypt')).toBe(bare.signer.count('nip44_decrypt'));
  });
});

describe('restore: interrupted restores resume (spec 05 §9)', () => {
  const wiresOf = (x: { events: EventRow[]; parked: { wire: string }[] }) => [...x.events.map((e) => e.wire), ...x.parked.map((p) => p.wire)].sort();
  const crashOn = (f: Awaited<ReturnType<typeof fresh>>, when: (w: Parameters<Store['commit']>[0]) => boolean) => {
    f.store.hooks.beforeComplete = (w) => {
      if (when(w)) throw new Error('disk gone');
    };
  };

  it('a failure before the events are stored leaves an empty store; the next call completes', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    crashOn(f, (w) => (w.blobs?.put?.length ?? 0) > 0);
    await expect(restore(args(o, f, file))).rejects.toThrow('disk gone');
    expect((await marker(f.store))?.fileHash).toBeTruthy();
    f.store.hooks.beforeComplete = undefined;
    const r = await restore(args(o, f, file));
    expect(r.ok && r.roots).toBe(4);
    expect(await marker(f.store)).toBeNull();
    expect(wiresOf(await f.store.readAll())).toEqual(wiresOf(await o.store.readAll()));
  });

  it('a failure after the events are stored does not leave not-empty forever: the same file resumes, another file is refused', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const file = await exportOf(o);
    crashOn(f, (w) => w.meta?.restore === null);
    await expect(restore(args(o, f, file))).rejects.toThrow('disk gone');
    expect((await f.store.readAll()).events.length).toBeGreaterThan(0);

    const other = await tamper(o, (c) => c.events.push('{"x":1}'));
    expect(await restore(args(o, f, other))).toEqual({ ok: false, reason: 'not-empty' });

    f.store.hooks.beforeComplete = undefined;
    const r = await restore(args(o, f, file));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.roots).toBe(4);
    expect(r.remainingLocks).toBe(0);
    expect(r.dropped).toBe(0);
    expect(await marker(f.store)).toBeNull();
    expect(wiresOf(await f.store.readAll())).toEqual(wiresOf(await o.store.readAll()));
    expect(f.fathom.snapshot()!.model.items).toEqual(o.fathom.snapshot()!.model.items);
    expect(await restore(args(o, f, file))).toEqual({ ok: false, reason: 'not-empty' });
  });
});

describe('restore: review lows (spec 15 §3-§4, 04 §1)', () => {
  it('two candidate roots sharing the 8-hex fingerprint prefix: the lookup tries each, so the real one still reads the family facts (M2 final review L6)', async () => {
    const o = await original();
    const mum = o.s.fx.people.mum.pubkey;
    const f = await fresh(mum);
    // A junk root lock dated before the real ones, whose root claims the prefix of mum's own vault root.
    const junkRoot = toHex(insecureSeededRng('fp8-junk-root').bytes(32));
    collide.set(junkRoot, rootFingerprint(o.s.fx.vaults.mum.root).slice(0, 8) + '0'.repeat(56));
    try {
      const stranger = newDeviceKey(insecureSeededRng('fp8-stranger'));
      const junk = lockBy(stranger, mum, 'ab'.repeat(16), junkRoot, 'fp8-junk-lock', NOW - 30 * 86_400);
      // The manifest carries no record, so the seeds come only from the `family` facts the roots open.
      const file = await tamper(o, (c) => c.events.unshift(wireJson(junk)), undefined, { records: [] });
      const r = await restore(args(o, f, file));
      expect(r.ok && r.warning).toBeUndefined();
      expect(f.fathom.snapshot()!.records.map((x) => x.version)).toEqual([1, 2]);
    } finally {
      collide.delete(junkRoot);
    }
  });

  it('restore commits its marker, blobs and barrier rows through the session, and the session refuses them once closed (M2 final review L3; spec 15 §3)', async () => {
    const o = await original();
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const through: unknown[] = [];
    const spied: Fathom = { ...f.fathom, snapshot: () => f.fathom.snapshot(), [SESSION_COMMIT]: (w) => (through.push(w), f.fathom[SESSION_COMMIT](w)), get writable() { return f.fathom.writable; } };
    expect((await restore({ ...args(o, f, await exportOf(o)), fathom: spied })).ok).toBe(true);
    // The marker (start and end) and the blob group went through the session.
    expect(through.length).toBeGreaterThanOrEqual(3);
    // After a close nothing more is committed through the session.
    await f.fathom.close();
    await expect(f.fathom[SESSION_COMMIT]({ meta: { late: '1' } })).rejects.toThrow('the session is closed');
    expect(await f.store.meta('late')).toBeNull();
  });

  it('a blob in the file that does not match its name is skipped and counted, and everything else is restored (spec 05 §9)', async () => {
    const o = await original();
    const whole = o.blobs[2]!;
    const name = toHex(sha256(whole));
    const file = await tamper(o, (c) => void c.blobs.set(name, whole.map((b, i) => (i === 0 ? b ^ 1 : b))));
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const r = await restore(args(o, f, file));
    expect(r.ok && [r.blobs, r.damaged]).toEqual([2, 1]);
    expect(await f.store.blob(name)).toBeNull();
    for (const b of [o.blobs[0]!, o.blobs[1]!]) expect((await f.store.blob(toHex(sha256(b))))!.bytes).toEqual(b);
    expect((await f.store.readAll()).events.length).toBeGreaterThan(0);
  });

  it('a file that stops holding after it was opened is cannot-open, not a stray error; what is stored stays', async () => {
    const o = await original();
    const copy = (await exportOf(o)).slice();
    const opened = await openExportSource(bytesSource(copy), o.signerOf('mum'));
    if (opened === null || 'signerError' in opened) throw new Error('did not open');
    copy[copy.length - 5] = copy[copy.length - 5]! ^ 1;
    const f = await fresh(o.s.fx.people.mum.pubkey);
    const { file: _file, ...rest } = args(o, f, copy);
    const r = await restore({ ...rest, contents: opened });
    expect(r).toEqual({ ok: false, reason: 'cannot-open' });
    opened.close();
  });
});
