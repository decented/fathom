import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { fromHex, toHex } from '../bytes';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { deviceItemId } from '../facts/fields';
import { openFact, sealFact, type KeyLookup } from '../events/seal';
import { epochId, parseEpochId, rootFingerprint, tierKey } from '../keys/vault';
import { buildLedger } from '../model/ledger';
import { buildModel } from '../model/model';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { insecureSeededRng } from '../ports';
import { closeDeviceSetupHistory } from './device-setup-history-closure';
import { EpochRecordKnowledgeHold } from './epoch-trial';
import { DeviceSetupHistoryWork } from './device-setup-config-claims';

const ROOT2 = '42'.repeat(32), ROOT3 = '43'.repeat(32), FP2 = rootFingerprint(ROOT2), FP3 = rootFingerprint(ROOT3), ITEM = '31'.repeat(16);
const scopes: OpeningScope[] = [];
afterEach(() => { for (const scope of scopes.splice(0)) scope.cancel(); });
function harness(options: { noLink?: boolean } = {}) {
  const s = scenario({}, options.noLink ? { noLink: [['sam', 'mum']] } : {}); s.standardFamily();
  const v = s.fx.vaults.mum, bytes = new Map(Object.values(s.fx.vaults).map(vault => [rootFingerprint(vault.root), vault.root]));
  bytes.set(FP2, ROOT2); bytes.set(FP3, ROOT3);
  const initial = buildLedger(s.input()), snapshot: Snapshot = { records: s.fx.records, ledger: initial, model: buildModel(initial), highWater: initial.openedHighWater };
  const scope = new OpeningScope(); scopes.push(scope);
  const config = (roots: Record<string, object>, encryptedBy?: string, create = false) => {
    const original = s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: ITEM, op: create ? 'create' : 'edit',
      set: create ? { vault: v.vaultId, roots, tiers: {} } : { roots } });
    if (!encryptedBy) return original;
    const opened = openFact(original, s.fx.keyFor); if (!opened.ok) throw Error('fixture must open');
    const epoch = epochId(1, encryptedBy), key = tierKey(encryptedBy, epoch, v.tiers.private!);
    try {
      const event = sealFact({ key: s.fx.devices.mumPhone, tierId: v.tiers.private!, epochId: epoch, tierKey: key,
        content: opened.fact.content, counter: readFactTags(original)!.counter, createdAt: 1800000000, rng: insecureSeededRng('closure-config') });
      s.events[s.events.indexOf(original)] = event; return event;
    } finally { key.fill(0); }
  };
  const rootFor = vi.fn(async (_vault: string, fp: string) => bytes.has(fp) ? fromHex(bytes.get(fp)!, 32) : null);
  const known = new Set<string>();
  const negativeKeyFor: KeyLookup = (tier, epoch) => {
    const ordinary = s.fx.keyFor(tier, epoch); if (ordinary) return ordinary;
    const parsed = parseEpochId(epoch); if (tier !== v.tiers.private && tier !== v.tiers.family || !parsed) return null;
    for (const fp of known) if (fp.slice(0, 8) === parsed.fp8) return tierKey(bytes.get(fp)!, epoch, tier);
    return null;
  };
  const close = () => closeDeviceSetupHistory({ snapshot, person: v.owner, events: s.events, barriers: [], negativeKeyFor,
    tierIndex: s.fx.tierIndex, rootFor, scope, check: () => {} });
  return { s, v, snapshot, bytes, config, scope, rootFor, known, close, negativeKeyFor };
}

describe('private rooted camera configuration history closure', () => {
  it('retains exhausted cumulative work across discarded target attempts', async () => {
    const h = harness(), work = new DeviceSetupHistoryWork(() => {}); work.charge(16383);
    const attempt = () => closeDeviceSetupHistory({ snapshot: h.snapshot, person: h.v.owner, events: h.s.events, barriers: [], negativeKeyFor: h.negativeKeyFor,
      tierIndex: h.s.fx.tierIndex, rootFor: h.rootFor, scope: h.scope, check() {}, work });
    await expect(attempt()).rejects.toMatchObject({ reason: 'scope-too-large' });
    await expect(attempt()).rejects.toMatchObject({ reason: 'scope-too-large' }); expect(h.rootFor).not.toHaveBeenCalled();
  });
  it.each(['positive', 'negative'] as const)('returns only signed record knowledge from a %s trial hold after clearing candidate roots', async direction => {
    const h = harness(), record = h.s.fx.signAs('mum', { kind: 4464, created_at: 1800000000, tags: [],
      content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3 }) });
    h.s.fact(direction === 'positive' ? 'mumPhone' : 'dadPhone', direction === 'positive' ? 'mum' : 'dad', 'family',
      { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record } });
    const returned: Uint8Array[] = [];
    h.rootFor.mockImplementation(async (_vault, fp) => { const bytes = h.bytes.has(fp) ? fromHex(h.bytes.get(fp)!, 32) : null; if (bytes) returned.push(bytes); return bytes; });
    let caught: unknown; try { await h.close(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(EpochRecordKnowledgeHold);
    const knowledge = caught as EpochRecordKnowledgeHold;
    expect(knowledge.records).toEqual([record]); expect(knowledge.basis).toEqual(h.snapshot.records.map(record => record.eventId)); expect(knowledge.newer).toEqual([]);
    expect(returned.length).toBeGreaterThan(0); expect(returned.every(bytes => bytes.every(value => value === 0))).toBe(true);
    expect(Object.keys(knowledge).sort()).toEqual(['basis', 'newer', 'reason', 'records', 'unresolved']);
    expect(h.snapshot.ledger.record.version).toBe(2); expect(h.snapshot.records).toHaveLength(2);
  });
  it('expands a real overwritten R1 → R2 → R3 history, preserves ordinary state and clears owned roots', async () => {
    const h = harness(), first = h.config({ [FP2]: {} }, undefined, true), second = h.config({ [FP3]: {} }, ROOT2);
    const last = h.config({}, ROOT3), before = [...h.snapshot.ledger.status];
    const result = await h.close();
    expect(result.roots.filter(root => root.vault === h.v.vaultId).map(root => root.fp).sort()).toEqual([rootFingerprint(h.v.root), FP2, FP3].sort());
    expect([first, second, last].every(event => result.ledger.facts.has(event.id))).toBe(true);
    expect([...h.snapshot.ledger.status]).toEqual(before); expect([...h.snapshot.model.items.values()].some(item => item.type === 'vault.config')).toBe(false);
    h.scope.cancel(); expect(result.roots.every(root => root.bytes.every(byte => byte === 0))).toBe(true);
  });

  it('does not seed a root from an accepted config or let actual-only plaintext authenticate its own carrier', async () => {
    const h = harness(); h.config({ [FP2]: {} }, ROOT2, true); h.known.add(FP2);
    const ledger = buildLedger({ ...h.s.input(), keyFor: h.negativeKeyFor });
    // An actual ordinary snapshot already accepted this config using physically held keys.
    h.snapshot.ledger = ledger; h.snapshot.model = buildModel(ledger);
    await expect(h.close()).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(h.rootFor.mock.calls.some(([, fp]) => fp === FP2)).toBe(false);
  });

  it('cannot bootstrap a two-root claim cycle even when both keys are physically known', async () => {
    const h = harness(); h.config({ [FP3]: {} }, ROOT2, true); h.config({ [FP2]: {} }, ROOT3);
    h.known.add(FP2); h.known.add(FP3);
    await expect(h.close()).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(h.rootFor.mock.calls.every(([, fp]) => fp !== FP2 && fp !== FP3)).toBe(true);
  });

  it('holds unknown relevant ciphertext even when neither trial can inspect its hidden config claim', async () => {
    const h = harness(); h.config({ [FP2]: {} }, ROOT2, true);
    await expect(h.close()).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(h.rootFor.mock.calls.some(([, fp]) => fp === FP2)).toBe(false);
  });

  it.each(['throw', 'shadowed-length'] as const)('latches a negative-provider %s failure instead of hiding a genuine cut in an out-of-scope adult tier', async fault => {
    const h = harness(), original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor);
    if (!opened.ok) throw Error('fixture must open');
    const dad = h.s.fx.vaults.dad, tier = dad.tiers.family!, epoch = epochId(1, dad.root), key = tierKey(dad.root, epoch, tier);
    try {
      h.s.events[h.s.events.indexOf(original)] = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: key,
        content: opened.fact.content, counter: readFactTags(original)!.counter, createdAt: 1800000000, rng: insecureSeededRng('closure-foreign-cut') });
    } finally { key.fill(0); }
    expect(buildLedger(h.s.input()).identityCuts(h.s.fx.devices.mumPhone.pubkey, h.v.owner)).toContain('0');
    const failure = Error('actual negative provider failed');
    const malformed: Uint8Array[] = [];
    const pending = closeDeviceSetupHistory({ snapshot: h.snapshot, person: h.v.owner, events: h.s.events, barriers: [],
      negativeKeyFor: (t, e) => {
        if (t !== tier) return h.negativeKeyFor(t, e); if (fault === 'throw') throw failure;
        const bytes = new Uint8Array(64).fill(3); Object.defineProperty(bytes, 'length', { value: 32 }); malformed.push(bytes); return bytes;
      }, tierIndex: h.s.fx.tierIndex, rootFor: h.rootFor, scope: h.scope, check: () => {} });
    if (fault === 'throw') await expect(pending).rejects.toBe(failure);
    else {
      await expect(pending).rejects.toMatchObject({ reason: 'invalid-local-state' });
      expect(malformed.length).toBeGreaterThan(0); expect(malformed.every(bytes => new Uint8Array(bytes).every(byte => byte === 0))).toBe(true);
    }
  });

  it('owns and validates an intrinsic root copy without calling provider slice/fill overrides', async () => {
    const h = harness(), raw = fromHex(h.v.root, 32), slice = vi.fn(() => fromHex(ROOT3, 32)), fill = vi.fn(() => raw);
    Object.defineProperties(raw, { slice: { value: slice }, fill: { value: fill } });
    h.rootFor.mockImplementationOnce(async () => raw);
    const result = await h.close(), root = result.roots.find(root => root.vault === h.v.vaultId)!;
    expect(rootFingerprint(toHex(root.bytes))).toBe(root.fp); expect(slice).not.toHaveBeenCalled(); expect(fill).not.toHaveBeenCalled();
    expect([...raw].every(byte => byte === 0)).toBe(true);
  });

  it.each(['missing', 'wrong-bytes'] as const)('refuses the whole frontier on a %s authenticated root', async mode => {
    const h = harness(); h.config({ [FP2]: {} }, undefined, true);
    if (mode === 'missing') h.bytes.delete(FP2); else h.bytes.set(FP2, ROOT3);
    await expect(h.close()).rejects.toMatchObject({ reason: mode === 'missing' ? 'no-root' : 'key-conflict' });
  });

  it('replays from seeds and refuses a root that reveals an identity cut invalidating its original carrier', async () => {
    const h = harness(); h.config({ [FP2]: {} }, undefined, true);
    const original = h.s.removeByIdentity('dadPhone', 'mumPhone', 'mum', '0'), opened = openFact(original, h.s.fx.keyFor);
    if (!opened.ok) throw Error('fixture must open');
    const tier = h.v.tiers.family!, epoch = epochId(1, ROOT2), key = tierKey(ROOT2, epoch, tier);
    try {
      const cut = sealFact({ key: h.s.fx.devices.dadPhone, tierId: tier, epochId: epoch, tierKey: key, content: opened.fact.content,
        counter: readFactTags(original)!.counter, createdAt: 1800000000, rng: insecureSeededRng('closure-cut') });
      h.s.events[h.s.events.indexOf(original)] = cut;
    } finally { key.fill(0); }
    await expect(h.close()).rejects.toMatchObject({ reason: 'state-not-ready' });
    expect(h.rootFor.mock.calls.some(([, fp]) => fp === FP2)).toBe(true);
  });

  it('refuses a newly revealed replacement binding basis even when the same config carrier remains accepted', async () => {
    const h = harness(), rng = insecureSeededRng('closure-replacement-basis'), binder = newDeviceKey(rng), author = newDeviceKey(rng);
    const binding = (device: string) => ({ type: 'device' as const, item: deviceItemId(device), op: 'create' as const,
      set: { device, label: 'Existing device', platform: 'web' } });
    h.s.fact('mumPhone', 'mum', 'family', binding(binder.pubkey));
    const first = h.s.fx.sealWith(binder, 'mum', 'family', { ...binding(author.pubkey), l: '100' }, 1);
    const claim = h.s.fx.sealWith(author, 'mum', 'private', { type: 'vault.config', item: ITEM, op: 'create', l: '101',
      set: { vault: h.v.vaultId, roots: { [FP2]: {} }, tiers: {} } }, 1);
    h.s.events.push(first, claim);
    const raw = h.s.fact('mumPhone', 'mum', 'family', binding(author.pubkey)), opened = openFact(raw, h.s.fx.keyFor);
    if (!opened.ok) throw Error('fixture must open');
    const tier = h.v.tiers.family!, epoch = epochId(1, ROOT2), key = tierKey(ROOT2, epoch, tier);
    try {
      const replacement = sealFact({ key: h.s.fx.devices.mumPhone, tierId: tier, epochId: epoch, tierKey: key, content: opened.fact.content,
        counter: readFactTags(raw)!.counter, createdAt: 1800000000, rng });
      h.s.events[h.s.events.indexOf(raw)] = replacement;
      const before = buildLedger(h.s.input()); expect(before.devices.get(author.pubkey)?.bindingFactId).toBe(first.id);
      h.known.add(FP2); const after = buildLedger({ ...h.s.input(), keyFor: h.negativeKeyFor }); h.known.delete(FP2);
      expect(after.devices.get(author.pubkey)?.bindingFactId).toBe(replacement.id);
      expect(before.facts.has(claim.id)).toBe(true); expect(after.facts.has(claim.id)).toBe(true);
      await expect(h.close()).rejects.toMatchObject({ reason: 'state-not-ready' });
    } finally { key.fill(0); binder.secretKey.fill(0); author.secretKey.fill(0); }
  });

  it('excludes other adults and children lacking the current guardian link', async () => {
    const h = harness({ noLink: true }), result = await h.close();
    expect(new Set(result.roots.map(root => root.vault))).toEqual(new Set([h.v.vaultId, h.s.fx.vaults.ada.vaultId]));
    expect(h.rootFor.mock.calls.some(([vault]) => vault === h.s.fx.vaults.dad.vaultId || vault === h.s.fx.vaults.sam.vaultId)).toBe(false);
  });

  it('awaits the actual root provider after cancellation and clears its returned bytes before settling', async () => {
    const h = harness(); let entered!: () => void, release!: () => void, settled = false;
    const started = new Promise<void>(resolve => { entered = resolve; }), wait = new Promise<void>(resolve => { release = resolve; });
    const bytes = fromHex(h.v.root, 32);
    h.rootFor.mockImplementationOnce(async () => { entered(); await wait; return bytes; });
    const pending = h.close(), refused = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    void pending.finally(() => { settled = true; }).catch(() => {});
    await started; h.scope.cancel(); await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false); expect(bytes.some(byte => byte !== 0)).toBe(true);
    release(); await refused; expect(bytes.every(byte => byte === 0)).toBe(true);
  });
});
