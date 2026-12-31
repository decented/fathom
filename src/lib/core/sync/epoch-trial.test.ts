import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { buildLedger } from '../model/ledger';
import { buildModel } from '../model/model';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { OpenResult } from '../events/seal';
import type { DeletedRow } from '../store/store';
import { foldedConfigs } from '../keys/vault-configs';
import { buildEpochTrial, buildEpochTrialLedger, EpochRecordKnowledgeHold, EpochTrialHold } from './epoch-trial';

function harness() {
  const s = scenario(); s.standardFamily(); const ledger = buildLedger(s.input());
  const snapshot: Snapshot = { records: s.fx.records, ledger, model: buildModel(ledger), highWater: ledger.openedHighWater };
  const args = (barriers: DeletedRow[] = []) => ({ snapshot, events: s.events, barriers, keyFor: s.fx.keyFor, tierIndex: s.fx.tierIndex,
    caches: { verify: new Set<string>(), open: new Map<string, OpenResult>() }, scope: new OpeningScope() });
  return { s, snapshot, args };
}

describe('canonical partial private epoch trial', () => {
  it('retains the final ordinary configuration hold while allowing the same unapplied partial ledger to be inspected', () => {
    const h = harness(), v = h.s.fx.vaults.mum;
    const config = h.s.fact('mumPhone', 'mum', 'private', { type: 'vault.config', item: '35'.repeat(16), op: 'create', set: { vault: v.vaultId, roots: {}, tiers: {} } });
    const result = buildEpochTrialLedger(h.args());
    expect(result.ledger.facts.has(config.id)).toBe(true);
    expect(foldedConfigs(h.snapshot).size).toBe(0);
    expect(() => buildEpochTrial({ ...h.args(), vaultConfigs: foldedConfigs(h.snapshot) })).toThrow(expect.objectContaining({ reason: 'missing-proof' }));
    const accepted = foldedConfigs({ records: h.snapshot.records, model: buildModel(result.ledger), ledger: result.ledger });
    expect([...buildEpochTrial({ ...h.args(), vaultConfigs: accepted }).ledger.status]).toEqual([...result.ledger.status]);
  });

  it.each(['partial', 'final'] as const)('keeps signed-record and typed barrier knowledge in the %s path', kind => {
    const h = harness(), run = (barriers: DeletedRow[] = []) => kind === 'partial' ? buildEpochTrialLedger(h.args(barriers))
      : buildEpochTrial({ ...h.args(barriers), vaultConfigs: new Map() });
    const barrier: DeletedRow = { type: 'event', id: h.snapshot.ledger.record.eventId, author: null, c: null, at: 0 };
    expect(() => run([barrier])).toThrow(expect.objectContaining({ reason: 'barred' }));
    expect(() => run([{ ...barrier, type: 'blob' }])).not.toThrow();
    const record = h.s.fx.signAs('mum', { kind: 4464, tags: [], created_at: 1800000000,
      content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3 }) });
    h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record } });
    expect(() => run()).toThrow(expect.objectContaining({ reason: 'missing-record' }));
    let caught: unknown; try { run(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(EpochTrialHold); expect(caught).toBeInstanceOf(EpochRecordKnowledgeHold);
    const knowledge = caught as EpochRecordKnowledgeHold;
    expect(knowledge.basis).toEqual(h.snapshot.records.map(record => record.eventId)); expect(knowledge.records).toEqual([record]); expect(knowledge.newer).toEqual([]); expect(knowledge.unresolved).toBe(false);
    expect(Object.isFrozen(knowledge)).toBe(true); expect(Object.isFrozen(knowledge.records)).toBe(true); expect(Object.isFrozen(knowledge.basis)).toBe(true); expect(Object.isFrozen(knowledge.records[0])).toBe(true);
    expect(h.snapshot.records).toHaveLength(2); expect(h.snapshot.ledger.record.version).toBe(2);
  });
  it.each(['gap', 'newer'] as const)('retains immutable applicable %s record evidence on the same negative hold', kind => {
    const h = harness(), record = h.s.fx.signAs('mum', { kind: 4464, tags: [], created_at: 1800000000,
      content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), v: kind === 'newer' ? 2 : 1, version: kind === 'gap' ? 4 : 3 }) });
    h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record } });
    let caught: unknown; try { buildEpochTrialLedger(h.args()); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(EpochRecordKnowledgeHold); expect(caught).toMatchObject({ reason: 'missing-record', unresolved: true, records: [record] });
    expect((caught as EpochRecordKnowledgeHold).newer).toEqual(kind === 'newer' ? [record.id] : []);
  });
  it('excludes event-barred and wrong-manager knowledge while preserving blob-barrier semantics', () => {
    const h = harness(), record = h.s.fx.signAs('mum', { kind: 4464, tags: [], created_at: 1800000000,
      content: JSON.stringify({ ...JSON.parse(h.s.fx.recordEvent.content), version: 3 }) });
    const wrong = h.s.fx.signAs('dad', { ...record, content: JSON.stringify({ ...JSON.parse(record.content), version: 3 }) });
    const carrier = h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record } });
    h.s.fact('mumPhone', 'mum', 'family', { type: 'family', item: h.s.fx.familyId, op: 'create', set: { record: wrong } });
    const barrier: DeletedRow = { type: 'event', id: record.id, author: null, c: null, at: 0 };
    expect(() => buildEpochTrialLedger(h.args([barrier]))).not.toThrow();
    expect(() => buildEpochTrialLedger(h.args([{ ...barrier, id: carrier.id }]))).not.toThrow();
    let caught: unknown; try { buildEpochTrialLedger(h.args([{ ...barrier, type: 'blob' }])) ; } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(EpochRecordKnowledgeHold); expect((caught as EpochRecordKnowledgeHold).records).toEqual([record]);
  });
});
