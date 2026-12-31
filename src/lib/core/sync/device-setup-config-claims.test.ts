import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { buildLedger } from '../model/ledger';
import { buildModel } from '../model/model';
import { epochId, rootFingerprint } from '../keys/vault';
import { foldedConfigItems } from '../keys/vault-configs';
import { captureDeviceSetupConfigClaims, DEVICE_SETUP_TARGET_HISTORY_WORK, DeviceSetupHistoryWork } from './device-setup-config-claims';
import { audienceRecordContent as audience } from '../../app/calendar-audience';

const A = '10'.repeat(16), B = 'f0'.repeat(16), ROOT2 = '42'.repeat(32), ROOT3 = '43'.repeat(32), FP2 = rootFingerprint(ROOT2), FP3 = rootFingerprint(ROOT3);
function harness(family: Parameters<typeof scenario>[1] = {}) {
  const s = scenario({}, family); s.standardFamily(); const v = s.fx.vaults.mum;
  const cfg = (item: string, op: 'create' | 'edit', set?: Record<string, unknown>) => s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item, op,
    ...(set === undefined ? {} : { set }) });
  const claims = (work = new DeviceSetupHistoryWork(() => {})) => captureDeviceSetupConfigClaims({ ledger: buildLedger(s.input()), scopes: [{ vault: v.vaultId, owner: v.owner }], work });
  return { s, v, cfg, claims };
}

describe('canonical selected setup configuration history claims', () => {
  it('retains overwritten selected declarations and exact field/vault/selection provenance from real accepted facts', () => {
    const h = harness(), create = h.cfg(A, 'create', { vault: h.v.vaultId, roots: { [FP2]: {} }, tiers: {} });
    const edit = h.cfg(A, 'edit', { roots: { [FP3]: {} } });
    const found = h.claims(); expect(found).toEqual([
      { vault: h.v.vaultId, owner: h.v.owner, fp: FP2, item: A, field: 'roots', carrier: create.id, association: create.id, selectedBy: create.id },
      { vault: h.v.vaultId, owner: h.v.owner, fp: FP3, item: A, field: 'roots', carrier: edit.id, association: create.id, selectedBy: create.id },
    ]);
    expect(foldedConfigItems({ records: h.s.fx.records, model: buildModel(buildLedger(h.s.input())) }).get(h.v.vaultId)?.result.state?.fields.roots).toEqual({ [FP3]: {} });
    expect(Object.isFrozen(found[0])).toBe(true);
  });

  it('never promotes an arbitrary losing item but retains a formerly selected item after a lower key replaces it', () => {
    const h = harness(), former = h.cfg(B, 'create', { vault: h.v.vaultId, roots: { [FP2]: {} }, tiers: {} });
    const current = h.cfg(A, 'create', { vault: h.v.vaultId, roots: { [FP3]: {} }, tiers: {} });
    h.cfg(B, 'edit', { roots: { ['ff'.repeat(32)]: {} } });
    expect(h.claims().map(claim => [claim.fp, claim.carrier, claim.selectedBy])).toEqual([[FP2, former.id, former.id], [FP3, current.id, current.id]]);
  });

  it('keeps both original field and a real reassociation reissue when a former losing item becomes selected', () => {
    const h = harness(), first = h.cfg(A, 'create', { vault: h.v.vaultId, roots: {}, tiers: {} });
    const losing = h.cfg(B, 'create', { vault: h.v.vaultId, roots: { [FP2]: {} }, tiers: {} });
    expect(h.claims()).toEqual([]);
    const reassociation = h.cfg(A, 'create', { vault: 'ee'.repeat(16), roots: {}, tiers: {} });
    expect(h.claims()).toEqual([{ vault: h.v.vaultId, owner: h.v.owner, fp: FP2, item: B, field: 'roots', carrier: losing.id, association: losing.id, selectedBy: reassociation.id }]);
    expect(first.id).not.toBe(reassociation.id);
  });

  it('records reissues as new provenance and does not treat a forbidden vault edit as an applied transition', () => {
    const h = harness(), initial = h.cfg(A, 'create', { vault: h.v.vaultId, roots: { [FP2]: {} }, tiers: {} });
    const replace = h.cfg(A, 'create', { vault: h.v.vaultId, roots: { [FP3]: {} }, tiers: {} });
    const association = h.cfg(A, 'edit', { vault: h.v.vaultId });
    const found = h.claims();
    expect(found.map(claim => [claim.fp, claim.carrier, claim.association, claim.selectedBy])).toEqual([
      [FP2, initial.id, initial.id, initial.id], [FP3, replace.id, replace.id, replace.id],
    ]);
    expect(buildModel(buildLedger(h.s.input())).status.get(association.id)?.kind).toBe('refused');
  });

  it('retains authenticated full fingerprints in compatible explicit epoch declarations, with a separate field carrier', () => {
    const h = harness(), create = h.cfg(A, 'create', { vault: h.v.vaultId, roots: {}, tiers: {} });
    const epochs = h.cfg(A, 'edit', { tiers: { [h.v.tiers.private!]: { name: 'private', epochs: [{ id: epochId(8, ROOT2), root_fp: FP2 }] } } });
    expect(h.claims()).toEqual([{ vault: h.v.vaultId, owner: h.v.owner, fp: FP2, item: A, field: 'tiers', carrier: epochs.id, association: create.id, selectedBy: create.id }]);
  });

  it.each(['family', 'a:' + A, 'audience', 5])('holds a known tier that names itself as another class, or not as a string: %s', name => {
    const h = harness(); h.cfg(A, 'create', { vault: h.v.vaultId, roots: {}, tiers: { [h.v.tiers.private!]: { name } } });
    expect(() => h.claims()).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  // The record labels a calendar audience `a:<tier id>` and the calendar writes that label as its config name; the root plan's baseline declaration writes the class `audience`.
  // These are the cases that fail when the comparison is of the label with the class (the tests above name the `private` tier, which both comparisons refuse).
  it.each([['its record label', (id: string) => 'a:' + id], ['the class the baseline declaration writes', () => 'audience']])('accepts an audience tier that names itself %s', (_label, name) => {
    const h = harness({ audience }), id = h.v.tiers.audience!;
    h.cfg(A, 'create', { vault: h.v.vaultId, roots: {}, tiers: { [id]: { name: name(id) } } });
    expect(() => h.claims()).not.toThrow();
  });
  it.each([['another class', 'family'], ['a private tier\'s class', 'private'], ['a number', 5], ['nothing but an object', {}]])('holds an audience tier that names itself as %s', (_label, name) => {
    const h = harness({ audience }), id = h.v.tiers.audience!;
    h.cfg(A, 'create', { vault: h.v.vaultId, roots: {}, tiers: { [id]: { name } } });
    expect(() => h.claims()).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  it('uses actual model authority and holds malformed winning promises rather than treating them as empty history', () => {
    const h = harness();
    h.s.fact('dadPhone', 'mum', 'private', { type: 'vault.config', item: A, op: 'create', set: { vault: h.v.vaultId, roots: { [FP2]: {} }, tiers: {} } });
    expect(h.claims()).toEqual([]);
    h.cfg(B, 'create', { vault: h.v.vaultId, roots: { invalid: {} }, tiers: {} });
    expect(() => h.claims()).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });

  it('shares a finite cumulative work allowance across repeated full ordinary trials', () => {
    const h = harness(); h.cfg(A, 'create', { vault: h.v.vaultId, roots: { [FP2]: {} }, tiers: {} });
    const work = new DeviceSetupHistoryWork(() => {}), ledger = buildLedger(h.s.input()); let runs = 0;
    expect(() => { for (; runs < 20000; runs++) captureDeviceSetupConfigClaims({ ledger, scopes: [{ vault: h.v.vaultId, owner: h.v.owner }], work }); }).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(runs).toBeGreaterThan(1); expect(runs).toBeLessThan(20000);
  });

  it('charges unrelated ordinary facts and permanently retires an exhausted work allowance', () => {
    const h = harness(), ledger = buildLedger(h.s.input()), work = new DeviceSetupHistoryWork(() => {});
    expect(ledger.facts.size).toBeGreaterThan(1);
    expect([...ledger.facts.values()].every(fact => fact.content.type !== 'vault.config')).toBe(true);
    const beforeFacts = ledger.record.vaults.length + 1 + Object.keys(h.v.tiers).length;
    work.charge(16384 - beforeFacts - 1);
    expect(() => captureDeviceSetupConfigClaims({ ledger, scopes: [{ vault: h.v.vaultId, owner: h.v.owner }], work })).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => work.charge(0)).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    const oversized = new DeviceSetupHistoryWork(() => {});
    expect(() => oversized.charge(16385)).toThrow(); expect(() => oversized.visit()).toThrow();
  });

  it('gives a new device room for the most rows a packet holds, and still ends', () => {
    // 21 for each row in a proof of one round and 81 in one of four, measured over whole set-ups; more than eight rounds' worth of the most rows is refused.
    expect(DEVICE_SETUP_TARGET_HISTORY_WORK).toBeGreaterThan(16384 * 21 * 8);
    const work = new DeviceSetupHistoryWork(() => {}, DEVICE_SETUP_TARGET_HISTORY_WORK); let trials = 0;
    expect(() => { for (;; trials++) work.charge(16384); }).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(trials).toBe(Math.floor(DEVICE_SETUP_TARGET_HISTORY_WORK / 16384)); expect(trials).toBeLessThan(1000); expect(() => work.visit()).toThrow();
  });

  it.each(['root', 'epoch'] as const)('refuses a trailing newline in an actual applied %s fingerprint', kind => {
    const h = harness(), fp = FP2 + '\n';
    const fact = h.cfg(A, 'create', { vault: h.v.vaultId, roots: kind === 'root' ? { [fp]: {} } : {},
      tiers: kind === 'epoch' ? { [h.v.tiers.private!]: { epochs: [{ id: epochId(8, ROOT2), root_fp: fp }] } } : {} });
    expect(buildModel(buildLedger(h.s.input())).acceptedFactIds.has(fact.id)).toBe(true);
    expect(() => h.claims()).toThrow(expect.objectContaining({ reason: 'invalid-local-state' }));
  });
});
