import { IDBFactory } from 'fake-indexeddb';
import * as nip44 from 'nostr-tools/nip44';
import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { openIdbStore } from '../../platform/idb/idb-store';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { KEPT_REMOVALS_NAME } from '../bindings/kept-removals';
import { fromHex, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { epochBringersName } from '../keys/epoch-bringers';
import { rootKeyName, storeEpochKey } from '../keys/keyring';
import { openFact, sealFact } from '../events/seal';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { deviceItemId } from '../facts/fields';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store, type StoreTestHooks } from '../store/store';

const NOW = 1800000000, cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey, v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });
async function harness(person: 'mum' | 'dad' = 'dad', idb = false, rotateDad = false) {
  const s = scenario(), oldDadRoot = s.fx.vaults.dad.root;
  if (rotateDad) s.fx.vaults.dad.root = 'ab'.repeat(32);
  s.standardFamily();
  const records = [...s.fx.recordEvents];
  if (rotateDad) {
    const before = JSON.parse(s.fx.recordEvent.content);
    records.push(s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...before, version: 3,
      vaults: before.vaults.map((entry: { vault_id: string }) => entry.vault_id === s.fx.vaults.dad.vaultId ? { ...entry, root_fp: rootFingerprint(s.fx.vaults.dad.root), root_n: 2 } : entry) }) }));
  }
  const entry = s.fact('mumPhone', 'mum', 'family', { type: 'entry', item: '78'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'parked until explicit delivery' } });
  const keys = memoryKeyStore(), locks = inProcessLocks(), vault = s.fx.vaults[person], device = s.fx.devices[person === 'mum' ? 'mumPhone' : 'dadPhone'], hooks: StoreTestHooks = {};
  const store = idb ? await openIdbStore({ factory: new IDBFactory(), devicePubkey: device.pubkey, hooks }) : memoryStore(hooks); stores.push(store);
  await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const deps = { store, keyStore: keys, device, person: s.fx.people[person].pubkey, signer: null, locks, clock: fixedClock(NOW), rng: insecureSeededRng('actual-epoch-' + person), outboxEndpoints: browserEndpointCodec,
    pause: async () => {}, closeWaitMs: 0 };
  const f = await openFathom(deps); cores.push(f);
  const head = () => f.snapshot()!.ledger.record.eventId;
  const wrap = (numbers = [1], nonce = 'default', options: { sender?: 'mumPhone' | 'dadPhone'; body?: unknown } = {}) => {
    const source = s.fx.devices[options.sender ?? 'mumPhone'], target = s.fx.devices.dadPhone, v = s.fx.vaults.mum, tier = v.tiers.family!, rng = insecureSeededRng('actual-epoch-envelope-' + nonce), ephemeral = newDeviceKey(rng);
    const binding = f.snapshot()!.ledger.devices.get(target.pubkey)!.bindingFactId, key = nip44.getConversationKey(source.secretKey, target.pubkey), outerKey = nip44.getConversationKey(ephemeral.secretKey, target.pubkey);
    try {
      const epochs = Object.fromEntries(numbers.map(n => { const epoch = epochId(n, v.root), bytes = tierKey(v.root, epoch, tier); try { return [epoch, toHex(bytes)]; } finally { bytes.fill(0); } }));
      const inner = signDeterministic({ kind: 4462, created_at: NOW, tags: [['p', target.pubkey], ['e', binding]], content: nip44.encrypt(JSON.stringify(options.body ?? { v: 1, type: 'epochs', vault: v.vaultId, tiers: { [tier]: epochs } }), key, rng.bytes(32)) }, source.secretKey);
      const seal = signDeterministic({ kind: 13, created_at: NOW, tags: [], content: nip44.encrypt(wireJson(inner), key, rng.bytes(32)) }, source.secretKey);
      return wireJson(signDeterministic({ kind: 1059, created_at: NOW, tags: [['p', target.pubkey]], content: nip44.encrypt(wireJson(seal), outerKey, rng.bytes(32)) }, ephemeral.secretKey));
    } finally { key.fill(0); outerKey.fill(0); ephemeral.secretKey.fill(0); }
  };
  const accept = (wire = wrap(), signal?: AbortSignal) => f.acceptDeviceEpochEnvelope(wire, { expectedRecord: head(), ...(signal ? { signal } : {}) });
  const tier = s.fx.vaults.mum.tiers.family!, epoch = epochId(1, s.fx.vaults.mum.root), capsuleName = `epoch-set:${tier}`;
  return { s, f, store, keys, locks, deps, hooks, entry, head, wrap, accept, tier, epoch, capsuleName, oldDadRoot };
}

describe('actual explicit adult family epoch reception', () => {
  it('retires the public setup QR before an accepted key-access revision waits for actual refold', async () => {
    const h = await harness();
    // The mum vault's root stays out: the epochs offered must be new knowledge, since a replay changes no key access.
    for (const [who, vault] of Object.entries(h.s.fx.vaults)) if (who !== 'mum') await h.keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
    await h.f.refreshKeys(); const issued = await h.f.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    const before = h.f.keyAccessRevision, snapshot = h.f.snapshot(), read = h.store.readAll.bind(h.store), entered = gate<void>(), release = gate<void>();
    vi.spyOn(h.store, 'readAll').mockImplementation(async () => {
      if (h.f.keyAccessRevision !== before) { entered.resolve(); await release.promise; } return read();
    });
    const pending = h.accept(h.wrap([1, 2], 'setup-idle-revision'));
    try {
      await entered.promise; expect(h.f.keyAccessRevision).not.toBe(before); expect(h.f.snapshot()).toBe(snapshot);
      expect(issued.signal.aborted).toBe(true);
    } finally { release.resolve(); await pending; }
    expect(await pending).toMatchObject({ kind: 'accepted', refold: 'ready' });
  });

  it.each(['absent', 'root', 'raw'] as const)('checks historical first-epoch knowledge named only by an accepted owner config (%s)', async historical => {
    const h = await harness(), dad = h.s.fx.vaults.dad, oldRoot = 'cd'.repeat(32), oldFp = rootFingerprint(oldRoot), oldEpoch = epochId(1, oldRoot), oldTier = dad.tiers.family!;
    const config = h.s.fact('dadPhone', 'dad', 'private', { type: 'vault.config', item: '96'.repeat(16), op: 'create', set: {
      vault: dad.vaultId, roots: { [oldFp]: { created: '1' } }, tiers: { [oldTier]: { name: 'family', epochs: [] } } } });
    await h.f.receive([config]); expect(h.f.snapshot()!.ledger.status.get(config.id)?.kind).toBe('accepted');
    const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor);
    if (!opened.ok) throw Error('fixture config-only identity removal must decrypt');
    const key = tierKey(oldRoot, oldEpoch, oldTier); let removal: VerifiedEvent;
    try {
      removal = sealFact({ key: h.s.fx.devices.dadPhone, tierId: oldTier, epochId: oldEpoch, tierKey: key, content: opened.fact.content,
        counter: readFactTags(original)!.counter, createdAt: NOW, rng: insecureSeededRng('config-only-first-epoch-cut') });
      if (historical === 'raw') await h.keys.put(`epoch:${oldTier}:${oldEpoch}`, key);
    } finally { key.fill(0); }
    if (historical === 'root') await h.keys.put(rootKeyName(dad.vaultId, oldFp), fromHex(oldRoot, 32));
    await h.store.commit({ events: { put: [row(removal)] } });
    const put = vi.spyOn(h.keys, 'put');
    expect(await h.accept()).toEqual(historical === 'absent' ? { kind: 'accepted', added: 1, refold: 'ready' } : { kind: 'held', reason: 'missing-proof' });
    if (historical !== 'absent') { expect(put.mock.calls.map(([name]) => name).sort()).toEqual([epochBringersName(h.tier), KEPT_REMOVALS_NAME].sort()); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(false); }
  });

  it.each(['root', 'raw'] as const)('owns a blocked config-named historical %s read through bounded close and cross-facade opening', async historical => {
    const h = await harness(), dad = h.s.fx.vaults.dad, oldRoot = 'cd'.repeat(32), oldFp = rootFingerprint(oldRoot), oldEpoch = epochId(1, oldRoot), oldTier = dad.tiers.family!;
    const config = h.s.fact('dadPhone', 'dad', 'private', { type: 'vault.config', item: '97'.repeat(16), op: 'create', set: {
      vault: dad.vaultId, roots: { [oldFp]: {} }, tiers: {} } });
    await h.f.receive([config]); expect(h.f.snapshot()!.ledger.status.get(config.id)?.kind).toBe('accepted');
    const name = historical === 'root' ? rootKeyName(dad.vaultId, oldFp) : `epoch:${oldTier}:${oldEpoch}`;
    const bytes = historical === 'root' ? fromHex(oldRoot, 32) : tierKey(oldRoot, oldEpoch, oldTier);
    await h.keys.put(name, bytes); bytes.fill(0);
    const get = h.keys.get.bind(h.keys), entered = gate<void>(), release = gate<void>(); let returned: Uint8Array | null = null;
    h.keys.get = async key => { const value = await get(key); if (key === name) { returned = value; entered.resolve(); await release.promise; } return value; };
    const accepting = h.accept(); await entered.promise; await h.f.close();
    const lookup = vi.spyOn(h.keys, 'get'); let opened = false;
    const reopening = openFathom(h.deps).then(core => { cores.push(core); opened = true; return core; });
    try {
      expect((returned as Uint8Array | null)?.some(byte => byte !== 0)).toBe(true);
      await setImmediate(); await setImmediate(); expect(opened).toBe(false); expect(lookup).not.toHaveBeenCalled();
      expect(await h.f.acceptDeviceEpochEnvelope('', { get expectedRecord(): string { throw Error('busy before getters'); } })).toEqual({ kind: 'refused', reason: 'busy' });
    } finally { release.resolve(); }
    expect(await accepting).toEqual({ kind: 'refused', reason: 'closed' }); expect((returned as Uint8Array | null)?.every(byte => byte === 0)).toBe(true);
    const reopened = await reopening; expect(reopened.canReadEpoch(h.tier, h.epoch)).toBe(false);
  });

  it.each(['absent', 'root', 'root-next', 'raw'] as const)('checks authenticated historical record knowledge before accepting a source (%s)', async historical => {
    const h = await harness('dad', false, true), dad = h.s.fx.vaults.dad, oldEpoch = epochId(historical === 'root-next' ? 2 : 1, h.oldDadRoot), oldTier = dad.tiers.family!;
    expect(h.f.snapshot()!.ledger.devices.get(h.s.fx.devices.dadPhone.pubkey)?.person).toBe(h.s.fx.people.dad.pubkey);
    expect(h.f.canReadEpoch(oldTier, oldEpoch)).toBe(false);
    const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor);
    if (!opened.ok) throw Error('fixture identity removal must decrypt');
    const key = tierKey(h.oldDadRoot, oldEpoch, oldTier);
    let removal: VerifiedEvent;
    try {
      removal = sealFact({ key: h.s.fx.devices.dadPhone, tierId: oldTier, epochId: oldEpoch, tierKey: key, content: opened.fact.content,
        counter: readFactTags(original)!.counter, createdAt: NOW, rng: insecureSeededRng('historical-record-cut') });
      if (historical === 'raw') await h.keys.put(`epoch:${oldTier}:${oldEpoch}`, key);
    } finally { key.fill(0); }
    if (historical === 'root' || historical === 'root-next') await h.keys.put(rootKeyName(dad.vaultId, rootFingerprint(h.oldDadRoot)), fromHex(h.oldDadRoot, 32));
    await h.store.commit({ events: { put: [row(removal)] } });
    const put = vi.spyOn(h.keys, 'put'), wire = h.wrap();
    expect(await h.accept(wire)).toEqual(historical === 'absent' ? { kind: 'accepted', added: 1, refold: 'ready' } : { kind: 'held', reason: 'missing-proof' });
    if (historical !== 'absent') {
      expect(put.mock.calls.map(([name]) => name).sort()).toEqual([epochBringersName(h.tier), KEPT_REMOVALS_NAME].sort()); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(false);
      expect((await h.store.events()).some(event => event.id === JSON.parse(wire).id)).toBe(true);
    }
  });

  it('owns a blocked historical root read through bounded close and keeps a second facade behind the actual writer callback', async () => {
    const h = await harness('dad', false, true), dad = h.s.fx.vaults.dad, name = rootKeyName(dad.vaultId, rootFingerprint(h.oldDadRoot));
    await h.keys.put(name, fromHex(h.oldDadRoot, 32));
    const get = h.keys.get.bind(h.keys), entered = gate<void>(), release = gate<void>(); let returned: Uint8Array | null = null;
    h.keys.get = async key => { const value = await get(key); if (key === name) { returned = value; entered.resolve(); await release.promise; } return value; };
    const accepting = h.accept(); await entered.promise; await h.f.close();
    const lookup = vi.spyOn(h.keys, 'get'); let opened = false;
    const reopening = openFathom(h.deps).then(core => { cores.push(core); opened = true; return core; });
    try {
      expect((returned as Uint8Array | null)?.some(byte => byte !== 0)).toBe(true);
      await setImmediate(); await setImmediate(); expect(opened).toBe(false); expect(lookup).not.toHaveBeenCalled();
      expect(await h.f.acceptDeviceEpochEnvelope('', { get expectedRecord(): string { throw Error('busy before getters'); } })).toEqual({ kind: 'refused', reason: 'busy' });
    } finally { release.resolve(); }
    expect(await accepting).toEqual({ kind: 'refused', reason: 'closed' }); expect((returned as Uint8Array | null)?.every(byte => byte === 0)).toBe(true);
    const reopened = await reopening; expect(reopened.canReadEpoch(h.tier, h.epoch)).toBe(false);
  });

  it.each([
    ['record', 'event'], ['recipient', 'event'], ['sender', 'event'], ['outer', 'event'],
    ['record', 'blob'], ['recipient', 'blob'], ['sender', 'blob'], ['outer', 'blob'],
  ] as const)('uses fresh %s %s barrier semantics after a confirmed installation', async (target, type) => {
    const h = await harness(), wire = h.wrap(), put = h.keys.put.bind(h.keys), snapshot = h.f.snapshot()!;
    const ids = { record: h.head(), recipient: snapshot.ledger.devices.get(h.s.fx.devices.dadPhone.pubkey)!.bindingFactId, sender: h.s.events[0]!.id, outer: JSON.parse(wire).id };
    h.keys.put = async (name, bytes) => { await put(name, bytes); if (name === h.capsuleName) await h.store.commit({ deleted: { put: [{ type, id: ids[target], author: null, c: null, l: null, cause: null, at: NOW }] } }); };
    expect(await h.accept(wire)).toEqual({ kind: 'accepted', added: 1, refold: type === 'event' ? 'pending' : 'ready' });
    expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(type === 'blob');
    if (type === 'event') expect(h.f.snapshot()).toBe(snapshot);
    expect(await h.keys.get(h.capsuleName)).not.toBeNull();
  });

  it('keeps an accepted installation pending when actual refold newly opens a signed future record gap', async () => {
    const h = await harness(), original = h.s.fx.recordEvent, head = h.head();
    const future = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW + 4, tags: [], content: JSON.stringify({ ...JSON.parse(original.content), version: 4 }) });
    const carrier = h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record: future } });
    const put = h.keys.put.bind(h.keys);
    h.keys.put = async (name, bytes) => { await put(name, bytes); if (name === h.capsuleName) await h.store.commit({ events: { put: [row(carrier)] } }); };
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'pending' });
    expect(h.head()).toBe(head); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(false); expect(h.f.snapshot()!.ledger.status.get(h.entry.id)?.kind).toBe('parked');
    expect(await h.keys.get(h.capsuleName)).not.toBeNull();
  });

  it('repairs old live-only accepted keys after their protected capsule disappeared', async () => {
    const h = await harness(); expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    await h.keys.delete(h.capsuleName); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(true);
    const put = vi.spyOn(h.keys, 'put'); expect(await h.accept(h.wrap([1], 'live-only-repair'))).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    expect(put.mock.calls.map(([name]) => name)).toEqual([h.capsuleName]);
    await h.f.close(); const reopened = await openFathom(h.deps); cores.push(reopened); expect(reopened.canReadEpoch(h.tier, h.epoch)).toBe(true);
  });
  it.each([false, true])('replays a full capsule plus already durable root-derived input without an unnecessary merge, with conflict=%s', async conflict => {
    const h = await harness(); expect(await h.accept()).toMatchObject({ kind: 'accepted', added: 1 });
    const v = h.s.fx.vaults.mum, original = await h.keys.get(h.capsuleName), capsule = JSON.parse(new TextDecoder().decode(original!)); original!.fill(0);
    for (let n = 2; n <= 256; n++) {
      const epoch = epochId(n, v.root), key = tierKey(v.root, epoch, h.tier);
      try { capsule.epochs[epoch] = toHex(key); } finally { key.fill(0); }
    }
    const raw = utf8(JSON.stringify(capsule)); await h.keys.put(h.capsuleName, raw); await h.keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    if (conflict) await h.keys.put(`epoch:${h.tier}:${epochId(300, v.root)}`, new Uint8Array(32).fill(9));
    const put = vi.spyOn(h.keys, 'put'), wire = h.wrap([1, 300], 'full-capsule-' + conflict);
    expect(await h.accept(wire)).toEqual(conflict ? { kind: 'refused', reason: 'key-conflict' } : { kind: 'accepted', added: 0, refold: 'ready' });
    // Who brought the keys is stored beside them (04 §5); the set itself isn't written again.
    expect(put.mock.calls.map(([name]) => name)).toEqual(conflict ? [] : [epochBringersName(h.tier)]); expect(await h.keys.get(h.capsuleName)).toEqual(raw); raw.fill(0);
    expect((await h.store.events()).some(event => event.id === JSON.parse(wire).id)).toBe(false);
  });

  it('checks a freshly saved removal epoch before replay even when failed refold left the living facade unaware', async () => {
    const h = await harness(), get = h.keys.get.bind(h.keys), put = h.keys.put.bind(h.keys); let fail = false;
    h.keys.put = async (name, bytes) => { await put(name, bytes); if (name === h.capsuleName) fail = true; };
    h.keys.get = async name => { if (fail && name.startsWith('root:')) throw Error('refold unavailable'); return get(name); };
    expect(await h.accept(h.wrap([1, 2], 'accepted-two'))).toEqual({ kind: 'accepted', added: 2, refold: 'pending' }); fail = false;
    const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor);
    if (!opened.ok) throw Error('fixture removal must decrypt');
    const v = h.s.fx.vaults.mum, epoch = epochId(2, v.root), key = tierKey(v.root, epoch, h.tier);
    let removal: VerifiedEvent;
    try { removal = sealFact({ key: h.s.fx.devices.dadPhone, tierId: h.tier, epochId: epoch, tierKey: key, content: opened.fact.content,
      counter: readFactTags(original)!.counter, createdAt: NOW, rng: insecureSeededRng('actual-fresh-removal') }); } finally { key.fill(0); }
    await h.store.commit({ events: { put: [row(removal)] } }); const writes = vi.spyOn(h.keys, 'put'), wire = h.wrap([1], 'omit-removal-epoch');
    expect(h.f.canReadEpoch(h.tier, epoch)).toBe(false);
    expect(await h.accept(wire)).toEqual({ kind: 'held', reason: 'missing-proof' }); expect(writes.mock.calls.map(([name]) => name).sort()).toEqual([epochBringersName(h.tier), KEPT_REMOVALS_NAME].sort());
    expect((await h.store.events()).some(event => event.id === JSON.parse(wire).id)).toBe(true);
  });
  it('repairs a non-first unindexed prefix into durable discoverability with one complete capsule', async () => {
    const h = await harness(), v = h.s.fx.vaults.mum, second = epochId(2, v.root), bytes = tierKey(v.root, second, h.tier);
    await storeEpochKey(h.keys, h.tier, h.epoch, tierKey(v.root, h.epoch, h.tier));
    try { await h.keys.put(`epoch:${h.tier}:${second}`, bytes); } finally { bytes.fill(0); }
    const put = vi.spyOn(h.keys, 'put'); expect(await h.accept(h.wrap([1, 2], 'prefix-repair'))).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(h.tier), h.capsuleName]);
    await h.f.close(); const reopened = await openFathom(h.deps); cores.push(reopened); expect(reopened.canReadEpoch(h.tier, second)).toBe(true);
  });

  it.each(['malformed', 'newer', 'context', 'legacy-conflict'] as const)('classifies fresh protected capsule failure without overwriting it (%s)', async fault => {
    const h = await harness(); expect(await h.accept()).toMatchObject({ kind: 'accepted', added: 1 });
    const original = await h.keys.get(h.capsuleName), capsule = JSON.parse(new TextDecoder().decode(original!)); original!.fill(0);
    if (fault === 'newer') capsule.v = 2;
    if (fault === 'context') capsule.recipientPerson = h.s.fx.people.mum.pubkey;
    const raw = utf8(fault === 'malformed' ? 'broken capsule' : JSON.stringify(capsule)); await h.keys.put(h.capsuleName, raw);
    if (fault === 'legacy-conflict') await h.keys.put(`epoch:${h.tier}:${h.epoch}`, new Uint8Array(32).fill(9));
    const put = vi.spyOn(h.keys, 'put');
    expect(await h.accept(h.wrap([1], 'invalid-capsule-' + fault))).toEqual({ kind: 'refused', reason: fault === 'legacy-conflict' ? 'key-conflict' : 'invalid-local-state' });
    expect(put).not.toHaveBeenCalled(); expect(await h.keys.get(h.capsuleName)).toEqual(raw); raw.fill(0);
  });

  it('closes two adult cores with separate own roots, actual binding proof and no outgoing authority', async () => {
    const source = await harness('mum'), target = await harness();
    expect(source.f.snapshot()!.ledger.status.get(source.s.events[0]!.id)?.kind).toBe('accepted');
    expect(source.f.canReadEpoch(source.s.fx.vaults.dad.tiers.private!, epochId(1, source.s.fx.vaults.dad.root))).toBe(false);
    expect(target.f.canReadEpoch(target.tier, target.epoch)).toBe(false); expect(target.f.snapshot()!.ledger.status.get(target.entry.id)?.kind).toBe('parked');
    const before = { counter: await target.store.meta(META.counter), outbox: await target.store.outbox() }, revision = target.f.keyAccessRevision;
    const finite = await target.f.openFiniteFactReceive({}); expect(finite.kind).toBe('ready'); let observed = false;
    target.f.subscribe(() => { observed = finite.kind === 'ready' && finite.operation.signal.aborted && target.f.keyAccessRevision !== revision && target.f.canReadEpoch(target.tier, target.epoch); });
    const put = vi.spyOn(target.keys, 'put'); expect(await target.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    expect(observed).toBe(true); expect(target.f.snapshot()!.ledger.status.get(target.entry.id)?.kind).toBe('accepted');
    expect({ counter: await target.store.meta(META.counter), outbox: await target.store.outbox() }).toEqual(before);
    expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(target.tier), target.capsuleName]);
    const raw = await target.keys.get(target.capsuleName), capsule = JSON.parse(new TextDecoder().decode(raw!)); raw!.fill(0);
    expect(capsule.receipt).toMatchObject({ record: target.head(), sender: source.s.fx.devices.mumPhone.pubkey, senderBinding: source.s.events[0]!.id });
    expect(await target.store.meta(target.capsuleName)).toBeNull(); expect(target.f.canReadEpoch(target.s.fx.vaults.mum.tiers.private!, target.epoch)).toBe(false);
  });
  it('replays fresh wrappers without new ciphertext/capsule writes and retains the historical receipt', async () => {
    const h = await harness(); expect(await h.accept()).toMatchObject({ kind: 'accepted', added: 1 });
    const prior = await h.keys.get(h.capsuleName), fresh = h.wrap([1], 'fresh-replay'), id = JSON.parse(fresh).id;
    const put = vi.spyOn(h.keys, 'put'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.accept(fresh)).toEqual({ kind: 'accepted', added: 0, refold: 'ready' }); expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(await h.keys.get(h.capsuleName)).toEqual(prior); expect((await h.store.events()).some(event => event.id === id)).toBe(false); prior!.fill(0);
  });
  it('bumps the key-access revision for new epochs only: a replayed envelope leaves it unchanged (the live lane must not restart on it)', async () => {
    const h = await harness(), before = h.f.keyAccessRevision;
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
    const after = h.f.keyAccessRevision; expect(after).not.toBe(before);
    expect(await h.accept(h.wrap([1], 'replay-revision'))).toEqual({ kind: 'accepted', added: 0, refold: 'ready' });
    expect(h.f.keyAccessRevision).toBe(after);
    expect(await h.accept(h.wrap([1, 2], 'new-epoch-revision'))).toMatchObject({ kind: 'accepted', added: 1 });
    expect(h.f.keyAccessRevision).not.toBe(after);
  });
  it('refuses every delivery once this device is signer-only, before any key is compared or stored, even one it took before (02 §3)', async () => {
    const h = await harness(); expect(await h.accept()).toMatchObject({ kind: 'accepted', added: 1 });
    const marked = await h.f.save({ vaultOwner: h.s.fx.people.dad.pubkey, tierName: 'family', content: { type: 'device', item: deviceItemId(h.s.fx.devices.dadPhone.pubkey), op: 'edit', set: { signer_only: true } } });
    expect(marked.ok).toBe(true);
    // The conversion deleted the capsule: an old delivery offered again would otherwise count as new keys.
    await h.keys.delete(h.capsuleName);
    const put = vi.spyOn(h.keys, 'put'), commit = vi.spyOn(h.store, 'commit');
    expect(await h.accept(h.wrap([1], 'after-signer-only'))).toEqual({ kind: 'refused', reason: 'signer-only' });
    expect(await h.accept(h.wrap([1, 2], 'new-after-signer-only'))).toEqual({ kind: 'refused', reason: 'signer-only' });
    expect(put).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
    expect(await h.keys.get(h.capsuleName)).toBeNull();
    expect(h.f.canReadEpoch(h.tier, epochId(2, h.s.fx.vaults.mum.root))).toBe(false);
  });
  it('repairs the same living facade after durable capsule success and a failed refold', async () => {
    const h = await harness(), get = h.keys.get.bind(h.keys), put = h.keys.put.bind(h.keys); let failedRefold = false, writes = 0; let input: Uint8Array | null = null;
    h.keys.put = async (name, bytes) => { await put(name, bytes); if (name === h.capsuleName) { failedRefold = true; writes++; input = bytes; } };
    h.keys.get = async name => { if (failedRefold && name.startsWith('root:')) throw Error('refold unavailable'); return get(name); };
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'pending' }); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(false);
    expect((input as Uint8Array | null)?.every(byte => byte === 0)).toBe(true); failedRefold = false;
    const fresh = h.wrap([1], 'repair'); expect(await h.accept(fresh)).toEqual({ kind: 'accepted', added: 0, refold: 'ready' }); expect(writes).toBe(1); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(true);
    expect((await h.store.events()).some(event => event.id === JSON.parse(fresh).id)).toBe(false);
  });
  it.each(['before', 'after', 'unexpected', 'unreadable', 'malformed'] as const)('classifies actual rejected protected put effects (%s)', async effect => {
    const h = await harness(), get = h.keys.get.bind(h.keys), put = h.keys.put.bind(h.keys); let rejected = false, writes = 0;
    h.keys.put = async (name, bytes) => {
      if (name !== h.capsuleName) return put(name, bytes);
      writes++; if (effect === 'after' || effect === 'unreadable') await put(name, bytes);
      if (effect === 'unexpected') await put(name, utf8('unexpected protected value'));
      rejected = true; throw Error('actual rejected put');
    };
    h.keys.get = async name => { if (rejected && effect === 'unreadable' && name === h.capsuleName) throw Error('readback unavailable'); if (rejected && effect === 'malformed' && name === h.capsuleName) return {} as Uint8Array; return get(name); };
    const result = await h.accept(); expect(writes).toBe(1);
    expect(result).toEqual(effect === 'after' ? { kind: 'accepted', added: 1, refold: 'ready' } : effect === 'before' ? { kind: 'refused', reason: 'storage-error' } : { kind: 'uncertain', reason: 'installation' });
    expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(effect === 'after');
  });
  it.each(['wrong-sender', 'barred', 'key-conflict', 'bad-index', 'row-bound'] as const)('preserves the actual typed refusal after physical cleanup (%s)', async fault => {
    const h = await harness(); let wire = h.wrap();
    const reasons = { 'wrong-sender': 'sender-not-bound', barred: 'barred', 'key-conflict': 'key-conflict', 'bad-index': 'invalid-local-state', 'row-bound': 'store-too-large' };
    if (fault === 'wrong-sender') wire = h.wrap([1], 'wrong-sender', { sender: 'dadPhone' });
    if (fault === 'barred') await h.store.commit({ deleted: { put: [{ type: 'event', id: JSON.parse(wire).id, author: null, c: null, l: null, cause: null, at: NOW }] } });
    // Against a key this device works out from a root it holds; one that was only delivered is held instead (epoch-give-way.test.ts).
    if (fault === 'key-conflict') { const v = h.s.fx.vaults.mum; wire = h.wrap([1, 2]); await h.keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32)); await h.keys.put(`epoch:${h.tier}:${epochId(2, v.root)}`, new Uint8Array(32).fill(9)); }
    if (fault === 'bad-index') await h.keys.put(`epochs:${h.tier}`, utf8('malformed index'));
    if (fault === 'row-bound') { const read = h.store.readAll.bind(h.store); h.store.readAll = async () => ({ ...await read(), events: Array(16385).fill(row(h.s.fx.recordEvent)) }); }
    const put = vi.spyOn(h.keys, 'put'); expect(await h.accept(wire)).toEqual({ kind: 'refused', reason: reasons[fault] }); expect(put).not.toHaveBeenCalled();
  });
  it.each(['close', 'refresh'] as const)('downgrades ready after caller signal-detach reentry (%s)', async action => {
    const h = await harness(); let reentered: Promise<void> | null = null;
    const remove = vi.fn(() => { reentered = action === 'close' ? h.f.close() : h.f.refreshKeys(); void reentered.catch(() => {}); });
    const signal = { aborted: false, addEventListener: vi.fn(), removeEventListener: remove } as unknown as AbortSignal;
    expect(await h.accept(h.wrap(), signal)).toEqual({ kind: 'accepted', added: 1, refold: 'pending' }); expect(remove).toHaveBeenCalledTimes(1); await reentered;
  });
  it.each(['put', 'readback'] as const)('keeps actual %s ownership and a second facade behind the same writer lock after bounded close', async phase => {
    const h = await harness(), rawPut = h.keys.put.bind(h.keys), rawGet = h.keys.get.bind(h.keys), entered = gate<void>(), release = gate<void>();
    let failed = false, blockedReadback = false, providerInput: Uint8Array | null = null, readback: Uint8Array | null = null;
    h.keys.put = async (name, bytes) => {
      if (name !== h.capsuleName) return rawPut(name, bytes);
      providerInput = bytes;
      if (phase === 'put') { entered.resolve(); await release.promise; await rawPut(name, bytes); }
      else { await rawPut(name, bytes); failed = true; throw Error('after-effect rejection'); }
    };
    h.keys.get = async name => {
      if (phase === 'readback' && failed && !blockedReadback && name === h.capsuleName) { blockedReadback = true; readback = await rawGet(name); entered.resolve(); await release.promise; return readback; }
      return rawGet(name);
    };
    const accepting = h.accept(); await entered.promise;
    expect(providerInput).not.toBeNull(); await h.f.close();
    expect((providerInput as Uint8Array | null)?.some(byte => byte !== 0)).toBe(true);
    const lookup = vi.spyOn(h.keys, 'get'); let opened = false;
    const reopening = openFathom(h.deps).then(core => { cores.push(core); opened = true; return core; });
    try {
      await setImmediate(); await setImmediate(); expect(opened).toBe(false); expect(lookup).not.toHaveBeenCalled();
      const options = { get expectedRecord(): string { throw Error('busy must precede getters'); } };
      expect(await h.f.acceptDeviceEpochEnvelope('', options)).toEqual({ kind: 'refused', reason: 'busy' });
    } finally { release.resolve(); }
    expect(await accepting).toEqual({ kind: 'accepted', added: 1, refold: 'pending' });
    expect((providerInput as Uint8Array | null)?.every(byte => byte === 0)).toBe(true);
    if (phase === 'readback') expect((readback as Uint8Array | null)?.every(byte => byte === 0)).toBe(true);
    failed = false; const reopened = await reopening; expect(reopened.canReadEpoch(h.tier, h.epoch)).toBe(true); expect(reopened.snapshot()!.ledger.status.get(h.entry.id)?.kind).toBe('accepted');
  });
  it('holds a missing identity batch, retains only ciphertext, and retries when that actual proof arrives', async () => {
    const h = await harness(), batch = h.s.events[1]!, wire = h.wrap();
    await h.store.commit({ events: { del: [batch.id] }, parked: { del: [batch.id] } }); const put = vi.spyOn(h.keys, 'put');
    expect(await h.accept(wire)).toEqual({ kind: 'held', reason: 'missing-proof' }); expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(h.tier)]);
    expect((await h.store.events()).find(event => event.id === JSON.parse(wire).id)).toMatchObject({ wire, authored: false });
    expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(false); await h.store.commit({ events: { put: [row(batch)] } });
    expect(await h.accept(wire)).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
  });
  it.each(['for nobody', 'for someone else'])('holds a delivery from a bound, live device the record lists %s, keeps it, and takes it in once the record lists it (04 §5)', async where => {
    const h = await harness(), { mum, dad } = h.s.fx.people, original = JSON.parse(h.s.fx.recordEvent.content), phone = h.s.fx.devices.mumPhone.pubkey, wire = h.wrap();
    const version = (n: number, devices: Record<string, string[]>) => h.s.fx.signAs('mum', { kind: 4464, created_at: NOW + n, tags: [], content: JSON.stringify({ ...original, version: n, devices }) });
    const without = { ...original.devices, [mum.pubkey]: original.devices[mum.pubkey].filter((device: string) => device !== phone) };
    if (where === 'for someone else') without[dad.pubkey] = [...without[dad.pubkey], phone];
    const open = async (records: readonly VerifiedEvent[]) => {
      await cores.splice(cores.indexOf(h.f), 1)[0]?.close(); const store = memoryStore(); stores.push(store); const keys = memoryKeyStore(), v = h.s.fx.vaults.dad;
      await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
      await store.commit({ events: { put: h.s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: mum.pubkey, [META.familyId]: h.s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
      const f = await openFathom({ ...h.deps, store, keyStore: keys }); cores.push(f); return { f, store, keys };
    };
    const first = [...h.s.fx.recordEvents, version(3, without)], at = await open(first), put = vi.spyOn(at.keys, 'put');
    expect(at.f.snapshot()!.ledger.record.devices[mum.pubkey]).not.toContain(phone);
    expect(await at.f.acceptDeviceEpochEnvelope(wire, { expectedRecord: at.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'held', reason: 'missing-proof' });
    expect(put.mock.calls.map(([name]) => name)).toEqual(where === 'for nobody' ? [] : [epochBringersName(h.tier)]); expect(at.f.canReadEpoch(h.tier, h.epoch)).toBe(false);
    expect((await at.store.events()).find(event => event.id === JSON.parse(wire).id)).toMatchObject({ wire, authored: false });
    // Held as well when it carries another key than the one held here, not refused: nothing in it is compared before the record lists its sender.
    if (where === 'for nobody') {
      const other = await open(first); await other.keys.put(`epoch:${h.tier}:${h.epoch}`, new Uint8Array(32).fill(9));
      expect(await other.f.acceptDeviceEpochEnvelope(wire, { expectedRecord: other.f.snapshot()!.ledger.record.eventId })).toEqual({ kind: 'held', reason: 'missing-proof' });
      expect((await other.store.events()).some(event => event.id === JSON.parse(wire).id)).toBe(true);
    }
    const next = await open([...first, version(4, original.devices)]);
    expect(await next.f.acceptDeviceEpochEnvelope(wire, { expectedRecord: next.f.snapshot()!.ledger.record.eventId })).toMatchObject({ kind: 'accepted', added: 1 });
  });
  it('requires a delivered proof epoch even where the live baseline already proves the sender', async () => {
    const h = await harness(); expect(await h.accept()).toMatchObject({ kind: 'accepted', added: 1 }); const put = vi.spyOn(h.keys, 'put');
    expect(await h.accept(h.wrap([2], 'unused-proof'))).toEqual({ kind: 'held', reason: 'missing-proof' }); expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(h.tier)]);
    expect(h.f.canReadEpoch(h.tier, epochId(2, h.s.fx.vaults.mum.root))).toBe(false);
    expect(await h.accept(h.wrap([1, 2], 'proof-plus-future'))).toEqual({ kind: 'accepted', added: 1, refold: 'ready' });
  });
  it('lays by, without its keys, what a source sent whose identity removal is found in the complete held candidate trial (04 §5)', async () => {
    const h = await harness(), removal = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'); await h.store.commit({ events: { put: [row(removal)] } });
    const put = vi.spyOn(h.keys, 'put'), wire = h.wrap(); expect(await h.accept(wire)).toEqual({ kind: 'held', reason: 'missing-proof' }); expect(put.mock.calls.map(([name]) => name).sort()).toEqual([epochBringersName(h.tier), KEPT_REMOVALS_NAME].sort());
    expect((await h.store.events()).some(event => event.id === JSON.parse(wire).id)).toBe(true);
  });
  it('holds signed newly revealed record knowledge without installing or adopting its authority', async () => {
    const h = await harness(), original = h.s.fx.recordEvent, next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW + 3, tags: [], content: JSON.stringify({ ...JSON.parse(original.content), version: 3 }) });
    const carrier = h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record: next } }); await h.store.commit({ events: { put: [row(carrier)] } });
    const put = vi.spyOn(h.keys, 'put'), head = h.head(); expect(await h.accept()).toEqual({ kind: 'held', reason: 'missing-record' }); expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(h.tier)]); expect(h.head()).toBe(head); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(false);
  });
  it.each(['indexed', 'root'] as const)('replays already accepted %s material without minting a capsule', async source => {
    const h = await harness(), v = h.s.fx.vaults.mum;
    if (source === 'root') await h.keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
    else await storeEpochKey(h.keys, h.tier, h.epoch, tierKey(v.root, h.epoch, h.tier));
    const wire = h.wrap(), put = vi.spyOn(h.keys, 'put'); expect(await h.accept(wire)).toEqual({ kind: 'accepted', added: 0, refold: 'ready' }); expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(h.tier)]);
    expect(await h.keys.get(h.capsuleName)).toBeNull(); expect((await h.store.events()).some(event => event.id === JSON.parse(wire).id)).toBe(false);
  });
  it('preserves a durable protected capsule across an actual IndexedDB refold abort and same-facade retry/cold reopen', async () => {
    const h = await harness('dad', true), put = vi.spyOn(h.keys, 'put'); let fail = true;
    h.hooks.beforeComplete = write => { if (fail && write.events?.put?.some(event => event.id === h.entry.id)) throw Error('actual data transaction abort'); };
    expect(await h.accept()).toEqual({ kind: 'accepted', added: 1, refold: 'pending' }); expect(h.f.canReadEpoch(h.tier, h.epoch)).toBe(false);
    expect(h.f.snapshot()!.ledger.status.get(h.entry.id)?.kind).toBe('parked'); expect(await h.keys.get(h.capsuleName)).not.toBeNull();
    fail = false; expect(await h.accept(h.wrap([1], 'idb-repair'))).toEqual({ kind: 'accepted', added: 0, refold: 'ready' });
    expect(put.mock.calls.map(([name]) => name)).toEqual([epochBringersName(h.tier), h.capsuleName]); expect(h.f.snapshot()!.ledger.status.get(h.entry.id)?.kind).toBe('accepted');
    await h.f.close(); const reopened = await openFathom(h.deps); cores.push(reopened);
    expect(reopened.canReadEpoch(h.tier, h.epoch)).toBe(true); expect(reopened.snapshot()!.ledger.status.get(h.entry.id)?.kind).toBe('accepted');
  });
});
