import { describe, expect, it, vi } from 'vitest';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import * as eventFunctions from '../events/event';
import { wireJson } from '../events/wire';
import type { EventRow, ParkedRow } from '../store/store';
import { checkEpochRetention, EPOCH_HELD_MAX_BYTES, EPOCH_HELD_MAX_ROWS, EPOCH_RETENTION_MAX_OPENS, EPOCH_WRAP_MAX_BYTES, inspectEpochHeld, SOURCE_WRAPS_MAX_BYTES, SOURCE_WRAPS_MAX_ROWS } from './device-epoch-held';

const f = makeFixtureFamily(), fact = f.seal('mumPhone', 'mum', 'family', { type: 'entry', item: 'ab'.repeat(16), op: 'create', l: '1', set: { date: '2026-01-01', mode: 'write', text: 'held' } }, 1);
const outer = f.signAs('mum', { kind: 1059, created_at: 1800000000, tags: [], content: 'ciphertext' });
function row(wire = wireJson(fact), id = fact.id): EventRow { return { id, wire, kind: 1059, author: 'wrong-stored-author', v: null, c: null, authored: false, storedAt: 0 }; }
const fact4460 = (wire = wireJson(fact), id = fact.id): EventRow => ({ ...row(wire, id), kind: 4460 });
function parked(wire = wireJson(fact), id = fact.id): ParkedRow { return { id, wire, author: 'wrong-stored-author', reason: 'new', since: 0, nextRetry: null }; }
const scan = (events: EventRow[] = [], held: ParkedRow[] = []) => inspectEpochHeld({ events, parked: held }, () => {});

describe('complete held-row inspection before device epoch proof', () => {
  it('selects actual stored wire truth, including parked facts, without trusting metadata or duplicating facts', () => {
    const held = scan([row(), { ...row(wireJson(outer), outer.id), kind: 4460 }], [parked()]);
    expect(held.facts.map(event => event.id)).toEqual([fact.id]); expect(held.facts[0]!.pubkey).toBe(fact.pubkey);
    expect(held.wraps).toEqual([{ id: outer.id, wire: wireJson(outer) }]); expect([...held.known]).toEqual([fact.id, outer.id]);
  });
  it('recomputes stored event IDs and ignores malformed rows under the ordinary own-store trust rule', () => {
    const changed = JSON.stringify({ ...fact, content: fact.content + 'x' });
    const held = scan([row(changed), row('not json'), row(wireJson(fact), '00'.repeat(32))]); expect(held.facts).toEqual([]); expect(held.known.size).toBe(0);
  });
  it('counts every duplicate event and parked occurrence before touching wire getters', () => {
    const wire = vi.fn(() => { throw Error('must not inspect oversized input'); }), event = fact4460(); Object.defineProperty(event, 'wire', { get: wire });
    expect(() => scan(Array(EPOCH_HELD_MAX_ROWS + 1).fill(event))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(scan(Array(EPOCH_HELD_MAX_ROWS).fill(fact4460(' '))).facts).toEqual([]);
  });
  it('accepts exactly 32MiB and rejects the next byte before any event verification or parsing', () => {
    const verify = vi.spyOn(eventFunctions, 'trustStored'), text = wireJson(fact), padded = text + ' '.repeat(EPOCH_HELD_MAX_BYTES - text.length);
    try {
      expect(scan([fact4460(padded)]).facts.map(event => event.id)).toEqual([fact.id]); verify.mockClear();
      expect(() => scan([fact4460(padded)], [parked(' ')])).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(verify).not.toHaveBeenCalled();
    } finally { verify.mockRestore(); }
  });
  it('counts UTF8 bytes for ignored wrappers and false metadata before selecting any facts', () => {
    const verify = vi.spyOn(eventFunctions, 'trustStored'), text = '💧'.repeat(EPOCH_HELD_MAX_BYTES / 4 + 1);
    expect(text.length).toBeLessThan(EPOCH_HELD_MAX_BYTES);
    try { expect(() => scan([fact4460(text)])).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(verify).not.toHaveBeenCalled(); }
    finally { verify.mockRestore(); }
  });
  it('captures wire once and rechecks authority after callback-bearing row access', () => {
    let revoked = false; const event = row(), getter = vi.fn(() => { revoked = true; return wireJson(fact); }); Object.defineProperty(event, 'wire', { get: getter });
    const verify = vi.spyOn(eventFunctions, 'trustStored');
    try { expect(() => inspectEpochHeld({ events: [event], parked: [] }, () => { if (revoked) throw Error('stale'); })).toThrow('stale'); expect(getter).toHaveBeenCalledTimes(1); expect(verify).not.toHaveBeenCalled(); }
    finally { verify.mockRestore(); }
  });
  it('refuses mistyped local wire without string coercion', () => {
    const value = { toString: vi.fn(() => wireJson(fact)) };
    expect(() => scan([row(value as unknown as string)])).toThrow(expect.objectContaining({ reason: 'invalid-local-state' })); expect(value.toString).not.toHaveBeenCalled();
  });
  it('bounds retention across verified wrappers in events and parked, counting duplicate occurrences', () => {
    const wrap = row(wireJson(outer), outer.id), held = scan(Array(255).fill(wrap)), kept = () => true;
    expect(() => checkEpochRetention(held, { id: '11'.repeat(32), wire: wireJson(outer) }, kept)).not.toThrow();
    const full = scan(Array(255).fill(wrap), [parked(wireJson(outer), outer.id)]);
    expect(() => checkEpochRetention(full, { id: '11'.repeat(32), wire: wireJson(outer) }, kept)).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => checkEpochRetention(full, { id: outer.id, wire: wireJson(outer) }, kept)).not.toThrow();
  });
  it('accepts exactly 8MiB retained wire and refuses the next byte without truncating old wrappers', () => {
    const wire = wireJson(outer), padded = wire + ' '.repeat(EPOCH_WRAP_MAX_BYTES - wire.length - 1), held = scan([row(padded, outer.id)]);
    expect(() => checkEpochRetention(held, { id: '11'.repeat(32), wire: ' ' }, () => true)).not.toThrow();
    expect(() => checkEpochRetention(held, { id: '11'.repeat(32), wire: '  ' }, () => true)).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(held.wraps[0]!.wire).toBe(padded);
  });
  it('captures the row arrays once before bounding their actual occurrences', () => {
    const getter = vi.fn().mockReturnValueOnce([]).mockReturnValue(Array(EPOCH_HELD_MAX_ROWS + 1).fill(fact4460(' ')));
    const input = { get events() { return getter(); }, parked: [] as ParkedRow[] };
    const held = inspectEpochHeld(input, () => {}); expect(held.facts).toEqual([]); expect(getter).toHaveBeenCalledTimes(1);
  });
  it('counts mutation by a later top-level getter before reading any row wire', () => {
    const events: EventRow[] = [], wire = vi.fn(() => ' '), event = fact4460(); Object.defineProperty(event, 'wire', { get: wire });
    const input = { events, get parked() { events.push(...Array(EPOCH_HELD_MAX_ROWS + 1).fill(event)); return []; } };
    expect(() => inspectEpochHeld(input, () => {})).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(wire).not.toHaveBeenCalled();
  });
  it('does not use a caller-controlled array iterator to bypass the captured occurrence count', () => {
    const events = [fact4460(' ')], iterator = vi.fn(() => Array<EventRow>(EPOCH_HELD_MAX_ROWS + 1).fill(fact4460(' ')).values()); events[Symbol.iterator] = iterator;
    expect(inspectEpochHeld({ events, parked: [] }, () => {}).facts).toEqual([]); expect(iterator).not.toHaveBeenCalled();
  });
  it('sets wraps apart from the limits: past them only the store itself is too large', () => {
    expect(scan(Array(EPOCH_HELD_MAX_ROWS + 1).fill(row(wireJson(outer), outer.id))).wraps).toHaveLength(EPOCH_HELD_MAX_ROWS + 1);
    const big = row(wireJson(outer) + ' '.repeat(EPOCH_HELD_MAX_BYTES), outer.id); expect(scan([big]).facts).toEqual([]);
    expect(() => scan(Array(SOURCE_WRAPS_MAX_ROWS + 1).fill(row(wireJson(outer), outer.id)))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
    expect(() => scan(Array(Math.ceil(SOURCE_WRAPS_MAX_BYTES / EPOCH_HELD_MAX_BYTES) + 1).fill(big))).toThrow(expect.objectContaining({ reason: 'scope-too-large' }));
  });
  it('a row claiming to be a wrap whose wire is a fact is still read as a fact', () => {
    expect(scan([row()]).facts.map(event => event.id)).toEqual([fact.id]);
  });
  it('retention opens nothing while the store holds less than the limits, and only what must be kept counts past them', () => {
    const wrap = row(wireJson(outer), outer.id), incoming = { id: '11'.repeat(32), wire: wireJson(outer) }, none = vi.fn(() => false), all = vi.fn(() => true);
    expect(() => checkEpochRetention(scan(Array(255).fill(wrap)), incoming, none)).not.toThrow(); expect(none).not.toHaveBeenCalled();
    expect(() => checkEpochRetention(scan(Array(1000).fill(wrap)), incoming, none)).not.toThrow(); expect(none).toHaveBeenCalledTimes(1000);
    expect(() => checkEpochRetention(scan(Array(1000).fill(wrap)), incoming, all)).toThrow(expect.objectContaining({ reason: 'scope-too-large' })); expect(all).toHaveBeenCalledTimes(256);
  });
  it('retention stops looking past its work bound and keeps the delivery', () => {
    const none = vi.fn(() => false), wrap = row(wireJson(outer), outer.id);
    expect(() => checkEpochRetention(scan(Array(EPOCH_RETENTION_MAX_OPENS + 50).fill(wrap)), { id: '11'.repeat(32), wire: wireJson(outer) }, none)).not.toThrow();
    expect(none).toHaveBeenCalledTimes(EPOCH_RETENTION_MAX_OPENS);
  });
});
