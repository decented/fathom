import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { utf8 } from '../bytes';
import { newDeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { createMetaVault, DEVICE_SETUP_INDEX_META_NAME, metaKeyName } from '../keys/meta-seal';
import { OpeningScope } from '../opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom } from '../session';
import { memoryStore } from '../store/memory';
import { dbName, META } from '../store/store';
import { captureDeviceSetupChain } from './device-setup-chain';
import { assertDeviceSetupOrdinaryOpening } from './device-setup-open-gate';
import { createDeviceSetupMetadata } from './device-setup-metadata';
import { encodeDeviceSetupQr } from './device-setup-qr';
import { parseDeviceSetupQr } from './device-setup-qr';
import { buildDeviceSetupHello, buildDeviceSetupRoot } from './device-setup-message';
import { deviceSetupSourceDeliveryRevision } from './device-setup-source-journal';
import { wireDigest } from './record-wrap';
import { fromHex } from '../bytes';

const NOW = 1800000000, ID = '11'.repeat(16), cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
async function harness(role: 'source' | 'target' = 'target', phase = 'pending') {
  const f = makeFixtureFamily(), device = f.devices.mumPhone, person = f.people.mum.pubkey, rng = insecureSeededRng('target-opening');
  const keys = memoryKeyStore(), store = memoryStore(), locks = inProcessLocks(), scope = new OpeningScope();
  await keys.put(metaKeyName, new Uint8Array(32).fill(7));
  const vault = createMetaVault((await keys.get(metaKeyName))!, rng), codec = createDeviceSetupMetadata({ device, person, vault, scope, check: () => {} });
  const chain = captureDeviceSetupChain(f.recordEvents.map(wireJson), person, f.familyId, () => {});
  const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-adult-device-setup', ...chain.pin, person, device: device.pubkey,
    code: 'cc'.repeat(16), issuedAt: NOW, expiresAt: NOW + 600, relays: [] }, () => {});
  const bytes = utf8(JSON.stringify(chain.wires)), proof = codec.sealProof(ID, 'source', 'chain', chain.pin.head, bytes); bytes.fill(0);
  const journal = codec.captureJournal(ID, role, { v: 1, purpose: 'same-person-adult-device-setup', person, device: device.pubkey,
    ceremony: ID, role, proofs: role === 'source' ? [proof.proof] : [], state: role === 'source'
      ? { v: 1, phase: 'issued', sequence: 1, qr, candidate: null, binding: null, delivery: null, abort: null }
      : { v: 1, phase } });
  const index = codec.captureIndex({ ...codec.emptyIndex(), sequence: 1, highWater: NOW, entries: [{ id: ID, role }] });
  await store.commit({ meta: { [DEVICE_SETUP_INDEX_META_NAME]: codec.sealIndex(index),
    [codec.journalName(ID, role)]: codec.sealJournal(ID, role, journal), ...(role === 'source' ? proof.meta : {}) } });
  cleanups.push(async () => { scope.cancel(); vault.wipe(); await store.close(); });
  return { f, device, person, rng, keys, store, locks, codec, chain, qr, scope,
    open: (signal?: AbortSignal) => openFathom({ store, keyStore: keys, locks, device, person, rng, clock: fixedClock(NOW), signer: null, ...(signal ? { signal } : {}) }),
    gate: () => { const scope = new OpeningScope(); cleanups.push(() => scope.cancel());
      return assertDeviceSetupOrdinaryOpening({ rawStore: store, keyStore: keys, device, person, scope, check: () => scope.check() }); },
  };
}

describe('ordinary opening device setup gate', () => {
  it.each(['pending', 'installing', 'completed'])('holds a genuine sealed target journal claiming %s before schema, ordinary family and root loading', async phase => {
    const h = await harness('target', phase), get = vi.spyOn(h.keys, 'get'), all = vi.spyOn(h.store, 'readAll'), commit = vi.spyOn(h.store, 'commit'), meta = vi.spyOn(h.store, 'meta');
    await expect(h.open()).rejects.toMatchObject({ name: 'DeviceSetupOpeningHeld' });
    expect(get.mock.calls.every(([name]) => name === metaKeyName)).toBe(true); expect(get).toHaveBeenCalledTimes(1);
    expect(all).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(meta.mock.calls.some(([name]) => [META.schema, META.anchor, META.familyId, META.records].includes(name as typeof META.schema))).toBe(false);
  });

  it('allows a complete genuine source transcript without treating it as a target or granting any ordinary authority', async () => {
    const h = await harness('source'), put = vi.spyOn(h.keys, 'put'), commit = vi.spyOn(h.store, 'commit');
    await expect(h.gate()).resolves.toBeUndefined(); expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('refuses an orphan reserved metadata name before any ordinary family read', async () => {
    const h = await harness(); await h.store.commit({ meta: { 'device-setup:orphan': 'bad' } }); const all = vi.spyOn(h.store, 'readAll');
    await expect(h.open()).rejects.toMatchObject({ name: 'MetaSealError' }); expect(all).not.toHaveBeenCalled();
  });

  it('keeps the actual native writer behind delayed prefix admission after logical cancellation', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), controller = new AbortController(), prefix = h.store.metaHasPrefix.bind(h.store);
    vi.spyOn(h.store, 'metaHasPrefix').mockImplementation(async name => { entered.resolve(); await release.promise; return prefix(name); });
    const get = vi.spyOn(h.keys, 'get'), all = vi.spyOn(h.store, 'readAll'), commit = vi.spyOn(h.store, 'commit');
    const opening = h.open(controller.signal); void opening.catch(() => {}); await entered.promise; controller.abort();
    let next = false; const writer = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { next = true; });
    try { await new Promise(resolve => setImmediate(resolve)); expect(next).toBe(false); expect(get).not.toHaveBeenCalled(); }
    finally { release.resolve(); }
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' }); await writer;
    expect(get).not.toHaveBeenCalled(); expect(all).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('retains and clears actual protected bytes after delayed gate-provider cancellation without loading ordinary roots', async () => {
    const h = await harness(), entered = deferred<void>(), release = deferred<void>(), controller = new AbortController(), get = h.keys.get.bind(h.keys);
    let owned: Uint8Array | null = null;
    vi.spyOn(h.keys, 'get').mockImplementation(async name => { const value = await get(name); owned = value; entered.resolve(); await release.promise; return value; });
    const all = vi.spyOn(h.store, 'readAll'), opening = h.open(controller.signal); void opening.catch(() => {});
    await entered.promise; controller.abort(); let next = false;
    const writer = h.locks.withLock('fathom-write-' + dbName(h.device.pubkey), async () => { next = true; });
    try { await new Promise(resolve => setImmediate(resolve)); expect(next).toBe(false); }
    finally { release.resolve(); }
    await expect(opening).rejects.toMatchObject({ name: 'AbortError' }); await writer;
    expect(owned).not.toBeNull(); expect(Array.from(owned!)).toEqual(Array(32).fill(0)); expect(all).not.toHaveBeenCalled();
  });

  it.each(['binding', 'outer'] as const)('refuses duplicate bound %s provenance across otherwise complete signed and sealed source transcripts', async duplicate => {
    const h = await harness('source'), target = newDeviceKey(h.rng), meta: Record<string, string> = {}, entries: { id: string; role: 'source' }[] = [];
    // Metadata-only consistency fixtures: these sealed claims grant no ordinary binding authority.
    const sourceBinding = 'bb'.repeat(32), firstFact = 'aa'.repeat(32), entry = h.chain.records.at(-1)!.vaults.find(vault => vault.pubkey === h.person)!;
    const root = fromHex(h.f.vaults.mum.root, 32);
    try {
      const outgoing = duplicate === 'outer' ? buildDeviceSetupRoot({ device: h.device, recipient: target.pubkey, vault: entry.vaultId, root,
        recipientBinding: firstFact, rng: h.rng, clock: fixedClock(NOW), scope: h.scope, check: () => {} }) : null;
      for (let index = 0; index < 2; index++) {
        const id = index === 0 ? ID : '22'.repeat(16), qr = { ...parseDeviceSetupQr(h.qr), code: (index === 0 ? 'cc' : 'dd').repeat(16) };
        const hello = buildDeviceSetupHello({ device: target, recipient: h.device.pubkey, code: qr.code, rng: h.rng, clock: fixedClock(NOW), scope: h.scope, check: () => {} });
        const candidate = { device: target.pubkey, inner: hello.inner.id }, inventory = { v: 1, sourceBinding, roots: [{ vault: entry.vaultId, fp: entry.rootFp,
          outgoing: outgoing ? { inner: outgoing.inner.id, wire: outgoing.wire } : null }] };
        const frontier = wireDigest(JSON.stringify(['fathom-device-setup-root-frontier-v1', qr.familyId, qr.head, h.person, h.device.pubkey, sourceBinding, [[entry.vaultId, entry.rootFp]]]));
        const binding = { fact: duplicate === 'outer' && index === 1 ? 'ee'.repeat(32) : firstFact, head: qr.head, frontier }, delivery = { head: qr.head, frontier };
        const revision = deviceSetupSourceDeliveryRevision({ person: h.person, device: h.device.pubkey, ceremony: id }, candidate, binding, delivery), proofs = [];
        for (const [slot, rev, text] of [['chain', qr.head, JSON.stringify(h.chain.wires)], ['hello', hello.inner.id, hello.wire], ['inventory', revision, JSON.stringify(inventory)]] as const) {
          const bytes = utf8(text);
          try { const proof = h.codec.sealProof(id, 'source', slot, rev, bytes); proofs.push(proof.proof); Object.assign(meta, proof.meta); }
          finally { bytes.fill(0); }
        }
        const journal = h.codec.captureJournal(id, 'source', { v: 1, purpose: 'same-person-adult-device-setup', person: h.person, device: h.device.pubkey,
          ceremony: id, role: 'source', proofs, state: { v: 1, phase: 'bound', sequence: index + 1, qr: encodeDeviceSetupQr(qr, () => {}), candidate, binding, delivery, abort: null } });
        meta[h.codec.journalName(id, 'source')] = h.codec.sealJournal(id, 'source', journal); entries.push({ id, role: 'source' });
      }
    } finally { root.fill(0); target.secretKey.fill(0); }
    const index = h.codec.captureIndex({ ...h.codec.emptyIndex(), sequence: 2, highWater: NOW, entries });
    meta[DEVICE_SETUP_INDEX_META_NAME] = h.codec.sealIndex(index); await h.store.commit({ meta });
    const all = vi.spyOn(h.store, 'readAll'), commit = vi.spyOn(h.store, 'commit');
    const opening = h.open().then(async core => { await core.close(); return core; });
    await expect(opening).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(all).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('refuses a missing protected meta key without creating key material or ordinary state', async () => {
    const h = await harness(); await h.keys.delete(metaKeyName);
    const put = vi.spyOn(h.keys, 'put'), commit = vi.spyOn(h.store, 'commit'), all = vi.spyOn(h.store, 'readAll');
    await expect(h.open()).rejects.toMatchObject({ reason: 'invalid-local-state' });
    expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled(); expect(all).not.toHaveBeenCalled();
  });

  it('intrinsically charges and clears an oversized protected meta key despite forged size/slice properties', async () => {
    const h = await harness(), raw = new Uint8Array(8 * 1024 * 1024 + 1).fill(7);
    Object.defineProperties(raw, { length: { get: () => 32 }, slice: { value: () => new Uint8Array(32).fill(7) } });
    vi.spyOn(h.keys, 'get').mockResolvedValue(raw); const all = vi.spyOn(h.store, 'readAll'), commit = vi.spyOn(h.store, 'commit');
    await expect(h.open()).rejects.toMatchObject({ reason: 'scope-too-large' });
    expect(Uint8Array.prototype.every.call(raw, (value: number) => value === 0)).toBe(true); expect(all).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  });

  it('uses genuine intrinsic meta bytes without invoking length/iterator/slice overrides', async () => {
    const h = await harness('source'), raw = (await h.keys.get(metaKeyName))!, override = vi.fn(() => { throw Error('provider override'); });
    Object.defineProperties(raw, { length: { get: override }, slice: { value: override }, [Symbol.iterator]: { value: override } });
    vi.spyOn(h.keys, 'get').mockResolvedValue(raw); await expect(h.gate()).resolves.toBeUndefined();
    expect(override).not.toHaveBeenCalled(); expect(Uint8Array.prototype.every.call(raw, (value: number) => value === 0)).toBe(true);
  });
});
