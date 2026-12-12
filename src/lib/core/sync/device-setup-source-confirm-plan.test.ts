import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { fromHex } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import type { VerifiedEvent } from '../events/event';
import { openFact, sealFact } from '../events/seal';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import { acceptedKeyPrimitives, loadKeyRing, rootKeyName, rootsIndexName } from '../keys/keyring';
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


import { OpeningScope } from '../opening';
import { DeviceSetupReads } from './device-setup-store';
import { proveDeviceSetupSource } from './device-setup-source-proof';
import { prepareDeviceSetupSourceConfirmPlan } from './device-setup-source-confirm-plan';
import { buildDeviceSetupHello } from './device-setup-message';
import { parseDeviceSetupQr } from './device-setup-qr';
import { DEVICE_SETUP_JOURNAL_META_PREFIX } from '../keys/meta-seal';

async function planned(options: Parameters<typeof harness>[0] = {}, collision = false) {
  const h = await harness(options);
  for (const vault of Object.values(h.s.fx.vaults)) if (vault.vaultId !== h.v.vaultId)
    await h.keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  const snapshot = h.core.snapshot()!, resources = new OpeningScope(), reads = new DeviceSetupReads(h.store, resources, () => {});
  const actual = await loadKeyRing({ records: [snapshot.ledger.record], keyStore: h.keys, record: snapshot.ledger.record, vaultConfigs: foldedConfigs(snapshot), recipientPerson: h.v.owner });
  try {
    const proof = await proveDeviceSetupSource({ snapshot, person: h.v.owner, device: h.s.fx.devices.mumPhone, actual,
      keyStore: h.keys, keyPrimitives: acceptedKeyPrimitives, rawStore: h.store, reads, scope: resources, check: () => {} });
    const plan = prepareDeviceSetupSourceConfirmPlan({ snapshot, proof, person: h.v.owner, device: h.s.fx.devices.mumPhone.pubkey,
      target: h.target.pubkey, rng: collision ? { bytes: () => fromHex('93'.repeat(16), 16) } : insecureSeededRng('confirm-config-id'), check: () => {} });
    return { ...h, plan, proof };
  } finally { resources.cancel(); await reads.drain(); actual.close(); }
}

describe('private confirmation declaration and exact candidate plan', () => {
  it('commits historical declaration, binding and spent source journal in the same actual public transaction and cold reopens', async () => {
    const h = await planned(), issued = await h.core.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
    const scope = new OpeningScope(); let wire: string;
    try { wire = buildDeviceSetupHello({ device: h.target, recipient: h.s.fx.devices.mumPhone.pubkey, code: parseDeviceSetupQr(issued.qr).code,
      rng: insecureSeededRng('confirm-historical-hello'), clock: fixedClock(NOW), scope, check: () => {} }).wire; }
    finally { scope.cancel(); }
    const hello = await h.core.acceptDeviceSetupSourceHello(wire); expect(hello.kind).toBe('candidate'); if (hello.kind !== 'candidate') return;
    const commit = vi.spyOn(h.store, 'commit'), result = await h.core.confirmDeviceSetupSource(hello.candidate);
    expect(result).toMatchObject({ kind: 'bound', refold: 'applied' }); if (result.kind !== 'bound') return;
    const writes = commit.mock.calls.map(([write]) => write).filter(write => write.events?.put?.some(row => row.id === result.fact));
    expect(writes).toHaveLength(1); expect(writes[0]!.events!.put).toHaveLength(2);
    expect(writes[0]!.outbox!.put).toHaveLength(2); expect(Object.keys(writes[0]!.meta!).some(name => name.startsWith(DEVICE_SETUP_JOURNAL_META_PREFIX))).toBe(true);
    expect(h.core.canReadEpoch(h.v.tiers.private!, epochId(1, OLD))).toBe(true);
    expect(h.core.snapshot()!.ledger.facts.get(h.oldNote.id)?.content.set?.text).toBe('historical note');
    await h.core.close(); const cold = await openFathom(h.deps); cores.push(cold);
    expect(cold.snapshot()!.ledger.devices.get(h.target.pubkey)?.bindingFactId).toBe(result.fact);
    expect(cold.canReadEpoch(h.v.tiers.private!, epochId(1, OLD))).toBe(true);
  });

  it('constructs the genuine missing declaration and checks ordinary accepted binding/history without changing current writes', async () => {
    const h = await planned(), previous = h.core.snapshot()!, requests = h.plan.requests;
    expect(requests).toHaveLength(2); expect(requests[0]!.content.type).toBe('vault.config');
    expect(h.proof.occupiedItems).toContain('93'.repeat(16)); expect(requests[0]!.content.item).not.toBe('93'.repeat(16));
    const saved = await h.core.saveMany(requests); expect(saved.ok, JSON.stringify(saved)).toBe(true); if (!saved.ok) return;
    expect(h.plan.checkCandidate(saved.snapshot, saved.events)).toBe(saved.events[1]!.id);
    expect(previous.ledger.devices.has(h.target.pubkey)).toBe(false);
    expect(h.core.canReadEpoch(h.v.tiers.private!, epochId(1, OLD))).toBe(true);
    expect(captureDeviceSetupRootPlan(saved.snapshot, h.v.owner, () => {}).find(value => value.vault === h.v.vaultId)?.currentRoot).toBe(rootFingerprint(h.v.root));
  });

  it('refuses a generated ID colliding with an actually held historical item', async () => {
    await expect(planned({}, true)).rejects.toMatchObject({ reason: 'state-not-ready' });
  });

  it('edits the exact selected item with preserved root metadata, membership and write epochs', async () => {
    const successor = '43'.repeat(32), fp = rootFingerprint(successor);
    const h = await planned({ config: s => ({ roots: { [fp]: { current: true, n: 3, created: 'old date' } },
      tiers: { [s.fx.vaults.mum.tiers.private!]: { name: 'private', members: [s.fx.people.mum.pubkey], epochs: [{ id: epochId(3, successor), root_fp: fp }] } } }) });
    expect(h.plan.requests[0]!.content.item).toBe(ITEM); expect(h.plan.requests[0]!.content.op).toBe('edit');
    const saved = await h.core.saveMany(h.plan.requests); expect(saved.ok, JSON.stringify(saved)).toBe(true); if (!saved.ok) return;
    expect(h.plan.checkCandidate(saved.snapshot, saved.events)).toBe(saved.events.at(-1)!.id);
  });

  it('refuses a candidate that omits the binding or changes a selected configuration after ordinary acceptance', async () => {
    const h = await planned(), saved = await h.core.saveMany(h.plan.requests); expect(saved.ok).toBe(true); if (!saved.ok) return;
    expect(() => h.plan.checkCandidate(h.plan.before, saved.events)).toThrow();
    const bad = { ...saved.snapshot, model: { ...saved.snapshot.model, acceptedFactIds: new Set<string>() } };
    expect(() => h.plan.checkCandidate(bad, saved.events)).toThrow();
    const config = [...saved.snapshot.model.items.values()].find(item => item.type === 'vault.config')!;
    const changed = { ...config, result: { ...config.result, state: { ...config.result.state!, fields: { ...config.result.state!.fields, unrelated: true } } } };
    const items = new Map(saved.snapshot.model.items); items.set([...items].find(([, item]) => item === config)![0], changed);
    expect(() => h.plan.checkCandidate({ ...saved.snapshot, model: { ...saved.snapshot.model, items } }, saved.events)).toThrow();
  });
});
