import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { isPlainObject } from '../facts/content';
import { HEX64 } from '../bytes';
import { currentWriteEpoch, parseVaultConfig } from '../keys/ring-metadata';
import { epochId, parseEpochId, rootFingerprint } from '../keys/vault';
import { OpeningScope } from '../opening';
import { captureSourceEpochMetadata, EPOCH_FANOUT_CONFIG_MAX_BYTES, EpochFanoutMetadataError } from './epoch-fanout-metadata';

const f = makeFixtureFamily(), vault = f.vaults.mum, entry = f.record.vaults.find(value => value.vaultId === vault.vaultId)!;
const tier = vault.tiers.family!, fp = rootFingerprint(vault.root), nextRoot = 'ab'.repeat(32), nextFp = rootFingerprint(nextRoot);
const id = (n: number, root = vault.root) => epochId(n, root);
const ep = (n: number, root = vault.root) => ({ id: id(n, root), root_fp: rootFingerprint(root) });
const config = () => ({ vault: vault.vaultId, tiers: { [tier]: { epochs: [] as unknown[] } } });
const capture = (raw?: unknown, check = () => {}) => captureSourceEpochMetadata(entry, raw, check);
const invalid = { reason: 'invalid-local-state' }, oversized = { reason: 'scope-too-large' };

describe('owned source family metadata for complete epoch staging', () => {
  it('keeps first-epoch fallback and uses the canonical successor/current-write rules', () => {
    expect(capture()).toMatchObject({ currentRoot: fp, roots: [fp], epochs: [id(1, vault.root)] });
    const raw = { ...config(), roots: { [fp]: { current: false, n: 1 }, [nextFp]: { current: true, n: 2 } } };
    raw.tiers[tier]!.epochs = [ep(9), ep(4, nextRoot), ep(2, nextRoot)];
    const owned = capture(raw);
    expect(owned.currentRoot).toBe(nextFp);
    expect(owned.epochs).toEqual([id(1, nextRoot), id(1, vault.root)].sort().concat([id(2, nextRoot), id(4, nextRoot), id(9, vault.root)]));
    expect(currentWriteEpoch(tier, owned.currentRoot, owned.config, [id(8), id(5, nextRoot)], parseEpochId)).toBe(id(5, nextRoot));
    raw.tiers[tier]!.epochs.length = 0; raw.roots[nextFp]!.n = 99;
    expect(currentWriteEpoch(tier, owned.currentRoot, owned.config, [], parseEpochId)).toBe(id(4, nextRoot));
  });

  it('does not let a successor tie or an old high-n epoch choose a current root', () => {
    const other = 'cd'.repeat(32), otherFp = rootFingerprint(other);
    const raw = { ...config(), roots: { [nextFp]: { current: true, n: 2 }, [otherFp]: { current: true, n: 2 } } };
    raw.tiers[tier]!.epochs = [ep(7, nextRoot), ep(99, other), ep(3)];
    const owned = capture(raw);
    expect(owned.currentRoot).toBe(fp);
    expect(currentWriteEpoch(tier, owned.currentRoot, owned.config, [], parseEpochId)).toBe(id(3, vault.root));
    expect(new Set(owned.epochs)).toEqual(new Set([id(1, vault.root), id(1, nextRoot), id(1, other), id(7, nextRoot), id(99, other), id(3)]));
  });

  it.each([null, 5, [], {}, { vault: 'other', tiers: {} }, { vault: vault.vaultId, tiers: [] }])('refuses malformed present config instead of falling back (%j)', raw => {
    expect(() => capture(raw)).toThrow(expect.objectContaining(invalid));
  });

  it.each([
    { roots: [] }, { roots: { broken: {} } }, { roots: { [fp]: null } },
    { roots: { [fp]: { current: 'true', n: 2 } } },
  ])('refuses malformed declared root metadata (%j)', patch => {
    expect(() => capture({ ...config(), ...patch })).toThrow(expect.objectContaining(invalid));
  });

  // Spec 04 §6 "Which root notes count": such a note is none, and holds nothing else up.
  it.each([{ current: true }, { current: true, n: 0 }, { n: 1.5 }, { current: true, n: Number.MAX_SAFE_INTEGER + 1 }])('passes over the note of a root whose number none can have (%j)', note => {
    const owned = capture({ ...config(), roots: { [nextFp]: note } });
    expect([owned.currentRoot, owned.epochs.includes(id(1))]).toEqual([fp, true]);
  });

  it.each([null, [], { name: 'private' }, { epochs: 'not-array' }, { epochs: [null] }, { epochs: [{ id: 'e01-12345678', root_fp: fp }] }, { epochs: [{ id: id(2), root_fp: nextFp }] }])('refuses a declared family history ordinary tolerant loading would skip (%j)', bad => {
    const raw = { ...config(), tiers: { [tier]: bad } };
    expect(parseVaultConfig(raw, entry.vaultId, new Set([tier]), { HEX64, isPlainObject, parseEpochId })).not.toBeNull();
    expect(() => capture(raw)).toThrow(expect.objectContaining(invalid));
  });

  it('allows an absent family declaration and unrelated tier history while preserving named root promises', () => {
    const raw = { vault: entry.vaultId, roots: { [nextFp]: {} }, tiers: { [vault.tiers.private!]: { epochs: 'not-a-family-declaration' } } };
    const owned = capture(raw);
    expect(owned.currentRoot).toBe(fp); expect(new Set(owned.epochs)).toEqual(new Set([id(1), id(1, nextRoot)]));
  });

  it('takes a config with more than 256 epochs, also the same one again and again: a sender leaves out what is too many', () => {
    const raw = config(); raw.tiers[tier]!.epochs = Array.from({ length: 300 }, () => ep(2));
    expect(capture(raw).epochs).toEqual([id(1), id(2)]);
  });

  it('bounds root/tier dictionary entries before canonical projection, including irrelevant keys', () => {
    const roots: Record<string, unknown> = {};
    for (let n = 0; n < 256; n++) roots[fp.slice(0, 8) + n.toString(16).padStart(56, '0')] = {};
    expect(capture({ ...config(), roots }).epochs).toEqual([id(1)]);
    roots['bad-257th'] = {}; expect(() => capture({ ...config(), roots })).toThrow(expect.objectContaining(oversized));
    const tiers: Record<string, unknown> = {};
    for (let n = 0; n < 256; n++) tiers[n.toString(16).padStart(32, '0')] = {};
    expect(capture({ vault: entry.vaultId, tiers }).epochs).toEqual([id(1)]);
    tiers['bad-257th'] = {}; expect(() => capture({ vault: entry.vaultId, tiers })).toThrow(expect.objectContaining(oversized));
  });

  it('names every epoch the config has, past 256 too, and never drops a first one', () => {
    const raw = config(); raw.tiers[tier]!.epochs = Array.from({ length: 299 }, (_, n) => ep(n + 2));
    expect(capture(raw).epochs).toHaveLength(300); expect(capture(raw).epochs[0]).toBe(id(1));
  });

  it.each(['ascii', 'unicode', 'escaped', 'unpaired'] as const)('counts exact encoded JSON bytes at the 65536 boundary (%s)', style => {
    const unit = style === 'ascii' ? 'x' : style === 'unicode' ? '🌊' : style === 'escaped' ? '\n' : '\ud800';
    const raw = { ...config(), note: '' };
    const overhead = new TextEncoder().encode(JSON.stringify(raw)).length;
    const width = new TextEncoder().encode(JSON.stringify(unit)).length - 2;
    const count = Math.floor((EPOCH_FANOUT_CONFIG_MAX_BYTES - overhead) / width);
    raw.note = unit.repeat(count) + 'x'.repeat(EPOCH_FANOUT_CONFIG_MAX_BYTES - overhead - count * width);
    expect(new TextEncoder().encode(JSON.stringify(raw)).length).toBe(EPOCH_FANOUT_CONFIG_MAX_BYTES);
    expect(capture(raw).epochs).toEqual([id(1)]);
    raw.note += 'x'; expect(() => capture(raw)).toThrow(expect.objectContaining(oversized));
  });

  it('counts every decoded position/property before cloning an over-budget tree', () => {
    // Base config has9 visits; adding extra costs2, then each indexed null costs2:4095 is allowed,4097 is refused.
    const raw = { ...config(), extra: Array(2042).fill(null) };
    expect(capture(raw).epochs).toEqual([id(1)]);
    raw.extra.push(null); expect(() => capture(raw)).toThrow(expect.objectContaining(oversized));
  });

  it('admits 32 container levels and rejects the 33rd without recursion overflow', () => {
    let extra: unknown = 0;
    for (let n = 0; n < 31; n++) extra = [extra];
    expect(capture({ ...config(), extra }).epochs).toEqual([id(1)]);
    expect(() => capture({ ...config(), extra: [extra] })).toThrow(expect.objectContaining(oversized));
  });

  it.each(['accessor', 'toJSON', 'sparse', 'prototype', 'array-prototype', 'cycle', 'undefined', 'nonfinite', 'bigint'] as const)('refuses non-JSON capture shapes without executing code (%s)', fault => {
    const raw: Record<string, unknown> = config(), called = vi.fn(() => { throw Error('must not execute'); });
    if (fault === 'accessor') Object.defineProperty(raw, 'extra', { get: called, enumerable: true });
    if (fault === 'toJSON') raw.toJSON = called;
    if (fault === 'sparse') raw.extra = Array(1);
    if (fault === 'prototype') raw.extra = Object.create({ hidden: true });
    if (fault === 'array-prototype') raw.extra = Object.setPrototypeOf([], Object.create(Array.prototype));
    if (fault === 'cycle') raw.extra = raw;
    if (fault === 'undefined') raw.extra = undefined;
    if (fault === 'nonfinite') raw.extra = Infinity;
    if (fault === 'bigint') raw.extra = 1n;
    expect(() => capture(raw)).toThrow(expect.objectContaining(invalid)); expect(called).not.toHaveBeenCalled();
  });

  it('owns array entries by index without running a caller iterator', () => {
    const raw = config(), called = vi.fn(() => { throw Error('iterator must not run'); });
    raw.tiers[tier]!.epochs = [ep(2)]; raw.tiers[tier]!.epochs[Symbol.iterator] = called;
    expect(capture(raw).epochs).toEqual([id(1), id(2)]); expect(called).not.toHaveBeenCalled();
  });

  it('owns an array length through its data descriptor without invoking a proxy get trap', () => {
    const raw = config(), get = vi.fn(() => { throw Error('source property get must not run'); });
    raw.tiers[tier]!.epochs = new Proxy([ep(2)], { get });
    expect(capture(raw).epochs).toEqual([id(1), id(2)]); expect(get).not.toHaveBeenCalled();
  });

  it('rejects a nonnumeric descriptor length before any valueOf callback', () => {
    const raw = config(), valueOf = vi.fn(() => { throw Error('coercion must not run'); });
    raw.tiers[tier]!.epochs = new Proxy([], { getOwnPropertyDescriptor(target, name) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, name);
      return name === 'length' ? { ...descriptor!, value: { valueOf } } : descriptor;
    } });
    expect(() => capture(raw)).toThrow(expect.objectContaining(invalid)); expect(valueOf).not.toHaveBeenCalled();
  });

  it('checks cancellation before admission and throughout metadata traversal', () => {
    const scope = new OpeningScope(); scope.cancel();
    expect(() => capture(config(), () => scope.check())).toThrow(expect.objectContaining({ name: 'AbortError' }));
    const active = new OpeningScope(); let checks = 0;
    expect(() => capture(config(), () => { if (++checks === 8) active.cancel(); active.check(); })).toThrow(expect.objectContaining({ name: 'AbortError' }));
    expect(checks).toBe(8);
  });

  it('returns a fixed metadata diagnostic for invalid source mapping', () => {
    expect(() => captureSourceEpochMetadata({ ...entry, tiers: {} }, undefined, () => {})).toThrow(EpochFanoutMetadataError);
  });
});
