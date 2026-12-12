import { afterEach, describe, expect, it, vi } from 'vitest';
import { catchUpRig, writtenFacts, type FakeRelayOptions } from '../../../test/fixtures/catch-up-relay';
import { NOW } from '../../../test/fixtures/runtime-outbox';
import { pageEntry, PAGE_LIMIT } from './catch-up-paging';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const AGO = NOW - 100_000;
const paged = (delivery: FakeRelayOptions['delivery'], idle = false) => catchUpRig(cleanup, h => writtenFacts(h, 100, AGO), { negentropy: 'refuses', delivery, idle });

describe('a page counts what the Core took, through the real receive path and the real Core limit (spec 05 §6)', { timeout: 120_000 }, () => {
  it.each(['steady', 'trickle', 'burst'] as const)('%s: the batch that reaches the limit counts for the wires the Core took', async delivery => {
    const rig = await paged(delivery, true), seen: string[] = [];
    const stop = await rig.body.paging!.page(0, { since: 0, limit: PAGE_LIMIT }, wires => { for (const wire of wires) seen.push(pageEntry(wire)!.id); }, new AbortController().signal);
    expect(stop).toBe('read');
    const newest = [...rig.relay.events].sort((a, b) => b.created_at - a.created_at).slice(0, PAGE_LIMIT).map(event => event.id);
    expect(seen).toEqual(newest);
    expect([...await rig.held()].filter(id => newest.includes(id))).toHaveLength(PAGE_LIMIT);
  });

  it.each([[2, 2], [0, 0]])('a batch the Core stops after %i wires counts those and no more', async (takes, counted) => {
    const rig = await paged('burst', true), seen: string[] = [], open = rig.core.openFiniteFactReceive.bind(rig.core);
    vi.spyOn(rig.core, 'openFiniteFactReceive').mockImplementation(async input => {
      const opened = await open(input); if (opened.kind !== 'ready') return opened;
      let n = 0;
      return { kind: 'ready', operation: { ...opened.operation, ingest: async wire => n++ < takes ? opened.operation.ingest(wire)
        : { kind: 'refused', reason: 'budget-exhausted', progress: { attempted: n, attemptedBytes: 0, admitted: 0, dropped: 0 } } } };
    });
    const stop = await rig.body.paging!.page(0, { since: 0, limit: PAGE_LIMIT }, wires => { for (const wire of wires) seen.push(pageEntry(wire)!.id); }, new AbortController().signal);
    expect(stop).toBe('cut');
    expect(seen).toHaveLength(counted);
  });

  it('a pass of a paged relay moves a full page at a time, not a row at a time, and ends with every fact held', async () => {
    const rig = await paged('steady');
    // The rig's first pass has run: 100 rows take four pages, well inside one pass of sixteen.
    const held = await rig.held();
    expect(rig.relay.events.every(event => held.has(event.id))).toBe(true);
    expect(rig.relay.log.reqs.filter(req => (req['kinds'] as number[]).includes(4460)).length).toBeLessThanOrEqual(6);
  });

  it('one batch holding a whole page does not end the sweep and lift its lower bound over rows never read', async () => {
    const rig = await paged('burst');
    const held = await rig.held();
    expect(rig.relay.events.every(event => held.has(event.id))).toBe(true);
  });
});
