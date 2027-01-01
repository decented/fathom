import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { removalNamedDevices, removedHere } from '../bindings/signer-only';
import { fromHex, utf8 } from '../bytes';
import { newDeviceKey, readFactTags, type DeviceKey } from '../events/fact-event';
import type { VerifiedEvent } from '../events/event';
import { openFact, sealFact } from '../events/seal';
import { deviceItemId } from '../facts/fields';
import { wireJson } from '../events/wire';
import { acceptedKeyPrimitives, epochIndexName, epochKeyName, loadKeyRing, rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { rootsApartName, rootsReadName } from '../keys/roots-read';
import { foldedConfigs } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow } from '../store/store';
import { proveDeviceSetupSource } from './device-setup-source-proof';
import { DeviceSetupReads } from './device-setup-store';

const delayedLoader = vi.hoisted(() => ({ after: null as null | ((ring: import('../keys/keyring').KeyRing) => Promise<void>) }));
vi.mock('../keys/ring-load', async original => {
  const actual = await original<typeof import('../keys/ring-load')>();
  return { ...actual, loadRing: async (...args: Parameters<typeof actual.loadRing>) => {
    const ring = await actual.loadRing(...args); if (delayedLoader.after) await delayedLoader.after(ring); return ring;
  } };
});
const NOW = 1800000000, OLD = '42'.repeat(32), OLD_FP = rootFingerprint(OLD), LATER = '43'.repeat(32), LATER_FP = rootFingerprint(LATER);
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { delayedLoader.after = null; vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
async function harness(options: { extra?: Parameters<typeof scenario>[0]; historical?: boolean; noLink?: boolean; historicalConfig?: boolean; encryptedHistory?: boolean; identitySource?: boolean; successor?: boolean; apart?: 'unused' | 'used'; family?(s: ReturnType<typeof scenario>): void } = {}) {
  const s = scenario(options.extra ?? {}, options.noLink ? { noLink: [['sam', 'mum']] } : {}); s.standardFamily();
  const own = s.fx.vaults.mum;
  if (options.identitySource) s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(s.fx.people.sam.pubkey), op: 'create',
    set: { device: s.fx.people.sam.pubkey, label: 'Mistaken identity device', platform: 'web' } });
  if (options.successor) s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: own.vaultId, op: 'create',
    set: { vault: own.vaultId, roots: { [rootFingerprint(own.root)]: { current: false, n: 1 }, [LATER_FP]: { current: true, n: 2 } }, tiers: {} } });
  if (options.historicalConfig) {
    s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '71'.repeat(16), op: 'create',
      set: { vault: own.vaultId, roots: { [OLD_FP]: {} }, tiers: {} } });
    const later = s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '71'.repeat(16), op: 'edit', set: { roots: { [LATER_FP]: {} } } });
    if (options.encryptedHistory) {
      const opened = openFact(later, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
      const tier = own.tiers.private!, epoch = epochId(1, OLD), key = tierKey(OLD, epoch, tier);
      try { s.events[s.events.indexOf(later)] = sealFact({ key: s.fx.devices.mumPhone, tierId: tier, epochId: epoch, tierKey: key,
        counter: readFactTags(later)!.counter, content: opened.fact.content, createdAt: NOW, rng: insecureSeededRng('source-config-history') }); }
      finally { key.fill(0); }
    }
  }
  if (options.apart === 'used') {
    const made = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: '72'.repeat(16), op: 'create', set: { title: 'Under a root nothing names', owner: own.owner, deadline: { kind: 'soft', date: '2026-10-15' } } });
    const opened = openFact(made, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
    const tier = own.tiers.private!, epoch = epochId(1, OLD), key = tierKey(OLD, epoch, tier);
    try { s.events[s.events.indexOf(made)] = sealFact({ key: s.fx.devices.mumPhone, tierId: tier, epochId: epoch, tierKey: key, counter: readFactTags(made)!.counter, content: opened.fact.content, createdAt: NOW, rng: insecureSeededRng('source-apart') }); }
    finally { key.fill(0); }
  }
  options.family?.(s);
  const keys = memoryKeyStore(), store = memoryStore();
  for (const vault of Object.values(s.fx.vaults)) {
    await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    await keys.put(rootsIndexName(vault.vaultId), utf8(JSON.stringify([rootFingerprint(vault.root)])));
  }
  if (options.historicalConfig) {
    await keys.put(rootKeyName(own.vaultId, OLD_FP), fromHex(OLD, 32));
    await keys.put(rootKeyName(own.vaultId, LATER_FP), fromHex(LATER, 32));
    await keys.put(rootsIndexName(own.vaultId), utf8(JSON.stringify([rootFingerprint(own.root), LATER_FP])));
  }
  if (options.successor) {
    await keys.put(rootKeyName(own.vaultId, LATER_FP), fromHex(LATER, 32));
    await keys.put(rootsIndexName(own.vaultId), utf8(JSON.stringify([rootFingerprint(own.root), LATER_FP])));
  }
  const records = [...s.fx.recordEvents];
  if (options.historical) {
    const content = JSON.parse(records[0]!.content);
    content.vaults = content.vaults.map((entry: { pubkey: string }) => entry.pubkey === own.owner ? { ...entry, root_fp: OLD_FP } : entry);
    records[0] = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) });
    await keys.put(rootKeyName(own.vaultId, OLD_FP), fromHex(OLD, 32));
    await keys.put(rootsIndexName(own.vaultId), utf8(JSON.stringify([rootFingerprint(own.root), OLD_FP])));
  }
  if (options.apart) {
    const content = JSON.parse(records.at(-1)!.content);
    content.vaults = content.vaults.map((entry: { pubkey: string }) => entry.pubkey === own.owner ? { ...entry, root_n: 2 } : entry);
    records.splice(-1, 1, s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(content) }));
    await keys.put(rootKeyName(own.vaultId, OLD_FP), fromHex(OLD, 32)); await keys.put(rootsApartName(own.vaultId), utf8(JSON.stringify([OLD_FP])));
  }
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, {
    [META.anchor]: own.owner, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const deps = { store, keyStore: keys, locks: inProcessLocks(), device: s.fx.devices.mumPhone, person: own.owner, signer: null,
    clock: fixedClock(NOW), rng: insecureSeededRng('setup-source-proof') };
  const core: Fathom = await openFathom(deps), snapshot = core.snapshot()!;
  const actual = await loadKeyRing({ records: [snapshot.ledger.record], keyStore: keys, record: snapshot.ledger.record, vaultConfigs: foldedConfigs(snapshot), recipientPerson: own.owner });
  const scope = new OpeningScope(), reads = new DeviceSetupReads(store, scope, () => {});
  cleanups.push(async () => { scope.cancel(); await reads.drain(); actual.close(); await core.close(); await store.close(); });
  const prove = (device: DeviceKey = s.fx.devices.mumPhone, unwritten = false, at = snapshot) => proveDeviceSetupSource({ snapshot: at, unwritten, person: own.owner, device, actual,
    keyStore: keys, keyPrimitives: acceptedKeyPrimitives, rawStore: store, reads, scope, check: () => {} });
  return { s, own, keys, store, core, snapshot, actual, scope, reads, prove, locks: deps.locks };
}

describe('fresh same-person adult source root proof', () => {
  it('retains the first actual protected failure across the ordinary tolerant key loader', async () => {
    const h = await harness(), get = h.keys.get.bind(h.keys), name = rootKeyName(h.own.vaultId, rootFingerprint(h.own.root)), failure = Error('actual protected failure');
    const reads = vi.spyOn(h.keys, 'get').mockImplementation(key => key === name ? Promise.reject(failure) : get(key));
    await expect(h.prove()).rejects.toBe(failure); expect(reads.mock.calls.at(-1)?.[0]).toBe(name);
  });

  it('normalizes actual valid root bytes without invoking provider length/slice/fill overrides', async () => {
    const h = await harness(), get = h.keys.get.bind(h.keys), name = rootKeyName(h.own.vaultId, rootFingerprint(h.own.root)), raw = (await get(name))!;
    const slice = vi.fn(() => new Uint8Array(32)), fill = vi.fn(() => raw);
    Object.defineProperties(raw, { length: { value: 1 }, slice: { value: slice }, fill: { value: fill } });
    vi.spyOn(h.keys, 'get').mockImplementation(key => key === name ? Promise.resolve(raw) : get(key));
    const proof = await h.prove(); expect(proof.roots.some(root => root.vault === h.own.vaultId && root.fp === rootFingerprint(h.own.root))).toBe(true);
    expect(slice).not.toHaveBeenCalled(); expect(fill).not.toHaveBeenCalled(); expect(Uint8Array.prototype.every.call(raw, byte => byte === 0)).toBe(true);
  });

  it('refuses malformed actual index bytes instead of a provider-substituted valid index', async () => {
    const h = await harness(), get = h.keys.get.bind(h.keys), raw = utf8('not JSON'), slice = vi.fn(() => utf8('[]')), fill = vi.fn(() => raw);
    Object.defineProperties(raw, { length: { value: 2 }, slice: { value: slice }, fill: { value: fill } });
    vi.spyOn(h.keys, 'get').mockImplementation(key => key === rootsIndexName(h.own.vaultId) ? Promise.resolve(raw) : get(key));
    await expect(h.prove()).rejects.toThrow(); expect(slice).not.toHaveBeenCalled(); expect(fill).not.toHaveBeenCalled();
    expect(Uint8Array.prototype.every.call(raw, byte => byte === 0)).toBe(true);
  });

  it('rejects actual oversized protected index bytes despite provider length/slice/fill substitutions and wipes the provider', async () => {
    const h = await harness(), get = h.keys.get.bind(h.keys), raw = new Uint8Array(8 * 1024 * 1024 + 1).fill(7);
    Object.defineProperties(raw, { length: { value: 2 }, slice: { value: () => utf8('[]') }, fill: { value: () => raw } });
    vi.spyOn(h.keys, 'get').mockImplementation(name => name === rootsIndexName(h.own.vaultId) ? Promise.resolve(raw) : get(name));
    try {
      const result = await h.prove().then(() => ({ kind: 'proved' }), (error: { reason?: string }) => ({ kind: 'refused', reason: error.reason }));
      expect(result).toEqual({ kind: 'refused', reason: 'scope-too-large' });
      expect(Uint8Array.prototype.every.call(raw, byte => byte === 0)).toBe(true);
    } finally { Uint8Array.prototype.fill.call(raw, 0); }
  });

  it('proves actual ordinary authority and the complete authenticated own/linked-child roots without writing or widening ordinary credit', async () => {
    const h = await harness({ historical: true }), before = await h.store.readAll();
    // The record has given the vault another root than its first, so this device reads under the first as well (04 §6); the proof leaves it at that.
    const credit = () => [h.own.root, OLD].map(root => h.core.canReadEpoch(h.own.tiers.private!, epochId(1, root))), had = credit(); expect(had[1]).toBe(true);
    const writes = vi.spyOn(h.store, 'commit'), puts = vi.spyOn(h.keys, 'put'), deletes = vi.spyOn(h.keys, 'delete');
    const proof = await h.prove();
    expect(proof.roots.map(root => [root.vault, root.fp])).toEqual([
      [h.own.vaultId, rootFingerprint(h.own.root)], [h.own.vaultId, OLD_FP],
      [h.s.fx.vaults.sam.vaultId, rootFingerprint(h.s.fx.vaults.sam.root)],
      [h.s.fx.vaults.ada.vaultId, rootFingerprint(h.s.fx.vaults.ada.root)],
    ].sort((a, b) => a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : 1));
    expect(proof.binding).toBe(h.snapshot.ledger.devices.get(h.s.fx.devices.mumPhone.pubkey)?.bindingFactId);
    expect(proof.roots.every(root => rootFingerprint(Buffer.from(root.bytes).toString('hex')) === root.fp)).toBe(true);
    expect(writes).not.toHaveBeenCalled(); expect(puts).not.toHaveBeenCalled(); expect(deletes).not.toHaveBeenCalled();
    expect(await h.store.readAll()).toEqual(before); expect(credit()).toEqual(had);
    h.scope.cancel(); expect(proof.roots.every(root => root.bytes.every(byte => byte === 0))).toBe(true);
  });

  it('isn\'t held up by a root nothing names that was taken off the list, and refuses before any code is shown once an entry that counts lies under it, as the packet would (04 §6)', async () => {
    const free = await harness({ apart: 'unused' }); expect((await free.prove()).roots.map(root => root.fp)).not.toContain(OLD_FP);
    const held = await harness({ apart: 'used' }); expect([...held.snapshot.ledger.facts.values()].some(fact => fact.content.set?.['title'] === 'Under a root nothing names')).toBe(true);
    await expect(held.prove()).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  it('refuses while the current root is here only to be read with; an earlier one like that goes along', async () => {
    const h = await harness({ successor: true }), first = rootFingerprint(h.own.root), marks = (...fps: string[]) => h.keys.put(rootsReadName(h.own.vaultId), utf8(JSON.stringify(fps)));
    const given = async () => (await h.prove()).roots.filter(root => root.vault === h.own.vaultId).map(root => root.fp).sort();
    expect(await given()).toEqual([first, LATER_FP].sort());
    await marks(first); expect(await given()).toEqual([first, LATER_FP].sort());
    await marks(LATER_FP); await expect(h.prove()).rejects.toMatchObject({ reason: 'no-root' });
  });

  it('excludes other adult roots and children without the current guardian link even when all roots are physically held', async () => {
    const h = await harness({ noLink: true }), proof = await h.prove();
    expect(proof.plans.map(plan => plan.owner).sort()).toEqual([h.own.owner, h.s.fx.vaults.ada.owner].sort());
    expect(proof.roots.some(root => root.vault === h.s.fx.vaults.dad.vaultId || root.vault === h.s.fx.vaults.sam.vaultId)).toBe(false);
  });

  it.each(['missing', 'mismatch'] as const)('refuses the whole transfer on a %s authenticated historical root', async mode => {
    const h = await harness({ historical: true });
    if (mode === 'missing') await h.keys.delete(rootKeyName(h.own.vaultId, OLD_FP));
    else await h.keys.put(rootKeyName(h.own.vaultId, OLD_FP), new Uint8Array(32).fill(3));
    await expect(h.prove()).rejects.toThrow();
  });

  it.each(['current-first', 'historical-first', 'indexed-higher'] as const)('refuses conflicting raw %s epoch bytes before returning any root inventory', async mode => {
    const h = await harness({ historical: true }), tier = h.own.tiers.private!;
    const epoch = mode === 'current-first' ? epochId(1, h.own.root) : mode === 'historical-first' ? epochId(1, OLD) : epochId(8, OLD);
    await h.keys.put(epochKeyName(tier, epoch), new Uint8Array(32).fill(9));
    if (mode === 'indexed-higher') await h.keys.put(epochIndexName(tier), utf8(JSON.stringify([epoch])));
    await expect(h.prove()).rejects.toThrow(expect.objectContaining({ reason: expect.stringMatching(/conflict|invalid-local-state/) }));
  });

  it('does not mistake malformed root/epoch indexes or a full-fingerprint prefix conflict for absence', async () => {
    for (const mode of ['root-junk', 'root-prefix', 'epoch-junk', 'epoch-overflow'] as const) {
      const h = await harness(), tier = h.own.tiers.private!, fp = rootFingerprint(h.own.root);
      if (mode === 'root-junk') await h.keys.put(rootsIndexName(h.own.vaultId), utf8('{'));
      if (mode === 'root-prefix') await h.keys.put(rootsIndexName(h.own.vaultId), utf8(JSON.stringify([fp.slice(0, 8) + 'aa'.repeat(28)])));
      if (mode === 'epoch-junk') await h.keys.put(epochIndexName(tier), utf8('null'));
      if (mode === 'epoch-overflow') await h.keys.put(epochIndexName(tier), utf8(JSON.stringify(Array(4097).fill('e1-1'))));
      await expect(h.prove()).rejects.toThrow();
    }
  });

  it('proves overwritten rooted config history and proposes its ordinary declaration without granting durable credit', async () => {
    const h = await harness({ historicalConfig: true });
    expect(foldedConfigs(h.snapshot).get(h.own.vaultId)).toMatchObject({ roots: { [LATER_FP]: {} } });
    expect(h.snapshot.ledger.facts.size).toBeGreaterThan(0);
    const proof = await h.prove();
    expect(proof.roots.filter(root => root.vault === h.own.vaultId).map(root => root.fp).sort()).toEqual([rootFingerprint(h.own.root), OLD_FP, LATER_FP].sort());
    expect(proof.plans.find(plan => plan.vault === h.own.vaultId)?.declaration).toMatchObject({ item: '71'.repeat(16), set: { roots: { [LATER_FP]: {}, [OLD_FP]: {} } } });
    expect(h.core.canReadEpoch(h.own.tiers.private!, epochId(1, OLD))).toBe(false);
  });

  it('closes newly opened historical claim/revert carriers even when final selected fields are unchanged', async () => {
    const h = await harness();
    const created = await h.core.save({ vaultOwner: h.own.owner, tierName: 'private', content: { type: 'vault.config', item: '72'.repeat(16), op: 'create',
      set: { vault: h.own.vaultId, roots: {}, tiers: {} } } }); expect(created.ok).toBe(true);
    // Synchronize fixture counters through an actual signed next event, then add a new roots-only
    // cycle under the same current root. Final ordinary config fields remain exactly unchanged.
    const freshSnapshot = h.core.snapshot()!, initial = h.s.events.length;
    const counter = readFactTags(created.ok ? created.event : h.s.events.at(-1)!)!.counter;
    const make = (roots: Record<string, object>, offset: number) => h.s.fx.seal('mumPhone', 'mum', 'private', {
      type: 'vault.config', item: '72'.repeat(16), op: 'edit', l: String(100 + offset), set: { roots } }, counter + offset);
    const carriers = [make({ [OLD_FP]: {} }, 1), make({}, 2)];
    await h.keys.put(rootKeyName(h.own.vaultId, OLD_FP), fromHex(OLD, 32)); await h.store.commit({ events: { put: carriers.map(row) } });
    expect(h.s.events.length).toBe(initial);
    const proof = await proveDeviceSetupSource({ snapshot: freshSnapshot, person: h.own.owner, device: h.s.fx.devices.mumPhone, actual: h.actual,
      keyStore: h.keys, keyPrimitives: acceptedKeyPrimitives, rawStore: h.store, reads: h.reads, scope: h.scope, check: () => {} });
    expect(proof.roots.some(root => root.vault === h.own.vaultId && root.fp === OLD_FP)).toBe(true);
    expect(proof.plans.find(plan => plan.vault === h.own.vaultId)?.declaration).toMatchObject({ item: '72'.repeat(16), set: { roots: { [OLD_FP]: {} } } });
    expect(h.core.canReadEpoch(h.own.tiers.private!, epochId(1, OLD))).toBe(false);
  });

  it('checks final config parity after rooted expansion when the intermediate encrypted carrier is absent from a fresh ordinary ring', async () => {
    const h = await harness({ historicalConfig: true, encryptedHistory: true });
    expect(foldedConfigs(h.snapshot).get(h.own.vaultId)).toMatchObject({ roots: { [LATER_FP]: {} } });
    const held = h.actual.keyFor(h.own.tiers.private!, epochId(1, OLD)); expect(held).toBeNull(); held?.fill(0);
    const proof = await h.prove();
    expect(proof.roots.filter(root => root.vault === h.own.vaultId).map(root => root.fp).sort()).toEqual([rootFingerprint(h.own.root), OLD_FP, LATER_FP].sort());
    expect(proof.plans.find(plan => plan.vault === h.own.vaultId)?.declaration).toMatchObject({ item: '71'.repeat(16), set: { roots: { [LATER_FP]: {}, [OLD_FP]: {} } } });
  });

  it('refuses an ordinary live device binding whose key is a current child identity before protected reads', async () => {
    const h = await harness({ identitySource: true });
    expect(h.snapshot.ledger.devices.get(h.s.fx.people.sam.pubkey)?.person).toBe(h.own.owner);
    const get = vi.spyOn(h.keys, 'get');
    await expect(h.prove(h.s.fx.people.sam.key)).rejects.toMatchObject({ reason: 'invalid-local-state' }); expect(get).not.toHaveBeenCalled();
  });

  it('holds an unverified protected root-index entry without promoting it or ignoring it', async () => {
    const h = await harness(); await h.keys.put(rootsIndexName(h.own.vaultId), utf8(JSON.stringify([rootFingerprint(h.own.root), OLD_FP])));
    await expect(h.prove()).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  it('refuses a trailing newline in a protected full root fingerprint', async () => {
    const h = await harness(); await h.keys.put(rootsIndexName(h.own.vaultId), utf8(JSON.stringify([rootFingerprint(h.own.root) + '\n'])));
    await expect(h.prove()).rejects.toMatchObject({ reason: 'invalid-local-state' });
  });

  it('refuses a conflicting valid protected epoch capsule before returning root bytes', async () => {
    const h = await harness({ historical: true }), tier = h.own.tiers.family!, epoch = epochId(8, OLD), binding = h.snapshot.ledger.devices.get(h.s.fx.devices.mumPhone.pubkey)!.bindingFactId;
    await h.keys.put(`epoch-set:${tier}`, utf8(JSON.stringify({ v: 1, familyId: h.s.fx.familyId, recipientPerson: h.own.owner,
      vaultOwner: h.own.owner, vaultId: h.own.vaultId, tierId: tier, tierClass: 'family', epochs: { [epoch]: 'ff'.repeat(32) },
      receipt: { record: h.snapshot.ledger.record.eventId, recipientBinding: binding, senderBinding: binding,
        sender: h.s.fx.devices.mumPhone.pubkey, outer: '99'.repeat(32) } })));
    await expect(h.prove()).rejects.toThrow(expect.objectContaining({ reason: 'key-conflict' }));
  });

  it('keeps actual loader bytes and the caller writer owned after cancellation until the real loader promise settles', async () => {
    const h = await harness(); let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }), hold = new Promise<void>(resolve => { release = resolve; });
    let ring: import('../keys/keyring').KeyRing | undefined, close: ReturnType<typeof vi.spyOn> | undefined, settled = false, nextEntered = false;
    delayedLoader.after = async value => { ring = value; close = vi.spyOn(value, 'close'); entered(); await hold; };
    const pending = h.locks.withLock('setup-source-writer', () => h.prove());
    const refused = expect(pending).rejects.toMatchObject({ name: 'AbortError' }); void pending.finally(() => { settled = true; }).catch(() => {});
    await started; h.scope.cancel();
    const next = h.locks.withLock('setup-source-writer', async () => { nextEntered = true; });
    try {
      await new Promise(resolve => setImmediate(resolve)); expect(settled).toBe(false); expect(nextEntered).toBe(false); expect(close).not.toHaveBeenCalled();
      const kept = ring!.keyFor(h.own.tiers.private!, epochId(1, h.own.root)), expected = h.s.fx.keyFor(h.own.tiers.private!, epochId(1, h.own.root));
      try { expect(kept).toEqual(expected); expect(kept?.some(byte => byte !== 0)).toBe(true); } finally { kept?.fill(0); expected?.fill(0); }
    } finally { release(); await refused; await next; }
    expect(close).toHaveBeenCalled(); expect(ring!.keyFor(h.own.tiers.private!, epochId(1, h.own.root))).toBeNull();
  });

  it('refuses cancellation during the final actual shared-read drain and settles new cleanup before returning', async () => {
    const h = await harness(), drain = h.reads.drain.bind(h.reads);
    const observed = vi.spyOn(h.reads, 'drain').mockImplementation(async () => { await drain(); h.scope.cancel(); await drain(); });
    await expect(h.prove()).rejects.toMatchObject({ name: 'AbortError' });
    expect(observed).toHaveBeenCalled(); await drain();
  });

  it('re-proves a freshly held source cut and refuses despite the older accepted Snapshot', async () => {
    const h = await harness();
    h.s.removeByIdentity('mumPhone', 'mumPhone', 'mum', '0');
    await h.store.commit({ events: { put: [row(h.s.events.at(-1)!)] } });
    await expect(h.prove()).rejects.toThrow();
  });
});

describe('what the new device can prove, where the other parent wrote in a child\'s vault too', () => {
  type S = ReturnType<typeof scenario>;
  const SAM2 = (s: S) => epochId(2, s.fx.vaults.sam.root);
  /** Settings of Sam's vault by this phone: the first epoch, or the second with the devices that made it. */
  const settings = (s: S, by: 'mumPhone' | 'dadPhone', removed: readonly string[] | null = null) => { const v = s.fx.vaults.sam, fp = rootFingerprint(v.root);
    return s.fact(by, 'sam', 'keepers', { type: 'vault.config', item: v.vaultId, op: 'create', set: { vault: v.vaultId, roots: { [fp]: { current: true, n: 1 } },
      tiers: { [v.tiers.own!]: { name: 'own', members: [v.owner], epochs: [{ id: epochId(1, v.root), root_fp: fp }, ...(removed ? [{ id: SAM2(s), root_fp: fp, removed }] : [])] } } } }); };

  it('refuses while the settings that hold are the other parent\'s, and says which where it is asked to; written again they are proved, and what the other parent wrote is left out', async () => {
    let theirs = ''; const refused = await harness({ family(s) { settings(s, 'mumPhone'); theirs = settings(s, 'dadPhone', []).id; } }), sam = refused.s.fx.vaults.sam.vaultId;
    await expect(refused.prove()).rejects.toMatchObject({ reason: 'state-not-ready' });
    const asked = await refused.prove(undefined, true); expect(asked.unproved).toEqual([sam]); expect([...asked.leftOut]).toEqual([theirs]);
    const h = await harness({ family(s) { theirs = settings(s, 'dadPhone', []).id; settings(s, 'mumPhone', []); } }), proof = await h.prove(), dad = h.s.fx.devices.dadPhone.pubkey;
    expect(proof.unproved).toEqual([]); expect([...proof.leftOut]).toEqual([theirs]);
    // Every refusal goes by the full ledger: it knows the other parent's phone and what it wrote.
    expect(proof.ledger.devices.get(dad)?.person).toBe(h.s.fx.people.dad.pubkey); expect(proof.ledger.status.get(theirs)?.kind).toBe('accepted');
  });

  it('leaves out a device the other parent set up and what that one wrote, but keeps a removal that an identity signed', async () => {
    const made: string[] = [], theirs = newDeviceKey(insecureSeededRng('set-up-by-dad')).pubkey; let removal = '';
    const h = await harness({ family(s) {
      made.push(s.fact('dadPhone', 'sam', 'own', { type: 'device', item: deviceItemId(theirs), op: 'create', set: { device: theirs, label: 'Sam\'s', platform: 'web' } }).id);
      removal = s.removeByIdentity('dadPhone', 'samPhone', 'dad', '0').id;
    } }), proof = await h.prove();
    expect([...proof.leftOut].sort()).toEqual(made.sort()); expect(proof.leftOut.has(removal)).toBe(false);
    expect(proof.ledger.devices.get(h.s.fx.devices.samPhone.pubkey)?.cut).not.toBeNull();
  });

  it('refuses while something of the other parent\'s in a child\'s vault can\'t be opened, though it would be left out', async () => {
    const h = await harness({ family(s) {
      const made = settings(s, 'dadPhone', []), opened = openFact(made, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
      const tier = s.fx.vaults.sam.tiers.keepers!, epoch = epochId(1, OLD), key = tierKey(OLD, epoch, tier);
      try { s.events[s.events.indexOf(made)] = sealFact({ key: s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: key, counter: readFactTags(made)!.counter, content: opened.fact.content, createdAt: NOW, rng: insecureSeededRng('theirs-unread') }); }
      finally { key.fill(0); }
      settings(s, 'mumPhone', []);
    } });
    for (const asked of [false, true]) await expect(h.prove(undefined, asked)).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  it('refuses where the new device would take a device for live that is contested here', async () => {
    const h = await harness({ family(s) { const { samPhone } = s.fx.devices;
      s.fact('dadPhone', 'ada', 'own', { type: 'device', item: deviceItemId(samPhone.pubkey), op: 'create', set: { device: samPhone.pubkey, label: 'Ada\'s', platform: 'web' } }); } });
    expect(h.snapshot.ledger.conflicts.has(h.s.fx.devices.samPhone.pubkey)).toBe(true);
    for (const asked of [false, true]) await expect(h.prove(undefined, asked)).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  /** A change to something in the other parent's vault, such as an event in their calendar: the new device never gets it, and can't open it. */
  const inTheirs = (s: S) => s.fact('mumPhone', 'dad', 'family', { type: 'todo', item: '73'.repeat(16), op: 'edit', set: { title: 'In the other vault' } });
  it('isn\'t held up by an own entry in the other parent\'s vault that comes before the settings, written already or still to be written', async () => {
    let entry = ''; const h = await harness({ family(s) { entry = inTheirs(s).id; settings(s, 'mumPhone', []); } }), proof = await h.prove(), dad = h.s.fx.devices.dadPhone.pubkey;
    expect(proof.unproved).toEqual([]); expect(proof.leftOut.size).toBe(0); expect(proof.roots.some(root => root.vault === h.s.fx.vaults.dad.vaultId)).toBe(false);
    // The full ledger has it still, and whom the other parent's phone belongs to, which only their own vault says.
    expect(proof.ledger.status.get(entry)?.kind).toBe('accepted'); expect(proof.ledger.devices.get(dad)?.person).toBe(h.s.fx.people.dad.pubkey);
    const asked = await harness({ family(s) { inTheirs(s); settings(s, 'dadPhone', []); } }); expect((await asked.prove(undefined, true)).unproved).toEqual([asked.s.fx.vaults.sam.vaultId]);
  });

  it('still goes by what the other parent\'s vault says of a device the new one would take for live', async () => {
    const h = await harness({ family(s) { const { samPhone } = s.fx.devices; inTheirs(s);
      s.fact('dadPhone', 'dad', 'family', { type: 'device', item: deviceItemId(samPhone.pubkey), op: 'create', set: { device: samPhone.pubkey, label: 'Dad\'s', platform: 'web' } }); settings(s, 'mumPhone', []); } });
    expect(h.snapshot.ledger.conflicts.has(h.s.fx.devices.samPhone.pubkey)).toBe(true);
    for (const asked of [false, true]) await expect(h.prove(undefined, asked)).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  it('says before anything is written that no code will come, where an own entry lies under a root nothing names in a vault the packet covers', async () => {
    const h = await harness({ apart: 'used', family(s) { settings(s, 'dadPhone', []); } }); await expect(h.prove(undefined, true)).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  /** The proof, the general check and what stands in its way, once this device has heard of an identity's removal by a notice alone. */
  const heard = async (named: boolean | null, by: 'dad' | 'mum') => {
    let gone = ''; const h = await harness({ family(s) { gone = s.fx.devices.samPhone.pubkey; if (named !== null) settings(s, 'mumPhone', named ? [gone] : []); } });
    expect(await h.core.keepRemovals([{ event: h.s.fx.signAs(by, { kind: 4469, created_at: 1_700_000_000, tags: [['p', gone], ['cut', '0'], ['app', 'fathom']], content: '' }), from: h.s.fx.devices.dadPhone.pubkey }])).toBe(true);
    const snapshot = h.core.snapshot()!; expect(removedHere(snapshot.ledger, gone)).toBe(true); return { ...h, snapshot, gone, prove: () => h.prove(undefined, false, snapshot) };
  };
  it('a removal that only this device has heard of, with no fact that carries it: no code while the new device would take the removed one for live, and it says which', async () => {
    for (const named of [null, false]) { const h = await heard(named, 'dad'); await expect(h.prove()).rejects.toMatchObject({ reason: 'state-not-ready', removed: h.gone }); expect(await h.core.checkDeviceSetupSource()).toEqual({ kind: 'refused', reason: 'state-not-ready', removed: h.gone }); }
  });
  it('the same removal once the settings that hold name the device: a code, and the new device keeps every key from it', async () => { const h = await heard(true, 'dad'); expect((await h.prove()).unproved).toEqual([]); });
  it('a removal whose fact the packet carries needs no name in the settings', async () => {
    const h = await harness({ family(s) { settings(s, 'mumPhone', []); s.removeByIdentity('dadPhone', 'samPhone', 'dad', '0'); s.batch('dadPhone'); } }); expect(removedHere(h.snapshot.ledger, h.s.fx.devices.samPhone.pubkey)).toBe(true); expect((await h.prove()).unproved).toEqual([]);
  });
  it.each([null, true, false])('a removal by the other parent\'s device that no batch covers yet: goes on only where the settings that hold name the device (%s)', async named => {
    const h = await harness({ family(s) { s.batch('dadPhone'); if (named !== null) settings(s, 'mumPhone', named ? [s.fx.devices.samPhone.pubkey] : []); s.removeByDevice('dadPhone', 'samPhone', '0'); } }), gone = h.s.fx.devices.samPhone.pubkey;
    expect(removedHere(h.snapshot.ledger, gone)).toBe(false); expect(removalNamedDevices(h.snapshot.ledger).has(gone)).toBe(true);
    if (named) expect((await h.prove()).leftOut.size).toBeGreaterThan(0); else await expect(h.prove()).rejects.toMatchObject({ reason: 'state-not-ready', removed: gone });
  });
  it('this device\'s own removal that no batch covers yet holds nothing up: the new device sees it as well', async () => {
    const h = await harness({ family(s) { settings(s, 'mumPhone', []); s.removeByDevice('mumPhone', 'samPhone', '0'); } }); expect(removalNamedDevices(h.snapshot.ledger).has(h.s.fx.devices.samPhone.pubkey)).toBe(true); expect((await h.prove()).unproved).toEqual([]);
  });
  it('refuses where the new device would take a device for live that is bound to nobody here: the one that bound it was removed, which only this device has heard of', async () => {
    const tablet = newDeviceKey(insecureSeededRng('second tablet')), next = newDeviceKey(insecureSeededRng('next of sam')), device = (key: DeviceKey, label: string) => ({ type: 'device', item: deviceItemId(key.pubkey), op: 'create', set: { device: key.pubkey, label, platform: 'web' } } as const);
    const h = await harness({ extra: { tablet: { key: tablet, owner: 'mum' } }, family(s) { const v = s.fx.vaults.mum, fp = rootFingerprint(v.root); s.fact('mumPhone', 'mum', 'family', device(tablet, 'Tablet')); s.batch('mumPhone'); s.fact(tablet, 'sam', 'own', device(next, 'Next')); s.batch(tablet);
      // Named in the settings, so that the tablet itself is no reason.
      s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: v.vaultId, op: 'create', set: { vault: v.vaultId, roots: { [fp]: { current: true, n: 1 } }, tiers: { [v.tiers.family!]: { name: 'family', members: [v.owner], epochs: [{ id: epochId(1, v.root), root_fp: fp }, { id: epochId(2, v.root), root_fp: fp, removed: [tablet.pubkey] }] } } } }); } });
    expect(h.snapshot.ledger.devices.get(next.pubkey)?.person).toBe(h.s.fx.people.sam.pubkey); expect((await h.prove()).unproved).toEqual([]);
    await h.core.keepRemovals([{ event: h.s.fx.signAs('mum', { kind: 4469, created_at: 1_700_000_000, tags: [['p', tablet.pubkey], ['cut', '0'], ['app', 'fathom']], content: '' }), from: h.s.fx.devices.dadPhone.pubkey }]);
    const after = h.core.snapshot()!; expect(removedHere(after.ledger, tablet.pubkey)).toBe(true); expect(after.ledger.devices.has(next.pubkey)).toBe(false);
    const refused = await h.prove(undefined, false, after).then(() => null, (e: { reason: string; removed?: string }) => e); expect(refused).toMatchObject({ reason: 'state-not-ready' }); expect(refused!.removed).toBeUndefined();
  });
  it('a device that an unfinished removal here says stays removed: no code', async () => {
    const h = await harness({ family(s) { settings(s, 'mumPhone', []); } }), gone = h.s.fx.devices.samPhone.pubkey; h.core.holdBack([gone]);
    await expect(h.prove(undefined, false, { ...h.snapshot, ledger: { ...h.snapshot.ledger, heldBack: new Set([gone]) } as never })).rejects.toMatchObject({ reason: 'state-not-ready', removed: gone });
  });
  it.each([true, false])('a removal only the other parent\'s device signed: goes on only where the settings that hold name the device (%s)', async named => {
    const h = await harness({ family(s) { s.batch('dadPhone'); s.removeByDevice('dadPhone', 'samPhone', '0'); s.batch('dadPhone'); settings(s, 'mumPhone', named ? [s.fx.devices.samPhone.pubkey] : []); } });
    expect(h.snapshot.ledger.devices.get(h.s.fx.devices.samPhone.pubkey)?.cuts.map(cut => cut.by)).toEqual(['device']);
    if (named) expect((await h.prove()).leftOut.size).toBe(1); else await expect(h.prove()).rejects.toMatchObject({ reason: 'state-not-ready' });
  });
});
