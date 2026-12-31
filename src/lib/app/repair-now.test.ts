import { describe, expect, it } from 'vitest';
import type { ExplicitFactRepairResult } from './fact-repair';
import type { ExplicitMediaRepairResult } from './media-repair';
import { repairNow, repairUnfinished } from './repair-now';

const A = 'wss://a.example', B = 'wss://b.example', M1 = 'https://one.example', M2 = 'https://two.example', RECORD = 'e'.repeat(64);
const ok = { state: 'ok' as const, attempts: 0, nextAt: null };
const target = (id: string) => ({ id, url: id, aliases: [id] });
const blob = (ref: string, relays: Record<string, typeof ok> = {}, localBytes = true) => ({ row: { id: `blob:${ref}`, type: 'blob', ref, relays, createdAt: 1 }, media: { kind: 'uploadable', localBytes, accepted: [] } });
const facts = (kind: 'finished' | 'stopped' | 'refused', selected = 0, accepted = 0) => ({ kind, progress: { selected, accepted } }) as unknown as ExplicitFactRepairResult;
const media = (accepted: number, errors = 0, httpStatus?: number) => ({ kind: 'finished', progress: { accepted, errors, refused: httpStatus === undefined ? 0 : 1 }, ...(httpStatus === undefined ? {} : { httpStatus }) }) as unknown as ExplicitMediaRepairResult;

function session(options: { mode?: 1 | 2; rows?: unknown[]; seed?: () => unknown; facts?: (relay: number) => ExplicitFactRepairResult | Promise<ExplicitFactRepairResult>; media?: (endpoint: string, sha256: string) => ExplicitMediaRepairResult } = {}) {
  const calls: string[] = [], state = { closed: false, record: RECORD, cancelled: 0, running: 0, most: 0 };
  const operation = <T>(value: T | Promise<T>) => {
    state.running++; state.most = Math.max(state.most, state.running);
    const result = Promise.resolve(value), settled = result.then(() => Promise.resolve()).then(() => { state.running--; });
    return { result, settled, cancel() { state.cancelled++; } };
  };
  const core = { snapshot: () => ({ ledger: { record: { eventId: state.record } } }),
    seedOutboxHistory: async (input: { expectedRecord: string }) => { expect(input.expectedRecord).toBe(RECORD); return options.seed?.() ?? { kind: 'unchanged', inserted: { events: 0, blobs: 0 }, more: false }; },
    outbox: () => ({ read: async () => ({ configuration: { mode: options.mode ?? 2, revision: 'c', relays: [target(A), target(B)], media: [target(M1), target(M2)] }, rows: options.rows ?? [] }) }) };
  const value = { get closed() { return state.closed; }, fathom: () => core,
    repairFacts(input: unknown, relay: number) { expect(input).toEqual({ discloseHeldFactIdsAndTimes: true, publishMissingFactCiphertext: true }); calls.push(`facts ${relay}`); return operation(options.facts?.(relay) ?? facts('finished')); },
    repairMedia(input: { expectedRecord: string; configurationRevision: string; endpoint: string; sha256: string }) {
      expect(input).toMatchObject({ expectedRecord: RECORD, configurationRevision: 'c', publishHeldMediaCiphertext: true });
      calls.push(`media ${input.endpoint} ${input.sha256}`); return operation(options.media?.(input.endpoint, input.sha256) ?? media(1)); },
  } as unknown as Parameters<typeof repairNow>[0];
  return { value, calls, state };
}

describe('repair on demand (spec 05 §6)', () => {
  it('compares with every relay in turn, then sends each held photo to each server that has not taken it, one at a time', async () => {
    const s = session({ rows: [blob('p1', { [M1]: ok }), blob('p2'), blob('p3', {}, false)], facts: relay => relay === 0 ? facts('finished', 3, 2) : facts('finished', 1, 1) });
    expect(await repairNow(s.value, new AbortController().signal)).toEqual({ relays: 2, checked: 2, facts: 3, factsLeft: 1, mediaMissing: 3, mediaSent: 3, mediaTooLarge: 0, mediaFailed: 0, mediaSending: false, endedEarly: false });
    expect(s.calls).toEqual(['facts 0', 'facts 1', `media ${M2} p1`, `media ${M1} p2`, `media ${M2} p2`]); expect(s.state.most).toBe(1);
  });

  it('puts what this device has come to hold since the profile opened in the queue first, to the end, so a fetched photo is not passed over', async () => {
    const rows: unknown[] = [blob('p1', { [M1]: ok, [M2]: ok })], waiting = [blob('p2'), blob('p3', { [M1]: ok })];
    const s = session({ rows, seed: () => { rows.push(waiting.shift()); return { kind: 'committed', inserted: { events: 0, blobs: 1 }, more: waiting.length > 0 }; } });
    expect(await repairNow(s.value, new AbortController().signal)).toMatchObject({ mediaMissing: 3, mediaSent: 3, endedEarly: false });
    expect(s.calls.filter(call => call.startsWith('media'))).toEqual([`media ${M1} p2`, `media ${M2} p2`, `media ${M2} p3`]);
  });

  it.each([{ kind: 'refused', reason: 'storage-error' }, { kind: 'committed', inserted: { events: 0, blobs: 0 }, more: true }])('says the check was not finished when the queue could not be prepared ($kind), and still sends what is in it', async answer => {
    const s = session({ rows: [blob('p1')], seed: () => answer }), result = await repairNow(s.value, new AbortController().signal);
    expect(result).toMatchObject({ mediaMissing: 2, mediaSent: 2, endedEarly: true }); expect(repairUnfinished(result!)).toBe(true);
  });

  it('does not count a relay that could not be compared, and gives up on a media server that does not answer', async () => {
    const s = session({ rows: [blob('p1'), blob('p2')], facts: relay => facts(relay === 0 ? 'stopped' : 'finished'), media: endpoint => endpoint === M1 ? media(0, 1) : media(1) });
    expect(await repairNow(s.value, new AbortController().signal)).toEqual({ relays: 2, checked: 1, facts: 0, factsLeft: 0, mediaMissing: 4, mediaSent: 2, mediaTooLarge: 0, mediaFailed: 1, mediaSending: false, endedEarly: false });
    expect(s.calls.filter(call => call.startsWith('media'))).toEqual([`media ${M1} p1`, `media ${M2} p1`, `media ${M2} p2`]);
  });

  it('sends nothing more to a server that refuses, except where it refused one file for its size; a busy upload slot says nothing of the server', async () => {
    const s = session({ rows: [blob('p1'), blob('p2'), blob('p3')], media: endpoint => endpoint === M1 ? media(0, 0, 402) : media(0, 0, 413) });
    expect(await repairNow(s.value, new AbortController().signal)).toMatchObject({ mediaMissing: 6, mediaSent: 0, mediaTooLarge: 3 });
    expect(s.calls.filter(call => call.startsWith('media'))).toEqual([`media ${M1} p1`, `media ${M2} p1`, `media ${M2} p2`, `media ${M2} p3`]);
  });

  it.each([{ kind: 'blocked', reason: 'attempt-in-flight', progress: { accepted: 0, errors: 0, refused: 0 } }, { ...media(0), slotBusy: true }])('leaves the photos to the publish lane while it is sending them ($kind), and says so', async busy => {
    const s = session({ rows: [blob('p1'), blob('p2')], media: () => busy as unknown as ExplicitMediaRepairResult });
    const result = await repairNow(s.value, new AbortController().signal);
    expect(result).toMatchObject({ mediaSending: true, endedEarly: false }); expect(s.calls.filter(call => call.startsWith('media'))).toHaveLength(1);
    expect(repairUnfinished(result!)).toBe(false);
  });

  it('still says it is unfinished when a server refused before the publish lane was found sending', async () => {
    const s = session({ rows: [blob('p1')], media: endpoint => endpoint === M1 ? media(0, 0, 402) : { ...media(0), slotBusy: true } as unknown as ExplicitMediaRepairResult });
    const result = await repairNow(s.value, new AbortController().signal);
    expect(result).toMatchObject({ mediaSending: true }); expect(repairUnfinished(result!)).toBe(true);
  });

  it('does not ask to try again later for a file a server says is too large', async () => {
    const s = session({ rows: [blob('p1')], media: endpoint => endpoint === M1 ? media(0, 0, 413) : media(1) });
    const result = await repairNow(s.value, new AbortController().signal);
    expect(result).toMatchObject({ mediaMissing: 2, mediaSent: 1, mediaTooLarge: 1 }); expect(repairUnfinished(result!)).toBe(false);
  });

  it('runs nothing on a device-only family or a closed profile, and stops when the family record moves', async () => {
    const alone = session({ mode: 1 }); expect(await repairNow(alone.value, new AbortController().signal)).toBeNull(); expect(alone.calls).toEqual([]);
    const closed = session(); closed.state.closed = true; expect(await repairNow(closed.value, new AbortController().signal)).toBeNull();
    const moved = session({ rows: [blob('p1')], facts: () => { moved.state.record = 'f'.repeat(64); return facts('finished'); } });
    expect(await repairNow(moved.value, new AbortController().signal)).toMatchObject({ checked: 1, mediaSent: 0, endedEarly: true }); expect(moved.calls).toEqual(['facts 0']);
  });

  it('says the check was not finished when the family record moved after the last relay, so no photo was looked at', async () => {
    const s = session({ rows: [blob('p1')], facts: relay => { if (relay === 1) s.state.record = 'f'.repeat(64); return facts('finished'); } });
    const result = await repairNow(s.value, new AbortController().signal);
    expect(result).toEqual({ relays: 2, checked: 2, facts: 0, factsLeft: 0, mediaMissing: 0, mediaSent: 0, mediaTooLarge: 0, mediaFailed: 0, mediaSending: false, endedEarly: true }); expect(repairUnfinished(result!)).toBe(true);
    const whole = session({ rows: [blob('p1')] }); expect(repairUnfinished((await repairNow(whole.value, new AbortController().signal))!)).toBe(false);
  });

  it('cancels the operation under way when the panel goes, and starts no other', async () => {
    const leaving = new AbortController(); let answer!: (value: ExplicitFactRepairResult) => void;
    const s = session({ rows: [blob('p1')], facts: () => new Promise(resolve => { answer = resolve; }) }), run = repairNow(s.value, leaving.signal);
    for (let i = 0; i < 5; i++) await Promise.resolve(); leaving.abort(); expect(s.state.cancelled).toBe(1);
    answer(facts('refused')); expect(await run).toMatchObject({ checked: 0 }); expect(s.calls).toEqual(['facts 0']);
  });
});
