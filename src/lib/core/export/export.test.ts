import { sha256 } from '@noble/hashes/sha2.js';
import { sealedMeta } from '../../../../test/sealed-meta';
import * as nip44 from 'nostr-tools/nip44';
import { describe, expect, it } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { concat, equalBytes, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault, metaKeyName, DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX, DEVICE_SETUP_PROOF_META_PREFIX } from '../keys/meta-seal';
import { fixedClock, type IdentitySigner, insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import type { EventRow, ParkedRow } from '../store/store';
import { COVERAGE } from './coverage';
import { META } from '../store/store';
import { contentsFromStore, type ExportContents, openExport as openExportRaw, readExportHeader, writeExport } from './export';
import { buildContainer, CHUNK_SIZE, encryptBody, headerHashOf, parseContainer } from './format';
import { writePack } from './pack';

const FULL = CHUNK_SIZE + 16;

/** `openExport` for tests that expect the signer to answer: contents or null, failing loudly on a signer error. */
async function openExport(file: Uint8Array, signer: IdentitySigner): Promise<ExportContents | null> {
  const r = await openExportRaw(file, signer);
  if (r && 'signerError' in r) throw new Error('unexpected signer error');
  return r;
}

function eventRow(ev: VerifiedEvent): EventRow {
  const t = readFactTags(ev);
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored: false, storedAt: 0 };
}

async function setup(blobs: Uint8Array[] = []) {
  const s = scenario();
  s.standardFamily();
  s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0a'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'one' } });
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'two' } });
  s.fact('samPhone', 'sam', 'own', { type: 'entry', item: '0c'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'three' } });
  const wrap = s.fx.signAs('dad', { kind: 1059, created_at: 1_700_000_000, tags: [['p', s.fx.people.mum.pubkey]], content: 'wrapped' });
  const parkedEv = s.fact('tabletAda', 'ada', 'own', { type: 'entry', item: '0d'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'parked' } });
  const parked: ParkedRow = { id: parkedEv.id, wire: wireJson(parkedEv), author: parkedEv.pubkey, reason: 'unknown-device', since: 5, nextRetry: null };
  const stored = [...s.events.filter((e) => e.id !== parkedEv.id), wrap];
  const store = memoryStore();
  const blobRows = blobs.map((bytes) => ({ sha256: toHex(sha256(bytes)), bytes, servers: {} }));
  await store.commit({ events: { put: stored.map(eventRow) }, parked: { put: [parked] }, blobs: { put: blobRows } });
  const exporter = { store, keyStore: memoryKeyStore(), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, record: s.fx.record, app: 'fathom-test', rng: insecureSeededRng('export-test'), clock: fixedClock(1_800_000_000) };
  return { s, store, stored, parkedEv, wrap, blobRows, exporter, signer: (p: 'mum' | 'dad' | 'sam' | 'ada') => fakeSigner({ key: s.fx.people[p].key }) };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** A container around an arbitrary pack, sealed correctly under its own header (the shape of a crafted but well-keyed file). */
function craft(t: Setup, pack: Uint8Array, o: { from?: 'mumPhone' | 'dadPhone'; order?: ('mum' | 'dad')[]; key?: Uint8Array; nonce8?: Uint8Array } = {}): Uint8Array {
  const rng = insecureSeededRng('craft');
  const device = t.s.fx.devices[o.from ?? 'mumPhone'];
  const exportKey = o.key ?? rng.bytes(32);
  const nonce8 = o.nonce8 ?? rng.bytes(8);
  const keys = (o.order ?? ['mum', 'dad']).map((n) => {
    const p = t.s.fx.people[n].pubkey;
    return { p, k: nip44.encrypt(toHex(exportKey), nip44.getConversationKey(device.secretKey, p), rng.bytes(32)) };
  });
  const header = { from: device.pubkey, nonce: toHex(nonce8), keys };
  return buildContainer(header, encryptBody(pack, exportKey, nonce8, headerHashOf(header)));
}

const bodyOf = (file: Uint8Array): Uint8Array => file.subarray(parseContainer(file)!.bodyStart);

async function validParts(t: Setup) {
  const out = (await openExport(await writeExport({ ...t.exporter, store: memoryStore() }), t.signer('mum')))!;
  return { manifest: utf8(JSON.stringify(out.manifest)), events: new Uint8Array(0) };
}

const sortedIds = (evs: { id: string }[]) => evs.map((e) => e.id).sort();

describe('export file (spec 05 §9)', () => {
  it('excludes sealed camera journals/proofs and unknown setup versions from file and local re-key contents', async () => {
    const t = await setup(), localArgs = { store: t.store, familyId: t.s.fx.familyId, person: t.exporter.person, device: t.exporter.device.pubkey };
    await t.store.commit({ meta: await sealedMeta(t.exporter.keyStore, { [META.familyId]: t.s.fx.familyId }) });
    const file = await writeExport(t.exporter), local = await contentsFromStore(localArgs);
    const vault = createMetaVault((await t.exporter.keyStore.get(metaKeyName))!, insecureSeededRng('setup-export-exclusion'));
    const meta: Record<string, string> = {};
    for (const name of [DEVICE_SETUP_INDEX_META_NAME, DEVICE_SETUP_JOURNAL_META_PREFIX + 'ab'.repeat(32), DEVICE_SETUP_PROOF_META_PREFIX + 'cd'.repeat(32)]) {
      meta[name] = vault.seal(name, 'private camera confirmation and outgoing evidence');
    }
    vault.wipe();
    meta['device-setup:unsupported-future'] = 'opaque unsupported setup metadata';
    await t.store.commit({ meta });
    expect(await writeExport({ ...t.exporter, rng: insecureSeededRng('export-test') })).toEqual(file);
    expect(await contentsFromStore(localArgs)).toEqual(local);
  });

  it('leaves drafts out: the file is byte for byte the same with a draft in the store (spec 07 §7)', async () => {
    const t = await setup([Uint8Array.of(1, 2, 3)]);
    const without = await writeExport(t.exporter);
    await t.store.putDraft({ id: 'd1', iv: Uint8Array.of(1), data: Uint8Array.of(2, 3, 4), updatedAt: 5 });
    const withDraft = await writeExport({ ...t.exporter, rng: insecureSeededRng('export-test') });
    expect(withDraft).toEqual(without);
    expect((await t.store.drafts()).length).toBe(1);
  });

  it('carries the trusted record chain in the manifest (from meta, or given), each verified on opening (spec 05 §9 Contents)', async () => {
    const t = await setup();
    const evs = t.s.fx.recordEvents;
    await t.store.commit({ meta: await sealedMeta(t.exporter.keyStore, { [META.records]: JSON.stringify(evs.map(wireJson)) }) });
    const fromMeta = (await openExport(await writeExport(t.exporter), t.signer('dad')))!;
    expect(fromMeta.manifest.records).toEqual(evs.map(wireJson).sort());
    expect(sortedIds(fromMeta.records)).toEqual(sortedIds(evs));
    // An explicit list wins over meta.
    const given = (await openExport(await writeExport({ ...t.exporter, records: [evs[0]!] }), t.signer('mum')))!;
    expect(given.records.map((e) => e.id)).toEqual([evs[0]!.id]);
    // A record whose signature was altered is dropped on opening, not trusted.
    const bad = { ...JSON.parse(wireJson(evs[0]!)), sig: '00'.repeat(64) };
    const { manifest, events } = await validParts(t);
    const m = { ...JSON.parse(new TextDecoder().decode(manifest)), records: [JSON.stringify(bad), wireJson(evs[1]!)] };
    const out = (await openExport(craft(t, writePack(utf8(JSON.stringify(m)), events, [])), t.signer('mum')))!;
    expect(out.records.map((e) => e.id)).toEqual([evs[1]!.id]);
  });

  it('round-trips events, blobs and the manifest for a guardian', async () => {
    const blobs = [Uint8Array.of(1, 2, 3), new Uint8Array(0), new Uint8Array(70_000).map((_, i) => i * 7)];
    const t = await setup(blobs);
    const file = await writeExport(t.exporter);
    const out = await openExport(file, t.signer('mum'));
    expect(out).not.toBeNull();
    const all = [...t.stored, t.parkedEv];
    // events.jsonl: the wire text of every events and parked row, byte for byte, sorted by id.
    expect(out!.events).toEqual(all.map((e) => wireJson(e)).sort((a, b) => (JSON.parse(a).id < JSON.parse(b).id ? -1 : 1)));
    expect(out!.events.map((l) => JSON.parse(l).id)).toEqual(sortedIds(all));
    expect(out!.blobs.size).toBe(3);
    for (const b of t.blobRows) expect(out!.blobs.get(b.sha256)).toEqual(b.bytes);
    expect(out!.manifest).toMatchObject({ format: 1, app: 'fathom-test', created: 1_800_000_000, person: t.s.fx.people.mum.pubkey, familyId: t.s.fx.familyId, events: all.length, blobs: 3 });
    expect(out!.manifest.coverage).toEqual({ kinds: [...COVERAGE.kinds], factTypes: [...COVERAGE.factTypes] });
  });

  it('counts per kind from the rows and per tier from the v tag', async () => {
    const t = await setup();
    const out = (await openExport(await writeExport(t.exporter), t.signer('dad')))!;
    const all = [...t.stored, t.parkedEv];
    const kinds: Record<string, number> = {};
    const tiers: Record<string, number> = {};
    for (const e of all) {
      kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
      const tag = readFactTags(e);
      if (tag) tiers[tag.tierId] = (tiers[tag.tierId] ?? 0) + 1;
    }
    expect(out.manifest.counts.kinds).toEqual(kinds);
    expect(out.manifest.counts.tiers).toEqual(tiers);
    expect(out.manifest.counts.kinds['1059']).toBe(1);
    expect(Object.keys(tiers).length).toBeGreaterThan(2);
  });

  it('writes the container layout and a header with every guardian and the person, deduplicated', async () => {
    const t = await setup();
    const file = await writeExport(t.exporter);
    expect(new TextDecoder().decode(file.subarray(0, 8))).toBe('FATHOM1\n');
    const h = readExportHeader(file)!;
    expect(h.from).toBe(t.s.fx.devices.mumPhone.pubkey);
    expect(h.nonce).toMatch(/^[0-9a-f]{16}$/);
    // Mum is both a guardian and the exporting person: one entry.
    expect(h.keys.map((k) => k.p)).toEqual([t.s.fx.people.mum.pubkey, t.s.fx.people.dad.pubkey]);
  });

  it('adds the exporting person when they are neither a guardian nor a child', async () => {
    const t = await setup();
    const { mum, dad, sam } = t.s.fx.people;
    // The standard family has no non-guardian adult, so take Sam out of the children list to stand in for one.
    const record = { ...t.s.fx.record, children: t.s.fx.record.children.filter((c) => c.pubkey !== sam.pubkey) };
    const h = readExportHeader(await writeExport({ ...t.exporter, record, person: sam.pubkey }))!;
    expect(h.keys.map((k) => k.p)).toEqual([mum.pubkey, dad.pubkey, sam.pubkey]);
  });

  it('never makes a child a recipient, even when the child exports from their own device', async () => {
    const t = await setup();
    const { mum, dad, sam, ada } = t.s.fx.people;
    const byGuardian = readExportHeader(await writeExport(t.exporter))!;
    for (const child of t.s.fx.record.children) expect(byGuardian.keys.some((k) => k.p === child.pubkey)).toBe(false);
    for (const [who, device] of [[sam, t.s.fx.devices.samPhone], [ada, t.s.fx.devices.tabletAda]] as const) {
      const file = await writeExport({ ...t.exporter, device, person: who.pubkey });
      expect(readExportHeader(file)!.keys.map((k) => k.p), 'recipients').toEqual([mum.pubkey, dad.pubkey]);
      const name = who === sam ? 'sam' : 'ada';
      expect(await openExport(file, t.signer(name))).toBeNull();
      expect(await openExport(file, t.signer('mum'))).not.toBeNull();
    }
  });

  it('opens for each recipient and not for anyone else', async () => {
    const t = await setup();
    const file = await writeExport(t.exporter);
    expect(await openExport(file, t.signer('mum'))).not.toBeNull();
    expect(await openExport(file, t.signer('dad'))).not.toBeNull();
    expect(await openExport(file, t.signer('sam'))).toBeNull();
    expect(await openExport(file, t.signer('ada'))).toBeNull();
    // A signer that cannot decrypt (a dependant's, or one that is offline) is a signer error, not null and not a throw.
    expect(await openExportRaw(file, fakeSigner({ key: t.s.fx.people.dad.key, dependant: true }))).toEqual({ signerError: true });
    expect(await openExportRaw(file, fakeSigner({ key: t.s.fx.people.dad.key, available: () => false }))).toEqual({ signerError: true });
  });

  it('a key entry swapped between recipients does not open', async () => {
    const t = await setup();
    const file = await writeExport(t.exporter);
    const h = readExportHeader(file)!;
    const text = new TextDecoder().decode(file);
    const swapped = text.replace(h.keys[0]!.k, 'x'.repeat(h.keys[0]!.k.length));
    expect(await openExport(new TextEncoder().encode(swapped), t.signer('mum'))).toBeNull();
  });

  it('an empty store still exports a body: manifest and an empty events.jsonl', async () => {
    const t = await setup();
    const out = (await openExport(await writeExport({ ...t.exporter, store: memoryStore() }), t.signer('mum')))!;
    expect(out.events).toEqual([]);
    expect(out.blobs.size).toBe(0);
    expect(out.manifest).toMatchObject({ events: 0, blobs: 0, counts: { kinds: {}, tiers: {} } });
  });

  it('is deterministic for a fixed rng and clock', async () => {
    const t = await setup();
    const a = await writeExport({ ...t.exporter, rng: insecureSeededRng('same') });
    const b = await writeExport({ ...t.exporter, rng: insecureSeededRng('same') });
    expect(a).toEqual(b);
    expect(await writeExport({ ...t.exporter, rng: insecureSeededRng('other') })).not.toEqual(a);
  });

  it('a flipped byte anywhere in the body, or in the header key list, gives null', async () => {
    const t = await setup([new Uint8Array(3 * CHUNK_SIZE).map((_, i) => (i * 13) & 0xff)]);
    const file = await writeExport(t.exporter);
    const bodyStart = 12 + new DataView(file.buffer).getUint32(8);
    expect(await openExport(file, t.signer('mum'))).not.toBeNull();
    const chunks = Math.ceil((file.length - bodyStart) / FULL);
    expect(chunks).toBeGreaterThanOrEqual(4);
    for (const at of [bodyStart, bodyStart + FULL + 10, bodyStart + 2 * FULL, file.length - 1]) {
      const bad = file.slice();
      bad[at] = bad[at]! ^ 1;
      expect(await openExport(bad, t.signer('mum')), `byte ${at}`).toBeNull();
    }
  });

  it('truncation, a dropped last chunk and trailing bytes give null', async () => {
    const t = await setup([new Uint8Array(2 * CHUNK_SIZE).map((_, i) => (i * 11) & 0xff)]);
    const file = await writeExport(t.exporter);
    const bodyLen = file.length - (12 + new DataView(file.buffer).getUint32(8));
    const lastChunkLen = bodyLen % FULL || FULL;
    expect(await openExport(file.subarray(0, file.length - lastChunkLen), t.signer('mum'))).toBeNull();
    expect(await openExport(file.subarray(0, file.length - 1), t.signer('mum'))).toBeNull();
    expect(await openExport(file.subarray(0, 20), t.signer('mum'))).toBeNull();
    expect(await openExport(new Uint8Array(0), t.signer('mum'))).toBeNull();
    const extra = new Uint8Array(file.length + 1);
    extra.set(file);
    expect(await openExport(extra, t.signer('mum'))).toBeNull();
  });

  it('opens at the chunk boundaries of the pack: exactly 1 MiB and 1 MiB + 1', async () => {
    // The pack grows one byte per blob byte, so size a blob to land the pack on a boundary.
    const base = await setup();
    const sizeOf = async (n: number) => {
      const bytes = new Uint8Array(n).fill(9);
      const store = memoryStore();
      const all = await base.store.readAll();
      await store.commit({ events: { put: all.events }, parked: { put: all.parked }, blobs: { put: [{ sha256: toHex(sha256(bytes)), bytes, servers: {} }] } });
      const file = await writeExport({ ...base.exporter, store });
      return { t: { ...base, blobRows: [{ sha256: toHex(sha256(bytes)), bytes }] }, file, body: file.length - (12 + new DataView(file.buffer).getUint32(8)) };
    };
    const probe = await sizeOf(10);
    const overhead = probe.body - 16 - 10;
    for (const [packSize, chunks] of [[CHUNK_SIZE - 1, 1], [CHUNK_SIZE, 1], [CHUNK_SIZE + 1, 2]] as const) {
      const n = packSize - overhead;
      const { t, file, body } = await sizeOf(n);
      expect(body, `pack ${packSize}`).toBe(packSize + chunks * 16);
      const out = await openExport(file, t.signer('dad'));
      expect(out, `pack ${packSize}`).not.toBeNull();
      expect(equalBytes(out!.blobs.get(t.blobRows[0]!.sha256)!, t.blobRows[0]!.bytes)).toBe(true);
      expect(out!.events.length).toBe(out!.manifest.events);
    }
  }, 60_000);

  it('refuses a file that is not a container', async () => {
    const t = await setup();
    expect(readExportHeader(new TextEncoder().encode('not a fathom file at all'))).toBeNull();
    expect(await openExport(new TextEncoder().encode('not a fathom file at all'), t.signer('mum'))).toBeNull();
  });
  it('binds the header to the body: a body moved under another valid header gives null (spec 05 §9 associated data)', async () => {
    const t = await setup();
    const { manifest, events } = await validParts(t);
    const pack = writePack(manifest, events, []);
    const rng = insecureSeededRng('bind');
    const shared = { key: rng.bytes(32), nonce8: rng.bytes(8) };
    const a = craft(t, pack, shared);
    expect(await openExport(a, t.signer('mum'))).not.toBeNull();
    // Same key and nonce, keys in another order: both headers are valid and mum's entry still decrypts, but the body is bound to the first.
    const reordered = craft(t, pack, { ...shared, order: ['dad', 'mum'] });
    expect(await openExport(reordered, t.signer('mum'))).not.toBeNull();
    expect(await openExport(concat(reordered.subarray(0, parseContainer(reordered)!.bodyStart), bodyOf(a)), t.signer('mum'))).toBeNull();
    expect(await openExport(concat(a.subarray(0, parseContainer(a)!.bodyStart), bodyOf(reordered)), t.signer('mum'))).toBeNull();
    // Same key, another exporting device (`from`): its header is valid for mum too.
    const fromDad = craft(t, pack, { ...shared, from: 'dadPhone' });
    expect(await openExport(fromDad, t.signer('mum'))).not.toBeNull();
    expect(await openExport(concat(fromDad.subarray(0, parseContainer(fromDad)!.bodyStart), bodyOf(a)), t.signer('mum'))).toBeNull();
    // Editing the header in place (another recipient's wrapped key) also breaks the body, though mum's own entry is untouched.
    const h = readExportHeader(a)!;
    const dadK = h.keys.find((k) => k.p === t.s.fx.people.dad.pubkey)!.k;
    const text = new TextDecoder().decode(a);
    expect(await openExport(utf8(text.replace(dadK, dadK.slice(0, -2) + (dadK.endsWith('A') ? 'BB' : 'AA'))), t.signer('mum'))).toBeNull();
  });

  it('reads the pack strictly: a huge claimed length, trailing bytes and a wrong order are refused, quickly', async () => {
    const t = await setup();
    const { manifest, events } = await validParts(t);
    const pack = writePack(manifest, events, []);
    expect(await openExport(craft(t, pack), t.signer('mum'))).not.toBeNull();
    const huge = pack.slice();
    new DataView(huge.buffer).setUint32(1, 0x1fffff); // the manifest's length: about 2^53 bytes
    const t0 = performance.now();
    expect(await openExport(craft(t, huge), t.signer('mum'))).toBeNull();
    expect(await openExport(craft(t, concat(pack, Uint8Array.of(0))), t.signer('mum'))).toBeNull();
    expect(await openExport(craft(t, concat(pack.subarray(0, 9 + manifest.length), pack.subarray(0, 9 + manifest.length))), t.signer('mum'))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('carries the barrier rows of erased events, sorted, and refuses a malformed one (spec 05 §9 Contents, M1c final review M3)', async () => {
    const t = await setup();
    const a = { id: 'aa'.repeat(32), type: 'event' as const, author: t.s.fx.devices.mumPhone.pubkey, c: 7, l: '123', cause: 'cc'.repeat(32), at: 9 };
    const b = { id: '11'.repeat(32), type: 'event' as const, author: t.s.fx.devices.dadPhone.pubkey, c: 3, at: 9 }; // a row from before l and cause were kept
    const blob = { id: 'dd'.repeat(32), type: 'blob' as const, author: null, c: null, at: 9 };
    await t.store.commit({ deleted: { put: [a, b, blob] } });
    const out = (await openExport(await writeExport(t.exporter), t.signer('mum')))!;
    expect(out.manifest.deleted).toEqual([
      { id: b.id, author: b.author, c: 3, l: null, cause: null },
      { id: a.id, author: a.author, c: 7, l: '123', cause: a.cause },
    ]);
    // The blob barrier row travels in its own field (hash, cause), not among the event rows.
    expect(out.manifest.deletedBlobs).toEqual([{ id: blob.id, cause: null }]);
    // Without the field (an older file) it reads as none; a malformed or duplicated row refuses the manifest.
    const { events } = await validParts(t);
    const base = { ...out.manifest, events: 0, blobs: 0 };
    const withDeleted = (deleted: unknown) => utf8(JSON.stringify({ ...base, deleted }));
    const { deleted: _drop, ...older } = base;
    expect((await openExport(craft(t, writePack(utf8(JSON.stringify(older)), events, [])), t.signer('mum')))!.manifest.deleted).toEqual([]);
    expect(await openExport(craft(t, writePack(withDeleted(out.manifest.deleted), events, [])), t.signer('mum'))).not.toBeNull();
    const withBlobs = (deletedBlobs: unknown) => utf8(JSON.stringify({ ...base, deletedBlobs }));
    const { deletedBlobs: _dropBlobs, ...noBlobs } = base;
    expect((await openExport(craft(t, writePack(utf8(JSON.stringify(noBlobs)), events, [])), t.signer('mum')))!.manifest.deletedBlobs).toEqual([]);
    const brow = out.manifest.deletedBlobs[0]!;
    for (const bad of [{ ...brow, id: 'x' }, { ...brow, cause: 'zz' }, { ...brow, extra: 1 }, { id: brow.id }, 'row']) {
      expect(await openExport(craft(t, writePack(withBlobs([bad]), events, [])), t.signer('mum')), JSON.stringify(bad)).toBeNull();
    }
    expect(await openExport(craft(t, writePack(withBlobs([brow, brow]), events, [])), t.signer('mum'))).toBeNull();
    const row = out.manifest.deleted[1]!;
    for (const bad of [{ ...row, id: 'x' }, { ...row, l: '01' }, { ...row, c: -1 }, { ...row, cause: 'zz' }, { ...row, extra: 1 }, { id: row.id }, 'row']) {
      expect(await openExport(craft(t, writePack(withDeleted([bad]), events, [])), t.signer('mum')), JSON.stringify(bad)).toBeNull();
    }
    expect(await openExport(craft(t, writePack(withDeleted([row, row]), events, [])), t.signer('mum'))).toBeNull();
    expect(await openExport(craft(t, writePack(withDeleted({}), events, [])), t.signer('mum'))).toBeNull();
  });

  it('refuses a pack whose blobs do not match the manifest count, or which lacks a member', async () => {
    const t = await setup();
    const { manifest, events } = await validParts(t);
    const blob = { sha256: 'c'.repeat(64), bytes: new Uint8Array(1) };
    expect(await openExport(craft(t, writePack(manifest, events, [])), t.signer('mum'))).not.toBeNull();
    expect(await openExport(craft(t, writePack(manifest, events, [blob])), t.signer('mum'))).toBeNull(); // manifest says 0 blobs
    expect(await openExport(craft(t, writePack(manifest, events, []).subarray(0, 9 + manifest.length)), t.signer('mum'))).toBeNull(); // no events record
  });

  it('has no entry limit: 70,000 tiny blobs round-trip through a whole export', async () => {
    const t = await setup();
    const rows: { sha256: string; bytes: Uint8Array; servers: Record<string, never> }[] = [];
    for (let i = 0; i < 70_000; i++) {
      const bytes = Uint8Array.of(i & 0xff, (i >> 8) & 0xff, i >> 16);
      rows.push({ sha256: toHex(sha256(bytes)), bytes, servers: {} });
    }
    const store = memoryStore();
    await store.commit({ blobs: { put: rows } });
    const out = await openExport(await writeExport({ ...t.exporter, store }), t.signer('mum'));
    expect(out).not.toBeNull();
    expect(out!.blobs.size).toBe(70_000);
    expect(out!.manifest.blobs).toBe(70_000);
    for (const r of rows.filter((_, i) => i % 997 === 0)) expect(out!.blobs.get(r.sha256)).toEqual(r.bytes);
  }, 60_000);

  it('refuses invalid UTF-8 in the manifest and in events.jsonl (fatal decoding)', async () => {
    const t = await setup();
    const { manifest, events } = await validParts(t);
    const bad = Uint8Array.of(0xc3, 0x28, 0x0a);
    expect(await openExport(craft(t, writePack(manifest, bad, [])), t.signer('mum'))).toBeNull();
    // A stray 0xFF inside a string the parser would otherwise ignore: a lenient decoder would turn it into U+FFFD and succeed.
    const mText = new TextDecoder().decode(manifest);
    const dirty = concat(utf8(mText.slice(0, -1) + ',"x":"'), Uint8Array.of(0xff), utf8('"}'));
    expect(await openExport(craft(t, writePack(dirty, events, [])), t.signer('mum'))).toBeNull();
    const clean = concat(utf8(mText.slice(0, -1) + ',"x":"'), utf8('\u00ff'), utf8('"}'));
    expect(await openExport(craft(t, writePack(clean, events, [])), t.signer('mum'))).not.toBeNull(); // the same field in valid UTF-8 opens
  });
});

describe('openExport: a signer that does not answer is not a file that cannot open (spec 05 §9, 03 §3)', () => {
  const failing = (t: Setup, name: string): IdentitySigner => {
    const real = t.signer('mum');
    return { ...real, nip44: { ...real.nip44, decrypt: async () => { throw Object.assign(new Error('no answer'), { name }); } } };
  };

  it.each(['SignerRejected', 'SignerUnavailable', 'TimeoutError', 'AbortError'])('%s on the export key gives a signer error, not null', async (name) => {
    const t = await setup();
    const file = await writeExport(t.exporter);
    expect(await openExportRaw(file, failing(t, name))).toEqual({ signerError: true });
  });

  it('any other failure of the export-key decrypt, and a signer who is not a recipient, are still null', async () => {
    const t = await setup();
    const file = await writeExport(t.exporter);
    expect(await openExportRaw(file, failing(t, 'Error'))).toBeNull();
    expect(await openExportRaw(file, t.signer('sam'))).toBeNull();
  });
});

describe('contentsFromStore (spec 15 §4 re-key, 05 §9 Contents)', () => {
  const person = (t: Setup) => t.s.fx.people.mum.pubkey;
  const withFamily = async (t: Setup) => {
    await t.store.commit({ meta: await sealedMeta(t.exporter.keyStore, { [META.familyId]: t.s.fx.familyId, [META.records]: JSON.stringify(t.s.fx.recordEvents.map(wireJson)) }) });
  };

  it('reads what a file carries: every event and parked row, blob, both kinds of barrier row, but not the record chain (sealed in meta, spec 05 §4); marked local, with no draft', async () => {
    const t = await setup([Uint8Array.of(1, 2, 3), new Uint8Array(0)]);
    await withFamily(t);
    await t.store.commit({ deleted: { put: [{ id: 'aa'.repeat(32), type: 'event', author: t.s.fx.devices.mumPhone.pubkey, c: 7, l: '123', cause: 'cc'.repeat(32), at: 9 }, { id: 'dd'.repeat(32), type: 'blob', author: null, c: null, at: 12 }] } });
    await t.store.putDraft({ id: 'd1', iv: Uint8Array.of(1), data: Uint8Array.of(2, 3, 4), updatedAt: 5 });
    await t.store.commit({ outbox: { put: [{ id: 'o1', type: 'blob', ref: 'x', relays: {}, createdAt: 1 }] } });
    const local = await contentsFromStore({ store: t.store, familyId: t.s.fx.familyId, person: person(t), device: t.s.fx.devices.mumPhone.pubkey, app: 'fathom-test' });
    const file = (await openExport(await writeExport(t.exporter), t.signer('mum')))!;

    expect(local.manifest.local).toBe(true);
    expect(local.from).toBeNull();
    // Event, parked and blob rows and the barrier rows are the file's, byte for byte; the clock is the one difference (created). The chain is not read: `restore` rebuilds it from the `family` facts.
    expect(local.events).toEqual(file.events);
    expect(local.events).toContain(wireJson(t.parkedEv));
    expect([...local.blobs.entries()]).toEqual([...file.blobs.entries()]);
    expect(local.records).toEqual([]);
    expect(local.manifest.records).toEqual([]);
    const { local: _l, created: c1, records: _ra, ...a } = local.manifest;
    const { created: c2, records: _rb, ...b } = file.manifest;
    expect(a).toEqual(b);
    expect(a.deleted).toHaveLength(1);
    expect(a.deletedBlobs).toEqual([{ id: 'dd'.repeat(32), cause: null }]);
    // No clock: the latest barrier time, so a rebuilt copy is identical.
    expect(c1).toBe(12);
    expect((await contentsFromStore({ store: t.store, familyId: t.s.fx.familyId, person: person(t), device: t.s.fx.devices.mumPhone.pubkey, app: 'fathom-test' })).hash).toBe(local.hash);
    // Neither the draft nor the outbox is in it, and nothing was written.
    expect((await t.store.drafts()).length).toBe(1);
    const held = await t.store.readAll();
    expect(local.events).toHaveLength(held.events.length + held.parked.length);
    expect(local.manifest.events).toBe(local.events.length);
  });

  it('the hash follows the contents: a new event changes it; a database with no family has nothing to re-key (throws)', async () => {
    const t = await setup();
    await expect(contentsFromStore({ store: t.store, familyId: t.s.fx.familyId, person: person(t), device: t.s.fx.devices.mumPhone.pubkey })).rejects.toThrow('no family');
    await withFamily(t);
    const before = await contentsFromStore({ store: t.store, familyId: t.s.fx.familyId, person: person(t), device: t.s.fx.devices.mumPhone.pubkey });
    const extra = t.s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: '0e'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'four' } });
    await t.store.commit({ events: { put: [eventRow(extra)] } });
    expect((await contentsFromStore({ store: t.store, familyId: t.s.fx.familyId, person: person(t), device: t.s.fx.devices.mumPhone.pubkey })).hash).not.toBe(before.hash);
  });

  it('a file can never be local: a `local` in a file manifest is dropped on opening (spec 05 §9)', async () => {
    const t = await setup();
    const out = (await openExport(await writeExport(t.exporter), t.signer('mum')))!;
    const { events } = await validParts(t);
    const forged = craft(t, writePack(utf8(JSON.stringify({ ...out.manifest, events: 0, blobs: 0, local: true })), events, []));
    const opened = (await openExport(forged, t.signer('mum')))!;
    expect(opened.manifest.local).toBeUndefined();
    expect(opened.from).toBe(t.s.fx.devices.mumPhone.pubkey);
    expect(opened.hash).toBe(toHex(sha256(forged)));
  });
});
