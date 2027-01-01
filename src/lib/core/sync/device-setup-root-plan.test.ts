import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import type { VerifiedEvent } from '../events/event';
import { openFact, sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { rootKeyName, rootsIndexName } from '../keys/keyring';
import { epochId, rootFingerprint, tierKey } from '../keys/vault';
import { foldedConfigItems, foldedConfigs } from '../keys/vault-configs';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import type { SaveRequest } from '../pipeline/save';
import { openFathom, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, type EventRow, type Store } from '../store/store';
import { captureDeviceSetupRootPlan } from './device-setup-root-plan';

const NOW = 1800000000, OLD = '42'.repeat(32), OLD_FP = rootFingerprint(OLD), ITEM = '82'.repeat(16);
const cores: Fathom[] = [], stores: Store[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.close(); for (const store of stores.splice(0)) await store.close(); });
const row = (event: VerifiedEvent): EventRow => ({ id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
  v: readFactTags(event)?.tierId ?? null, c: readFactTags(event)?.counter ?? null, authored: false, storedAt: NOW });

async function harness(options: { config?: Record<string, unknown> | ((s: ReturnType<typeof scenario>) => Record<string, unknown>); secondConfig?: Record<string, unknown>; noLink?: boolean; ambiguousHistory?: boolean } = {}) {
  const s = scenario({}, options.noLink ? { noLink: [['sam', 'mum']] } : {}), v = s.fx.vaults.mum;
  const config = typeof options.config === 'function' ? options.config(s) : options.config;
  s.standardFamily();
  const historicalReader = newDeviceKey(insecureSeededRng('setup-historical-reader'));
  s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(historicalReader.pubkey), op: 'create', set: {
    device: historicalReader.pubkey, label: 'Existing reader', platform: 'web' } });
  const note = s.fact(historicalReader, 'mum', 'private', { type: 'entry', item: '93'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'historical note' } });
  const opened = openFact(note, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
  const oldEpoch = epochId(1, OLD), oldKey = tierKey(OLD, oldEpoch, v.tiers.private!);
  let oldNote: VerifiedEvent;
  try { oldNote = sealFact({ key: historicalReader, tierId: v.tiers.private!, epochId: oldEpoch, tierKey: oldKey,
    counter: readFactTags(note)!.counter, content: opened.fact.content, createdAt: NOW, rng: insecureSeededRng('setup-old-note') }); }
  finally { oldKey.fill(0); }
  s.events[s.events.indexOf(note)] = oldNote;
  const addConfig = (item: string, fields: Record<string, unknown>) => s.fact('mumPhone', 'mum', 'private', {
    type: 'vault.config', item, op: 'create', set: { vault: v.vaultId, roots: {}, tiers: {}, ...fields } });
  if (config) addConfig(ITEM, config);
  if (options.secondConfig) addConfig('ff'.repeat(16), options.secondConfig);
  const oldContent = JSON.parse(s.fx.recordEvents[0]!.content);
  oldContent.vaults = oldContent.vaults.map((entry: { pubkey: string }) => entry.pubkey === v.owner ? { ...entry, root_fp: OLD_FP } : entry);
  if (options.ambiguousHistory) oldContent.vaults.push(oldContent.vaults.find((entry: { pubkey: string }) => entry.pubkey === v.owner));
  const first = s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify(oldContent) });
  const records = [first, s.fx.recordEvents[1]!], keys = memoryKeyStore(), store = memoryStore(); stores.push(store);
  await keys.put(rootKeyName(v.vaultId, rootFingerprint(v.root)), fromHex(v.root, 32));
  await keys.put(rootKeyName(v.vaultId, OLD_FP), fromHex(OLD, 32));
  const successor = '43'.repeat(32);
  if (config?.roots && Object.hasOwn(config.roots, rootFingerprint(successor))) {
    await keys.put(rootKeyName(v.vaultId, rootFingerprint(successor)), fromHex(successor, 32));
  }
  await keys.put(rootsIndexName(v.vaultId), new TextEncoder().encode(JSON.stringify([rootFingerprint(v.root), OLD_FP])));
  await store.commit({ events: { put: s.events.map(row) }, meta: await sealedMeta(keys, { [META.anchor]: v.owner,
    [META.familyId]: s.fx.familyId, [META.records]: JSON.stringify(records.map(wireJson)) }) });
  const deps = { store, keyStore: keys, locks: inProcessLocks(), device: s.fx.devices.mumPhone, person: v.owner, signer: null,
    clock: fixedClock(NOW), rng: insecureSeededRng('root-plan-session') };
  const core = await openFathom(deps); cores.push(core);
  const plan = () => captureDeviceSetupRootPlan(core.snapshot()!, v.owner, () => {});
  const own = () => plan().find(value => value.vault === v.vaultId)!;
  const target = newDeviceKey(insecureSeededRng('new-setup-target'));
  const requests = (): SaveRequest[] => {
    const declaration = own().declaration!;
    return [{ vaultOwner: v.owner, tierName: 'private', content: { type: 'vault.config', item: declaration.item ?? ITEM,
      op: declaration.item === null ? 'create' : 'edit', set: declaration.set } },
    { vaultOwner: v.owner, tierName: 'family', content: { type: 'device', item: deviceItemId(target.pubkey), op: 'create',
      set: { device: target.pubkey, label: 'Camera target', platform: 'web' } } }];
  };
  return { s, v, core, keys, store, deps, plan, own, requests, target, oldNote, historicalReader };
}

describe('private ordinary historical-root declaration proposal', () => {
  it('adds no private-history durability before a real atomic ordinary declaration and reads old facts on cold reopen afterward', async () => {
    const h = await harness();
    // The record has given the vault another root than its first, so what lies under the first is read by what this device keeps, also before the declaration (04 §6).
    expect(h.core.canReadEpoch(h.v.tiers.private!, epochId(1, OLD))).toBe(true);
    expect(h.core.snapshot()!.ledger.facts.has(h.oldNote.id)).toBe(true);
    const proposal = h.own();
    expect(proposal.roots).toEqual([rootFingerprint(h.v.root), OLD_FP].sort());
    expect(proposal.currentRoot).toBe(rootFingerprint(h.v.root));
    expect(proposal.declaration).toMatchObject({ item: null, set: { vault: h.v.vaultId, roots: { [OLD_FP]: {} } } });
    expect(Object.isFrozen(proposal.declaration!.set.roots)).toBe(true);
    const saved = await h.core.saveMany(h.requests()); expect(saved.ok, JSON.stringify(saved)).toBe(true);
    if (!saved.ok) return;
    expect(saved.events.map(event => h.core.snapshot()!.model.acceptedFactIds.has(event.id))).toEqual([true, true]);
    expect(h.core.snapshot()!.ledger.devices.get(h.target.pubkey)?.bindingFactId).toBe(saved.events[1]!.id);
    expect(foldedConfigItems(h.core.snapshot()!).get(h.v.vaultId)?.item).toBe(ITEM);
    expect(h.core.snapshot()!.ledger.facts.get(h.oldNote.id)?.content.set?.text).toBe('historical note');
    expect(h.own().declaration).toBeNull();
    await h.core.close();
    const cold = await openFathom(h.deps); cores.push(cold);
    expect(cold.canReadEpoch(h.v.tiers.private!, epochId(1, OLD))).toBe(true);
    expect(cold.snapshot()!.ledger.facts.get(h.oldNote.id)?.content.set?.text).toBe('historical note');
    const next = await cold.save({ vaultOwner: h.v.owner, tierName: 'private', content: { type: 'entry', item: '94'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'current write' } } });
    expect(next.ok).toBe(true); if (next.ok) expect(cold.snapshot()!.ledger.facts.get(next.event.id)?.epochId).toBe(epochId(1, h.v.root));
  });

  it('leaves no binding, config, counter or outbox prefix on actual ordinary atomic abort', async () => {
    const h = await harness(), before = await h.store.readAll(), meta = await Promise.all(Object.values(META).map(name => h.store.meta(name)));
    const reads = () => [h.v.root, OLD].map(root => h.core.canReadEpoch(h.v.tiers.private!, epochId(1, root))), had = reads();
    h.store.hooks.beforeComplete = write => { if (write.events?.put?.some(event => event.authored)) throw Error('atomic abort'); };
    await expect(h.core.saveMany(h.requests())).rejects.toThrow('atomic abort');
    expect(await h.store.readAll()).toEqual(before); expect(await Promise.all(Object.values(META).map(name => h.store.meta(name)))).toEqual(meta);
    expect(h.core.snapshot()!.ledger.devices.has(h.target.pubkey)).toBe(false);
    expect(foldedConfigs(h.core.snapshot()!).has(h.v.vaultId)).toBe(false);
    expect(reads()).toEqual(had);
  });

  it('gives additional proved history ordinary durability only through a real declaration, binding and cold reload', async () => {
    const h = await harness(), root = '43'.repeat(32), fp = rootFingerprint(root), tier = h.v.tiers.private!, epoch = epochId(1, root), key = tierKey(root, epoch, tier);
    let note: VerifiedEvent;
    try { note = sealFact({ key: h.historicalReader, tierId: tier, epochId: epoch, tierKey: key, counter: 2,
      content: { v: 1, type: 'entry', item: '95'.repeat(16), op: 'create', l: '80', set: { date: '2026-10-20', mode: 'write', text: 'config-only root history' } },
      createdAt: NOW, rng: insecureSeededRng('additional-root-history') }); } finally { key.fill(0); }
    await h.keys.put(rootKeyName(h.v.vaultId, fp), fromHex(root, 32));
    await h.keys.put(rootsIndexName(h.v.vaultId), new TextEncoder().encode(JSON.stringify([rootFingerprint(h.v.root), OLD_FP, fp])));
    await h.store.commit({ events: { put: [row(note)] } });
    const plan = captureDeviceSetupRootPlan(h.core.snapshot()!, h.v.owner, () => {}, [{ vault: h.v.vaultId, fp }]).find(plan => plan.vault === h.v.vaultId)!;
    expect(plan.currentRoot).toBe(rootFingerprint(h.v.root));
    expect(h.core.canReadEpoch(tier, epoch)).toBe(false); expect(h.core.snapshot()!.ledger.facts.has(note.id)).toBe(false);
    const requests = h.requests(); requests[0] = { ...requests[0]!, content: { type: 'vault.config', item: ITEM, op: 'create', set: plan.declaration!.set } };
    const saved = await h.core.saveMany(requests); expect(saved.ok, JSON.stringify(saved)).toBe(true);
    expect(h.core.snapshot()!.ledger.facts.get(note.id)?.content.set?.text).toBe('config-only root history');
    await h.core.close(); const cold = await openFathom(h.deps); cores.push(cold);
    expect(cold.canReadEpoch(tier, epoch)).toBe(true); expect(cold.snapshot()!.ledger.facts.has(note.id)).toBe(true);
    expect(cold.snapshot()!.ledger.devices.has(h.target.pubkey)).toBe(true);
  });

  it('edits only the exact sorted winning config and preserves successor, epoch and membership fields', async () => {
    const successor = '43'.repeat(32), successorFp = rootFingerprint(successor);
    const h = await harness({ config: s => ({ roots: { [successorFp]: { current: true, n: 3, created: 'old date' } },
      tiers: { [s.fx.vaults.mum.tiers.private!]: { name: 'private', members: [s.fx.people.mum.pubkey], epochs: [{ id: epochId(3, successor), root_fp: successorFp }] },
        [s.fx.vaults.mum.tiers.family!]: { name: 'family', members: [s.fx.people.dad.pubkey], epochs: [{ id: epochId(7, successor), root_fp: successorFp }] } } }), secondConfig: { roots: { [OLD_FP]: {} }, tiers: {} } });
    const before = foldedConfigs(h.core.snapshot()!).get(h.v.vaultId) as Record<string, unknown>;
    const declaration = h.own().declaration!;
    expect(declaration.item).toBe(ITEM); expect(Object.keys(declaration.set)).toEqual(['roots']);
    // The successor's note is a copy here, so it says whose that root is (04 §6 "A copied note").
    expect(declaration.set.roots).toEqual({ ...(before.roots as object), [successorFp]: { current: true, n: 3, created: 'old date', by: [h.s.fx.devices.mumPhone.pubkey] }, [OLD_FP]: {} });
    expect(before.roots).not.toHaveProperty(OLD_FP);
    const saved = await h.core.saveMany(h.requests()); expect(saved.ok, JSON.stringify(saved)).toBe(true);
    const after = foldedConfigs(h.core.snapshot()!).get(h.v.vaultId) as Record<string, unknown>;
    expect(after.tiers).toEqual(before.tiers);
    expect(h.own().currentRoot).toBe(successorFp);
    if (saved.ok) expect(h.core.snapshot()!.ledger.facts.get(saved.events[0]!.id)?.epochId).toBe(epochId(3, successor));
  });

  it.each(['root', 'epoch'] as const)('needs no write when an ordinary existing %s declaration supplies discoverability', async kind => {
    const h = await harness({ config: s => kind === 'root' ? { roots: { [OLD_FP]: {} }, tiers: {} }
      : { roots: {}, tiers: { [s.fx.vaults.mum.tiers.private!]: { name: 'private', epochs: [{ id: epochId(8, OLD), root_fp: OLD_FP }] } } } });
    expect(h.own().declaration).toBeNull();
    expect(h.core.canReadEpoch(h.v.tiers.private!, epochId(1, OLD))).toBe(true);
  });

  it('excludes other adults and children without the actual current guardian link', async () => {
    const h = await harness({ noLink: true }), plans = h.plan();
    expect(plans.map(value => value.owner).sort()).toEqual([h.v.owner, h.s.fx.people.ada.pubkey].sort());
    expect(plans.find(value => value.owner === h.s.fx.people.ada.pubkey)?.tierName).toBe('keepers');
    expect(() => captureDeviceSetupRootPlan(h.core.snapshot()!, h.s.fx.people.sam.pubkey, () => {})).toThrow(expect.objectContaining({ reason: 'not-member' }));
  });

  it.each([
    { roots: { invalid: {} } },
    { roots: { [OLD_FP + '\n']: {} } },
    { roots: { [OLD_FP]: { current: 'true', n: 2 } } },
  ])('refuses malformed winning config even when a safe losing item exists', async config => {
    const h = await harness({ config, secondConfig: { roots: {} } });
    expect(() => h.plan()).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  // Spec 04 §6 "Which root notes count": such a note is none, and holds nothing else up.
  it.each([{ current: true }, { current: true, n: 0 }, { current: true, n: 1.5 }, { current: true, n: Number.MAX_SAFE_INTEGER + 1 }])('passes over the note of a root whose number none can have (%j)', async note => {
    const h = await harness({ config: { roots: { [OLD_FP]: note } } }), plan = h.own();
    expect([plan.currentRoot, plan.roots.includes(OLD_FP)]).toEqual([rootFingerprint(h.v.root), true]);
  });

  it('refuses a newline in a selected explicit epoch fingerprint', async () => {
    const h = await harness({ config: s => ({ tiers: { [s.fx.vaults.mum.tiers.private!]: { epochs: [{ id: epochId(8, OLD), root_fp: OLD_FP + '\n' }] } } }) });
    expect(() => h.plan()).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  it('rejects distinct authenticated full roots sharing an epoch prefix before protected reads', async () => {
    const collision = OLD_FP.slice(0, 8) + 'ab'.repeat(28);
    const h = await harness({ config: { roots: { [collision]: {} } } });
    expect(() => h.plan()).toThrow(expect.objectContaining({ reason: 'key-conflict' }));
  });

  it('refuses an applicable ambiguous signed historical mapping instead of silently omitting an old root', async () => {
    const h = await harness({ ambiguousHistory: true });
    expect(h.core.snapshot()!.records).toHaveLength(2);
    expect(() => h.plan()).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  it('counts the complete root frontier before accepting a declaration subset', async () => {
    const roots = Object.fromEntries(Array.from({ length: 256 }, (_, index) => [index.toString(16).padStart(8, '0') + 'ab'.repeat(28), {}]));
    const h = await harness({ config: { roots } });
    expect(() => h.plan()).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  });
});
