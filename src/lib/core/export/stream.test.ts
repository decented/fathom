import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { concat, fromHex, toHex, utf8 } from '../bytes';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { fixedClock, insecureSeededRng, memoryKeyStore } from '../ports';
import { memoryStore } from '../store/memory';
import { META } from '../store/store';
import { bytesSource, contentsFingerprint, contentsFromStoreLazily, type ExportSource, openExport, openExportSource, type OpenedExport, readExportHeaderFrom, writeExport, writeExportTo } from './export';
import { bodyWriter, buildContainer, CHUNK_SIZE, chunkCount, chunkSealer, encryptBody, headerHashOf } from './format';
import { PACK_BLOB, packReader, readPack, recordHead, writePack } from './pack';

// spec 05 §9: the file is written and read a chunk at a time, in the same format, and is read as strictly as ever.

const NOW = 1_800_000_000;

async function family(blobSizes: readonly number[] = [10, 3 * CHUNK_SIZE + 7, 0]) {
  const s = scenario();
  s.standardFamily();
  const store = memoryStore();
  const blobs = blobSizes.map((n, i) => new Uint8Array(n).map((_, k) => (k * 31 + i) & 255));
  s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'an entry' } });
  const rows = s.events.map((ev) => ({ id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: readFactTags(ev)?.tierId ?? null, c: readFactTags(ev)?.counter ?? null, authored: false, storedAt: 0 }));
  await store.commit({ events: { put: rows }, blobs: { put: blobs.map((b) => ({ sha256: toHex(sha256(b)), bytes: b, servers: {} })) } });
  const args = { store, keyStore: memoryKeyStore(), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, record: s.fx.record, app: 'fathom-test', rng: insecureSeededRng('stream'), clock: fixedClock(NOW), records: s.fx.recordEvents };
  return { s, store, args, blobs, signer: fakeSigner({ key: s.fx.people.mum.key }) };
}

const opened = async (source: ExportSource, signer: ReturnType<typeof fakeSigner>): Promise<OpenedExport> => {
  const o = await openExportSource(source, signer);
  if (o === null || 'signerError' in o) throw new Error('did not open');
  return o;
};

describe('the body writer (spec 05 §9)', () => {
  const key = new Uint8Array(32).fill(1);
  const nonce = new Uint8Array(8).fill(2);
  const hash = new Uint8Array(32).fill(3);
  for (const size of [0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 2 * CHUNK_SIZE, 2 * CHUNK_SIZE + 5]) {
    it(`gives the same bytes as the whole-body encryption for ${size} bytes, however it is fed`, async () => {
      const plain = new Uint8Array(size).map((_, i) => i & 255);
      for (const step of [size || 1, 70_000]) {
        const out: Uint8Array[] = [];
        const w = bodyWriter(chunkSealer(key, nonce, hash), (b) => void out.push(b));
        for (let i = 0; i < size; i += step) await w.push(plain.subarray(i, i + step));
        await w.finish();
        expect(toHex(concat(...out))).toBe(toHex(encryptBody(plain, key, nonce, hash)));
      }
    });
  }

  it('lays out chunks as the reader expects', () => {
    const full = CHUNK_SIZE + 16;
    expect(chunkCount(15)).toBeNull();
    expect(chunkCount(16)).toBe(1);
    expect(chunkCount(full)).toBe(1);
    expect(chunkCount(full + 15)).toBeNull();
    expect(chunkCount(full + 16)).toBe(2);
    expect(chunkCount(2 * full)).toBe(2);
  });
});

describe('the pack reader (spec 05 §9)', () => {
  const H = (c: string) => c.repeat(64);
  const pack = writePack(utf8('{}'), utf8('line\n'), [{ sha256: H('1'), bytes: utf8('one') }, { sha256: H('a'), bytes: new Uint8Array(0) }, { sha256: H('f'), bytes: new Uint8Array(70_000).fill(9) }]);

  it('reads the same however the input is cut', () => {
    for (const step of [1, 2, 7, 33, 41, 4096, pack.length]) {
      const records: { type: number; hash: string; bytes: number }[] = [];
      const r = packReader(pack.length, {
        record: (type, _length, hash) => void records.push({ type, hash, bytes: 0 }),
        data: (p) => { records.at(-1)!.bytes += p.length; },
        end: () => undefined,
      });
      for (let i = 0; i < pack.length; i += step) r.feed(pack.subarray(i, i + step));
      r.finish();
      expect(records.map((x) => x.bytes)).toEqual([2, 5, 3, 0, 70_000]);
      expect(records.filter((x) => x.type === PACK_BLOB).map((x) => x.hash)).toEqual([H('1'), H('a'), H('f')]);
    }
  });

  it('stops at a record head that lies, before a byte of its payload', () => {
    const big = concat(recordHead(1, 2), utf8('{}'), recordHead(2, 0), recordHead(3, 1000, H('1')));
    let got = 0;
    const r = packReader(big.length, { record: () => undefined, data: (p) => { got += p.length; }, end: () => undefined });
    expect(() => r.feed(big)).toThrow(/beyond the end/);
    expect(got).toBe(2);
  });

  it('wants the whole pack', () => {
    const cut = pack.subarray(0, pack.length - 1);
    expect(readPack(cut)).toBeNull();
    const r = packReader(pack.length, { record: () => undefined, data: () => undefined, end: () => undefined });
    r.feed(cut);
    expect(() => r.finish()).toThrow(/truncated/);
  });
});

describe('local contents (spec 05 §9)', () => {
  it('keep the hash of the one JSON text they always had, though it is fed in pieces', async () => {
    const f = await family();
    await f.store.commit({ meta: { [META.familyId]: f.s.fx.familyId } });
    const c = await contentsFromStoreLazily({ store: f.store, person: f.args.person, familyId: f.s.fx.familyId, device: f.args.device.pubkey });
    const { familyId, person, records, deleted, deletedBlobs } = c.manifest;
    expect(c.hash).toBe(toHex(sha256(utf8(JSON.stringify({ familyId, person, records, deleted, deletedBlobs, events: c.events, blobs: [...c.blobs.keys()] })))));
  });
});

describe('a blob held beside its own barrier row, as an older build could leave (spec 05 §7, §9)', () => {
  const X = utf8('the erased photo');
  const name = toHex(sha256(X));
  const row = { id: name, type: 'blob' as const, author: null, c: null, l: null, cause: null, at: 1 };
  const openWith = async (file: Uint8Array, f: Awaited<ReturnType<typeof family>>) => {
    const contents = await openExport(file, f.signer);
    if (contents === null || 'signerError' in contents) throw new Error('did not open');
    return contents;
  };

  it('no fact names it: the file leaves it out, keeps the row, and is not counted as damage', async () => {
    const f = await family();
    await f.store.commit({ blobs: { put: [{ sha256: name, bytes: X, servers: {} }] }, deleted: { put: [row] } });
    const parts: Uint8Array[] = [];
    const written = await writeExportTo({ ...f.args, liveBlobs: new Set(), sink: { write: (b) => void parts.push(b) } });
    expect(written.damaged).toBe(0);
    const file = await openWith(concat(...parts), f);
    expect([...file.blobs.keys()]).not.toContain(name);
    expect(file.manifest.deletedBlobs.map((d) => d.id)).toEqual([name]);
  });

  it('a fact still names it: the file carries it and leaves the row out, so it can never be lost or barred on the way', async () => {
    const f = await family();
    await f.store.commit({ blobs: { put: [{ sha256: name, bytes: X, servers: {} }] }, deleted: { put: [row] } });
    const parts: Uint8Array[] = [];
    await writeExportTo({ ...f.args, liveBlobs: new Set([name]), sink: { write: (b) => void parts.push(b) } });
    const file = await openWith(concat(...parts), f);
    expect(file.blobs.get(name)).toEqual(X);
    expect(file.manifest.deletedBlobs).toEqual([]);
  });

  it('a fact names a blob erased here and not held: no row and no blob', async () => {
    const f = await family();
    await f.store.commit({ deleted: { put: [row] } });
    const parts: Uint8Array[] = [];
    await writeExportTo({ ...f.args, liveBlobs: new Set([name]), sink: { write: (b) => void parts.push(b) } });
    const file = await openWith(concat(...parts), f);
    expect(file.blobs.size).toBe(f.blobs.length);
    expect(file.manifest.deletedBlobs).toEqual([]);
  });

  it('a local read has no keys, so it takes blob and row as they stand, and the hash does not move', async () => {
    const f = await family();
    await f.store.commit({ meta: { [META.familyId]: f.s.fx.familyId } });
    const before = await contentsFromStoreLazily({ store: f.store, person: f.args.person, familyId: f.s.fx.familyId, device: f.args.device.pubkey });
    await f.store.commit({ blobs: { put: [{ sha256: name, bytes: X, servers: {} }] }, deleted: { put: [row] } });
    const c = await contentsFromStoreLazily({ store: f.store, person: f.args.person, familyId: f.s.fx.familyId, device: f.args.device.pubkey });
    expect(c.hash).not.toBe(before.hash);
    expect([...c.blobs.keys()]).toContain(name);
    expect(c.manifest.deletedBlobs.map((d) => d.id)).toEqual([name]);
  });
});

describe('the contents fingerprint (spec 05 §9, on change)', () => {
  it('stays for the same contents and changes with an event, a blob or a barrier row', async () => {
    const f = await family();
    const id = { store: f.store, keyStore: f.args.keyStore, person: f.args.person, familyId: f.s.fx.familyId };
    const seen = new Set<string>([await contentsFingerprint(id)]);
    expect(await contentsFingerprint(id)).toBe([...seen][0]);
    await f.store.commit({ blobs: { put: [{ sha256: toHex(sha256(utf8('new'))), bytes: utf8('new'), servers: {} }] } });
    const withBlob = await contentsFingerprint(id);
    expect(seen.has(withBlob)).toBe(false);
    seen.add(withBlob);
    await f.store.commit({ deleted: { put: [{ id: 'ab'.repeat(32), type: 'event', author: null, c: null, l: null, cause: null, at: 1 }] } });
    expect(seen.has(await contentsFingerprint(id))).toBe(false);
  });
});

describe('streaming export and open (spec 05 §9)', () => {
  it('the file the sink gets is the same file, and existing bytes open', async () => {
    const f = await family();
    const pieces: Uint8Array[] = [];
    const written = await writeExportTo({ ...f.args, liveBlobs: new Set(), sink: { write: (b) => void pieces.push(b) } });
    const file = concat(...pieces);
    const again = await family();
    expect(toHex(file)).toBe(toHex(await writeExport(again.args)));
    expect(written).toMatchObject({ bytes: file.length, blobs: 3 });
    expect(Math.max(...pieces.map((p) => p.length))).toBeLessThanOrEqual(CHUNK_SIZE + 16 + 4096);
    const out = await openExport(file, f.signer);
    expect(out !== null && !('signerError' in out) && out.blobs.size).toBe(3);
  });

  it('keeps the same whole-file hash, reads blobs in order, and can read them again', async () => {
    const f = await family();
    const file = await writeExport(f.args);
    const o = await opened(bytesSource(file), f.signer);
    expect(o.hash).toBe(toHex(sha256(file)));
    expect(o.blobs.size).toBe(3);
    for (let pass = 0; pass < 2; pass++) {
      const names: string[] = [];
      for await (const [name, bytes] of o.blobs) {
        names.push(name);
        expect(toHex(sha256(bytes))).toBe(name);
      }
      expect(names).toEqual([...f.blobs.map((b) => toHex(sha256(b)))].sort());
    }
    o.close();
  });

  it('holds the key for the blobs, and close zeroes it: no blob can be read after', async () => {
    const f = await family();
    const o = await opened(bytesSource(await writeExport(f.args)), f.signer);
    o.close();
    await expect((async () => { for await (const _ of o.blobs) return; })()).rejects.toThrow(/closed/);
  });

  it('refuses a truncated, extended or altered file at the first read, whichever chunk it is in', async () => {
    const f = await family();
    const file = await writeExport(f.args);
    const cases = [file.subarray(0, file.length - 1), file.subarray(0, file.length - CHUNK_SIZE), concat(file, Uint8Array.of(0)), file.slice()];
    cases[3]![file.length - CHUNK_SIZE] = cases[3]![file.length - CHUNK_SIZE]! ^ 1;
    for (const bad of cases) expect(await openExportSource(bytesSource(bad), f.signer)).toBeNull();
  });

  it('counts the read-back: a line-less read checks every line and keeps none', async () => {
    const f = await family();
    const o = await openExportSource(bytesSource(await writeExport(f.args)), f.signer, { keepLines: false });
    if (o === null || 'signerError' in o) throw new Error('did not open');
    expect(o.events).toEqual([]);
    expect(o.manifest.events).toBeGreaterThan(0);
    o.close();
  });

  it('a file that changes after it was opened stops the blobs at the bad chunk; nothing unauthenticated comes out', async () => {
    const f = await family();
    const file = (await writeExport(f.args)).slice();
    const o = await opened(bytesSource(file), f.signer);
    file[file.length - 5] = file[file.length - 5]! ^ 1;
    const seen: number[] = [];
    await expect((async () => { for await (const [, bytes] of o.blobs) seen.push(bytes.length); })()).rejects.toThrow();
    expect(seen.every((n) => f.blobs.some((b) => b.length === n))).toBe(true);
    o.close();
  });

  it('an empty event line, a last line with no newline and leftover data are all refused (keys as a crafted file would have them)', async () => {
    const f = await family([]);
    const rng = insecureSeededRng('crafted');
    const base = await openExport(await writeExport(f.args), f.signer);
    if (base === null || 'signerError' in base) throw new Error('did not open');
    const manifest = utf8(JSON.stringify({ ...base.manifest, events: 1, blobs: 0 }));
    const craft = async (pack: Uint8Array): Promise<Uint8Array> => {
      const key = rng.bytes(32);
      const nonce = rng.bytes(8);
      const { encrypt, getConversationKey } = await import('nostr-tools/nip44');
      const k = encrypt(toHex(key), getConversationKey(f.args.device.secretKey, f.args.person), rng.bytes(32));
      const header = { from: f.args.device.pubkey, nonce: toHex(nonce), keys: [{ p: f.args.person, k }] };
      return buildContainer(header, encryptBody(pack, key, nonce, headerHashOf(header)));
    };
    const line = base.events[0]!;
    const good = await craft(writePack(manifest, utf8(`${line}\n`), []));
    expect(await openExportSource(bytesSource(good), f.signer)).not.toBeNull();
    for (const bad of [
      writePack(manifest, utf8(line), []),
      writePack(manifest, utf8(`\n${line}\n`), []),
      concat(writePack(manifest, utf8(`${line}\n`), []), Uint8Array.of(0)),
      concat(recordHead(2, 0), recordHead(1, manifest.length), manifest),
      writePack(manifest, new Uint8Array([0xff, 10]), []),
    ]) expect(await openExportSource(bytesSource(await craft(bad)), f.signer)).toBeNull();
    // Only the very first line may lose a byte-order mark, as when the whole text was decoded at once.
    const marked = await openExportSource(bytesSource(await craft(writePack(utf8(JSON.stringify({ ...base.manifest, events: 2, blobs: 0 })), concat(fromHex('efbbbf', 3), utf8(`${line}\n`), fromHex('efbbbf', 3), utf8(`${line}\n`)), []))), f.signer);
    if (marked === null || 'signerError' in marked) throw new Error('did not open');
    expect(marked.events[0]).toBe(line);
    expect(marked.events[1]).toBe(`﻿${line}`);
  });

  it('a blob whose bytes do not match its name is left out and counted; the count and the file stay honest (spec 05 §9)', async () => {
    const f = await family();
    const bad = 'ab'.repeat(32);
    await f.store.commit({ blobs: { put: [{ sha256: bad, bytes: Uint8Array.of(1, 2, 3), servers: {} }] } });
    const parts: Uint8Array[] = [];
    const written = await writeExportTo({ ...f.args, liveBlobs: new Set(), sink: { write: (b) => void parts.push(b) } });
    expect(written.damaged).toBe(1);
    expect(written.blobs).toBe(f.blobs.length);
    const o = await opened(bytesSource(concat(...parts)), f.signer);
    expect(o.manifest.blobs).toBe(f.blobs.length);
    expect([...o.blobs.keys()]).not.toContain(bad);
    o.close();
  });

  it('one misread in the first pass is not damage: the blob stays in the file and nothing is counted (spec 05 §9)', async () => {
    const f = await family([10, 20]);
    const name = [...(await f.store.blobHashes())][0]!;
    let reads = 0;
    const store = Object.assign(Object.create(f.store) as typeof f.store, {
      blob: (n: string) => (n === name && reads++ === 0 ? Promise.resolve({ sha256: n, bytes: Uint8Array.of(9), servers: {} }) : f.store.blob(n)),
    });
    const parts: Uint8Array[] = [];
    const written = await writeExportTo({ ...f.args, liveBlobs: new Set(), store, sink: { write: (b) => void parts.push(b) } });
    expect(written.damaged).toBe(0);
    expect(written.blobs).toBe(2);
    const o = await opened(bytesSource(concat(...parts)), f.signer);
    expect([...o.blobs.keys()]).toContain(name);
    o.close();
  });

  it('a read that fails on the way through the blobs is passed on as it is, so trying again can work; a chunk that no longer opens is the file no longer holding', async () => {
    const f = await family([10, 20]);
    const file = await writeExport(f.args);
    let failing = false;
    const source: ExportSource = { size: file.length, read: (o, n) => (failing ? Promise.reject(new Error('the drive went away')) : Promise.resolve(file.subarray(o, o + n))) };
    const o = await opened(source, f.signer);
    failing = true;
    const walk = async (x: OpenedExport): Promise<void> => {
      for await (const _ of x.blobs) void _;
    };
    await expect(walk(o)).rejects.toThrow(/^the drive went away$/);
    o.close();
    const copy = file.slice();
    const o2 = await opened(bytesSource(copy), f.signer);
    copy[copy.length - 5] = copy[copy.length - 5]! ^ 1;
    await expect(walk(o2)).rejects.toThrow(/^export: the file stopped holding/);
    o2.close();
  });

  it('a read that fails on the first read through, or at the header, is passed on as it is; bytes that do not hold are still a file that can\'t be opened', async () => {
    const f = await family([10, 20]);
    const file = await writeExport(f.args);
    for (const failAt of [0, file.length - 1]) {
      const source: ExportSource = { size: file.length, read: async (o, n) => {
        if (o <= failAt && failAt < o + n) throw new Error('the drive went away');
        return file.subarray(o, o + n);
      } };
      await expect(openExportSource(source, f.signer)).rejects.toThrow(/^the drive went away$/);
    }
    await expect(readExportHeaderFrom({ size: file.length, read: () => Promise.reject(new Error('the drive went away')) })).rejects.toThrow(/^the drive went away$/);
    const copy = file.slice();
    copy[copy.length - 5] = copy[copy.length - 5]! ^ 1;
    expect(await openExportSource(bytesSource(copy), f.signer)).toBeNull();
    expect(await readExportHeaderFrom(bytesSource(new Uint8Array(40)))).toBeNull();
  });

  it('a blob that stops matching while the file is being written fails that file', async () => {
    const f = await family([10, 20]);
    const read = f.store.blob.bind(f.store);
    let reads = 0;
    const store = { ...f.store, blob: async (sha: string) => {
      const b = await read(sha);
      return ++reads === 3 && b ? { ...b, bytes: b.bytes.map((x) => x ^ 1) } : b;
    } };
    await expect(writeExportTo({ ...f.args, liveBlobs: new Set(), store, sink: { write: () => undefined } })).rejects.toThrow('changed');
  });

  it('a failed write leaves nothing of the pack held', async () => {
    const seen: Uint8Array[] = [];
    const w = bodyWriter((piece) => { seen.push(piece); return piece; }, () => { throw new Error('disk gone'); });
    await expect(w.push(new Uint8Array(CHUNK_SIZE + 1).fill(7))).rejects.toThrow('disk gone');
    w.discard();
    expect(seen[0]!.some((b) => b !== 0)).toBe(false);
  });
});
