import { describe, expect, it, vi } from 'vitest';
import { fakeSigner } from '../../../../test/fake-signer';
import { scenario } from '../../../../test/fixtures/scenario';
import { memoryKeyStore, fixedClock, insecureSeededRng } from '../ports';
import { memoryStore } from '../store/memory';
import { openExport, writeExport } from './export';

// spec 05 §9: restore decrypts the export key once; core zeroes its copy of the key bytes after use, on success and on failure.
const seen: { key: Uint8Array; atCall: Uint8Array }[] = [];
const sealed: { key: Uint8Array; nonce: Uint8Array; atCall: Uint8Array }[] = [];

vi.mock('./format', async (orig) => {
  const real = await orig<typeof import('./format')>();
  return {
    ...real,
    chunkSealer: (...a: Parameters<typeof real.chunkSealer>) => {
      sealed.push({ key: a[0], nonce: a[1], atCall: a[0].slice() });
      return real.chunkSealer(...a);
    },
    chunkOpener: (...a: Parameters<typeof real.chunkOpener>) => {
      seen.push({ key: a[0], atCall: a[0].slice() });
      return real.chunkOpener(...a);
    },
  };
});

async function file() {
  const s = scenario();
  s.standardFamily();
  const exporter = { store: memoryStore(), keyStore: memoryKeyStore(), device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, record: s.fx.record, app: 'fathom-test', rng: insecureSeededRng('zero'), clock: fixedClock(1_800_000_000) };
  return { bytes: await writeExport(exporter), signer: fakeSigner({ key: s.fx.people.mum.key }) };
}

describe('openExport zeroes the export key', () => {
  it('after a successful open', async () => {
    seen.length = 0;
    const f = await file();
    const r = await openExport(f.bytes, f.signer);
    expect(r !== null && !('signerError' in r)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.atCall.some((b) => b !== 0)).toBe(true); // it was a real key when decrypting
    expect(seen[0]!.key.every((b) => b === 0)).toBe(true);
  });

  it('after a failed open (a damaged body)', async () => {
    seen.length = 0;
    const f = await file();
    const bad = f.bytes.slice();
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
    expect(await openExport(bad, f.signer)).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.atCall.some((b) => b !== 0)).toBe(true);
    expect(seen[0]!.key.every((b) => b === 0)).toBe(true);
  });
});

describe('writeExport zeroes the export key (M2 final review L4; spec 15 §3-§4)', () => {
  it('once the pack is sealed', async () => {
    sealed.length = 0;
    await file();
    expect(sealed).toHaveLength(1);
    expect(sealed[0]!.atCall.some((b) => b !== 0)).toBe(true);
    expect(sealed[0]!.key.every((b) => b === 0)).toBe(true);
    expect(sealed[0]!.nonce.every((b) => b === 0)).toBe(true);
  });
});
