import { describe, expect, it } from 'vitest';
import * as core from '../src/lib/core';

describe('core public API (M4)', () => {
  it('exports the entry points', () => {
    for (const name of ['buildLedger', 'buildModel', 'sealFact', 'openFact', 'createSignQueue', 'buildBatchTemplate', 'parseFamilyRecord', 'newDeviceKey', 'wireJson', 'parseWire', 'memoryStore', 'dbName', 'loadKeyRing', 'createVault', 'buildRootLock', 'openRootLock', 'acceptRoot', 'rootKeyName', 'epochKeyName', 'rootsIndexName', 'storeRoot', 'readRootsIndex', 'RootsIndexMalformed', 'ensureRoot', 'readSealedMeta', 'MetaSealError']) {
      expect(typeof (core as Record<string, unknown>)[name], name).toBe('function');
    }
  });
  it('exports the sealed-meta names (spec 05 §4, 14 §3)', () => {
    expect(core.metaKeyName).toBe('meta');
    expect([...core.SEALED_META].sort()).toEqual([core.META.anchor, core.META.familyId, core.META.records, core.META.recovery, core.META.signQueue].sort());
    for (const name of ['createMetaVault', 'openMetaVault', 'sealedMetaStore', 'resealLegacyMeta']) expect(name in core, name).toBe(false);
  });
  it('exports the store constants', () => {
    expect(core.SCHEMA_VERSION).toBe(3);
    expect(core.META.counter).toBe('counter');
  });
  it('exports the stored kinds', () => {
    expect([...core.STORED_KINDS]).toEqual([4460, 1059]);
  });
  it('leaves out rule-6 internals, resolver and chain machinery, and test-only utilities', () => {
    for (const name of ['trustMeet', 'resolveBindings', 'resolveBindingsWithConflicts', 'cutJudge', 'mergeCuts', 'parseRemovalEvent', 'verifyBatch', 'verifyChain', 'cutAncestry', 'pickEvent', 'RULED_TYPES', 'insecureSeededRng', 'fixedClock', 'foldItem', 'byKey', 'isPlainObject', 'trustStored']) {
      expect(name in core, name).toBe(false);
    }
  });
});

describe('core public API (M1c)', () => {
  it('exports the M1c pipeline', () => {
    for (const name of ['rebuild']) {
      expect(typeof (core as Record<string, unknown>)[name], name).toBe('function');
    }
  });
  it('exports the export file', () => {
    for (const name of ['writeExport', 'openExport', 'readExportHeader', 'contentsFromStore']) {
      expect(typeof (core as Record<string, unknown>)[name], name).toBe('function');
    }
    expect(core.EXPORT_FORMAT).toBe(1);
    expect([...core.COVERAGE.kinds]).toEqual([...core.STORED_KINDS]);
  });
});

describe('core public API (M1c save)', () => {
  it('exports the save pipeline', () => {
    expect(typeof core.save).toBe('function');
  });
  it('exports the size-cap refusal (spec 06 §4)', () => {
    // `FactTooLarge` is a type, the `reason: 'fact-too-large'` shape of a failed save; its guard is the runtime name.
    expect(typeof core.isFactTooLarge).toBe('function');
    const failed: core.FactTooLarge = { ok: false, reason: 'fact-too-large', size: 2, cap: 1 };
    expect(core.isFactTooLarge(failed)).toBe(true);
    expect(core.isFactTooLarge({ ok: false, reason: 'refused' })).toBe(false);
  });
  it('exports mediaRefs', () => {
    expect(typeof core.mediaRefs).toBe('function');
  });
  it('leaves out the internals that write without the session lock or the candidate check (M1c final review L8)', () => {
    for (const name of ['saveMany', 'sealMany', 'admit', 'reconcile', 'applyDeletions', 'SessionInternals']) {
      expect(name in core, name).toBe(false);
    }
  });
});

describe('core public API (M1c session)', () => {
  it('exports the session', () => {
    expect(typeof core.openFathom).toBe('function');
    // `Fathom` and `FathomDeps` are types: they exist for callers at compile time only.
    const deps: core.FathomDeps | null = null;
    const session: core.Fathom | null = null;
    expect([deps, session]).toEqual([null, null]);
  });
});

describe('core public API (M1c restore)', () => {
  it('exports restore', () => {
    expect(typeof core.restore).toBe('function');
    // `RestoreResult` and `RestoreWarning` are types.
    const result: core.RestoreResult | null = null;
    const warning: core.RestoreWarning | null = null;
    expect([result, warning]).toEqual([null, null]);
  });
});

describe('core public API (M1c batching)', () => {
  it('exports batching', () => {
    for (const name of ['batchDue', 'nextBatchTemplate', 'batchQueueId']) {
      expect(typeof (core as Record<string, unknown>)[name], name).toBe('function');
    }
    expect(core.BATCH_AFTER_FACTS).toBe(200);
    expect(core.BATCH_EVERY_SEC).toBe(86_400);
  });
});

describe('core public API (M1c recovery)', () => {
  it('exports recovery', () => {
    expect(typeof core.recover).toBe('function');
    // `RecoverResult` and `SealedFact` are types; the session port and `runRecovery` stay internal.
    const result: core.RecoverResult | null = null;
    const sealed: core.SealedFact | null = null;
    expect([result, sealed]).toEqual([null, null]);
    for (const name of ['runRecovery', 'recoveryQueueIds']) expect((core as Record<string, unknown>)[name], name).toBeUndefined();
    // A round that made no progress ends `{ ok: false, reason: 'stuck:...', final: true }` (spec 02 §2 "Closing batches are chained"); `final` is part of the public result type.
    const stuck: Extract<core.RecoverResult, { ok: false }> = { ok: false, reason: 'stuck:parked:unknown-device', final: true };
    expect(stuck.final).toBe(true);
    // The session's commit and import hooks for `restore` stay internal.
    for (const name of ['SESSION_COMMIT', 'IMPORT_EXPORT_LINES']) expect((core as Record<string, unknown>)[name], name).toBeUndefined();
  });
});

describe('core public API (M2 Task 2)', () => {
  it('exports the blob, erasure and draft names (types exist at compile time only)', async () => {
    // `DraftRow` (drafts on the Store port, spec 07 §7) and `ReceiveBlobsResult` (Fathom.receiveBlobs) are types.
    const draft: core.DraftRow | null = null;
    const result: core.ReceiveBlobsResult | null = null;
    const erased: core.ErasedIds | null = null; // what `onErased` reports: event ids and blob hashes apart
    expect([draft, result, erased]).toEqual([null, null, null]);
    // The new `Fathom` and `Store` members are reachable through the public types.
    const members: (keyof core.Fathom)[] = ['blob', 'receiveBlobs', 'onErased'];
    expect(members).toHaveLength(3);
    const store = core.memoryStore();
    for (const name of ['drafts', 'draftIds', 'putDraft', 'deleteDraft'] as const) expect(typeof store[name], name).toBe('function');
    // `LedgerFact.createdAt` is part of the public ledger type (a display hint, spec 03 §6).
    const hint: Pick<core.LedgerFact, 'createdAt'> = { createdAt: 0 };
    expect(hint.createdAt).toBe(0);
  });
});
