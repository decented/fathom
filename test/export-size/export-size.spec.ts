import { sha256 } from '@noble/hashes/sha2.js';
import { mkdtempSync, openSync, closeSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeSigner } from '../fake-signer';
import { scenario } from '../fixtures/scenario';
import { toHex } from '../../src/lib/core/bytes';
import { type VerifiedEvent } from '../../src/lib/core/events/event';
import { readFactTags } from '../../src/lib/core/events/fact-event';
import { wireJson } from '../../src/lib/core/events/wire';
import { newDeviceKey } from '../../src/lib/core/events/fact-event';
import { contentsFromStoreLazily, type ExportSource, openExport, openExportSource, type OpenedExport, writeExportTo } from '../../src/lib/core/export/export';
import { restore } from '../../src/lib/core/export/restore';
import { buildRootLock } from '../../src/lib/core/keys/root-lock';
import { fromHex } from '../../src/lib/core/bytes';
import { rootFingerprint } from '../../src/lib/core/keys/vault';
import { rootKeyName } from '../../src/lib/core/keys/keyring';
import { sealedMeta } from '../sealed-meta';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../../src/lib/core/ports';
import { openFathom } from '../../src/lib/core/session';
import { memoryStore } from '../../src/lib/core/store/memory';
import { META, type Store, type EventRow } from '../../src/lib/core/store/store';

// spec 05 §9: a family far bigger than the heap this runs under exports and restores, because nothing holds the blobs. A heap limit alone proves little (typed arrays live outside the
// heap), so the peak of everything the process holds is sampled at every read and write and held far below the size of the data. A file on disk, blobs made on demand, and a
// store that drops blob bytes keep the test itself from holding them.
const BLOB_BYTES = 5 * 1024 * 1024;
const BLOBS = 210; // 1.03 GiB
const LIMIT_RSS = 500 * 1024 * 1024;
const NOW = 1_800_000_000;

function blobBytes(i: number): Uint8Array {
  const b = new Uint8Array(BLOB_BYTES);
  const seed = new Uint32Array(b.buffer, 0, BLOB_BYTES >>> 2);
  for (let k = 0; k < seed.length; k += 1024) seed[k] = (i + 1) * 2654435761 + k;
  return b;
}

let peakRss = 0;
let peakHeld = 0;
const sample = (): void => {
  const m = process.memoryUsage();
  peakRss = Math.max(peakRss, m.rss);
  peakHeld = Math.max(peakHeld, m.heapUsed + m.arrayBuffers);
};
const resetPeak = (): void => {
  (globalThis as { gc?: () => void }).gc?.();
  peakRss = 0;
  peakHeld = 0;
  sample();
};

const dir = mkdtempSync(join(process.env.FATHOM_SIZE_DIR ?? tmpdir(), 'fathom-export-size-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fileSource(path: string): ExportSource & { close(): void } {
  const fd = openSync(path, 'r');
  return {
    size: statSync(path).size,
    read: (offset, length) => {
      sample();
      const out = new Uint8Array(length);
      let got = 0;
      while (got < length) {
        const n = readSync(fd, out, got, length - got, offset + got);
        if (n === 0) break;
        got += n;
      }
      return Promise.resolve(out.subarray(0, got));
    },
    close: () => closeSync(fd),
  };
}

const rowOf = (ev: VerifiedEvent): EventRow => {
  const t = readFactTags(ev);
  return { id: ev.id, wire: wireJson(ev), kind: ev.kind, author: ev.pubkey, v: t?.tierId ?? null, c: t?.counter ?? null, authored: false, storedAt: 0 };
};

/** A store that makes its blobs on demand instead of keeping them. */
function hugeSource(real: Store, names: Map<string, number>): Store {
  return {
    ...real,
    readAll: async () => ({ ...(await real.readAll()), blobHashes: [...names.keys()] }),
    blob: async (h) => {
      sample();
      const i = names.get(h);
      return i === undefined ? null : { sha256: h, bytes: blobBytes(i), servers: {} };
    },
  };
}

/** A store that remembers which blobs it was given and drops their bytes. */
function forgetfulTarget(real: Store): { store: Store; held: Set<string> } {
  const held = new Set<string>();
  const store: Store = {
    ...real,
    commit: (w) => {
      sample();
      for (const b of w.blobs?.put ?? []) held.add(b.sha256);
      const { blobs: _blobs, ...rest } = w;
      return real.commit(rest);
    },
    blobsHeld: (hashes) => Promise.resolve(new Set(hashes.filter((h) => held.has(h)))),
  };
  return { store, held };
}

describe(`a family of ${BLOBS * 5} MiB of blobs under a 256 MB heap (spec 05 §9)`, () => {
  const s = scenario();
  const names = new Map<string, number>();
  let source!: Store;
  let keyStore = memoryKeyStore();
  const path = join(dir, 'big.fathom');
  let lines = 0;

  beforeAll(async () => {
    s.standardFamily();
    s.fact('mumPhone', 'mum', 'family', { type: 'family', item: '27'.repeat(16), op: 'create', set: { record: s.fx.recordEvents[0]! } });
    s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '0b'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'a family entry' } });
    const rng = insecureSeededRng('locks');
    const clock = fixedClock(NOW);
    const locks = Object.values(s.fx.vaults).map((v) => buildRootLock({ device: s.fx.devices.mumPhone, recipient: s.fx.people.mum.pubkey, vaultId: v.vaultId, root: v.root, rng, clock }));
    const real = memoryStore();
    keyStore = memoryKeyStore();
    for (const v of Object.values(s.fx.vaults)) await keyStore.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    const rows = [...s.events.map(rowOf), ...locks.map(rowOf)];
    lines = rows.length;
    await real.commit({
      events: { put: rows },
      meta: await sealedMeta(keyStore, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)) }),
    });
    for (let i = 0; i < BLOBS; i++) names.set(toHex(sha256(blobBytes(i))), i);
    source = hugeSource(real, names);
  }, 300_000);

  it('writes the file a chunk at a time', async () => {
    resetPeak();
    const fd = openSync(path, 'w');
    const written = await writeExportTo({
      store: source,
      keyStore,
      device: s.fx.devices.mumPhone,
      person: s.fx.people.mum.pubkey,
      record: s.fx.record,
      app: 'fathom-size',
      rng: insecureSeededRng('size'),
      clock: fixedClock(NOW),
      liveBlobs: new Set(),
      sink: {
        write: (bytes) => {
          sample();
          writeSync(fd, bytes);
        },
      },
    });
    closeSync(fd);
    expect(written).toMatchObject({ events: lines, blobs: BLOBS });
    expect(statSync(path).size).toBe(written.bytes);
    expect(written.bytes).toBeGreaterThan(BLOBS * BLOB_BYTES);
    process.stderr.write(`write: ${written.bytes} bytes, peak rss ${peakRss >>> 20} MiB, peak heap+buffers ${peakHeld >>> 20} MiB\n`);
    expect(peakRss).toBeLessThan(LIMIT_RSS);
  });

  it('opens it again and reads every blob back, one at a time', async () => {
    resetPeak();
    const file = fileSource(path);
    const signer = fakeSigner({ key: s.fx.people.mum.key });
    const opened = (await openExportSource(file, signer)) as OpenedExport;
    expect(opened).not.toBeNull();
    expect(opened.events.length).toBe(lines);
    expect(opened.blobs.size).toBe(BLOBS);
    let seen = 0;
    for await (const [name, bytes] of opened.blobs) {
      sample();
      expect(toHex(sha256(bytes))).toBe(name);
      expect(names.has(name)).toBe(true);
      seen += 1;
    }
    expect(seen).toBe(BLOBS);
    opened.close();
    file.close();
    process.stderr.write(`open and read: peak rss ${peakRss >>> 20} MiB, peak heap+buffers ${peakHeld >>> 20} MiB\n`);
    expect(peakRss).toBeLessThan(LIMIT_RSS);
  });

  it('restores it through the receive pipeline', async () => {
    resetPeak();
    const file = fileSource(path);
    const signer = fakeSigner({ key: s.fx.people.mum.key });
    const opened = (await openExportSource(file, signer)) as OpenedExport;
    const target = forgetfulTarget(memoryStore());
    const targetKeys = memoryKeyStore();
    const fathom = await openFathom({ store: target.store, keyStore: targetKeys, locks: inProcessLocks(), clock: fixedClock(NOW), rng: insecureSeededRng('restored'), device: newDeviceKey(insecureSeededRng('new-device')), person: s.fx.people.mum.pubkey, signer: null });
    const r = await restore({ contents: opened, signer, fathom, store: target.store, anchor: s.fx.people.mum.pubkey, familyId: s.fx.familyId, keyStore: targetKeys });
    opened.close();
    file.close();
    expect(r).toMatchObject({ ok: true, blobs: BLOBS, remainingLocks: 0 });
    expect(target.held.size).toBe(BLOBS);
    process.stderr.write(`restore: peak rss ${peakRss >>> 20} MiB, peak heap+buffers ${peakHeld >>> 20} MiB\n`);
    expect(peakRss).toBeLessThan(LIMIT_RSS);
  });

  it('local contents read their blobs lazily too (spec 05 §9, re-key)', async () => {
    resetPeak();
    await source.commit({ meta: { [META.familyId]: s.fx.familyId } });
    const local = await contentsFromStoreLazily({ store: source, person: s.fx.people.mum.pubkey, familyId: s.fx.familyId, device: s.fx.devices.mumPhone.pubkey });
    // Building them reads and hashes every blob once (the damaged-blob look, 05 §9 Local contents), and keeps none.
    sample();
    expect(local.leftOut).toEqual([]);
    let seen = 0;
    for await (const [name] of local.blobs) {
      sample();
      if (names.has(name)) seen += 1;
    }
    expect(seen).toBe(BLOBS);
    expect(peakRss).toBeLessThan(LIMIT_RSS);
  });

  it('the sampler sees a file held in memory: the gathered open goes far over the limit', async () => {
    if (process.env.FATHOM_SIZE_NEGATIVE !== '1') return;
    resetPeak();
    const file = fileSource(path);
    const whole = await file.read(0, file.size);
    file.close();
    const out = await openExport(whole, fakeSigner({ key: s.fx.people.mum.key }));
    sample();
    expect(out).not.toBeNull();
    process.stderr.write(`gathered open: peak rss ${peakRss >>> 20} MiB, peak heap+buffers ${peakHeld >>> 20} MiB\n`);
    expect(peakRss).toBeGreaterThan(LIMIT_RSS);
  });
});
