import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDeterministic } from '../../../test/deterministic-sign';
import { catchUpRig, writtenFacts } from '../../../test/fixtures/catch-up-relay';
import { NOW } from '../../../test/fixtures/runtime-outbox';
import type { VerifiedEvent } from '../core';
import { newDeviceKey } from '../core/events/fact-event';
import { insecureSeededRng } from '../core/ports';

/** Spec 05 §6, the rule: rows that can be stored go on and count; only filter contradictions, bounds and transport stop. A fake relay answering through the Worker's real
 * query code, over the real coordinator, live lane, Core and its limit. One signed row from a device in the filter, whatever else is wrong with it, must not stop that relay's
 * catch-up: it matches the relay's filter, so a comparison finds it missing and a page holds it, every pass for ever. */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const AGO = NOW - 100_000, TOP = AGO + 50_000;

type World = Parameters<typeof writtenFacts>[0] & { s: { fx: { vaults: { dad: { tiers: { family?: string } } }; devices: { dadPhone: { secretKey: Uint8Array }; mumPhone: { pubkey: string } } } } };
const shapes: Record<string, (tier: string) => { tags: string[][]; content?: string; created_at?: number }> = {
  'an extra tag': tier => ({ tags: [['v', tier], ['c', '999999'], ['x', 'y']] }),
  'its tags reversed': tier => ({ tags: [['c', '999999'], ['v', tier]] }),
  'a bad counter': tier => ({ tags: [['v', tier], ['c', 'abc']] }),
  'too many tags (40)': tier => ({ tags: [['v', tier], ['c', '999999'], ...Array.from({ length: 38 }, (_, n) => ['x', String(n)])] }),
  'one tag of 130 values': tier => ({ tags: [['v', tier], ['c', '999999'], ['x', ...Array.from({ length: 129 }, (_, n) => String(n))]] }),
  'oversize content': tier => ({ tags: [['v', tier], ['c', '999999']], content: 'x'.repeat(262_145) }),
  'an unsafe date': tier => ({ tags: [['v', tier], ['c', '999999']], created_at: 1e16 }),
  'a negative date': tier => ({ tags: [['v', tier], ['c', '999999']], created_at: -1 }),
};
const poison = (h: World, shape: (tier: string) => { tags: string[][]; content?: string; created_at?: number }): VerifiedEvent => {
  const fx = h.s.fx;
  return signDeterministic({ kind: 4460, created_at: TOP, content: 'x', ...shape(fx.vaults.dad.tiers.family!) }, fx.devices.dadPhone.secretKey);
};

describe('a malformed row on a relay', () => {
  it.each(Object.keys(shapes))('20 real facts and a row with %s: a compared relay ends in agreement holding all 20', async name => {
    let real: VerifiedEvent[] = [];
    const rig = await catchUpRig(cleanup, h => { real = writtenFacts(h, 20, AGO); return [...real, poison(h, shapes[name]!)]; });
    for (let pass = 0; pass < 2; pass++) await rig.pass();
    const held = await rig.held();
    expect(real.filter(event => held.has(event.id)).length).toBe(20);
    expect(rig.relay.events.length).toBe(21);
    expect(held.has(rig.relay.events[20]!.id)).toBe(false);
    expect(rig.verdicts).toEqual(['agreed', 'agreed', 'agreed']);
    expect(rig.passes.at(-1)).toBe(true);
    expect(rig.h.errors).toEqual([]);
  });

  it.each(Object.keys(shapes))('20 real facts and a row with %s: a paged relay holds all 20 and its sweep ends', async name => {
    let real: VerifiedEvent[] = [];
    const rig = await catchUpRig(cleanup, h => { real = writtenFacts(h, 20, AGO); return [...real, poison(h, shapes[name]!)]; }, { negentropy: 'refuses' });
    for (let pass = 0; pass < 2; pass++) await rig.pass();
    const held = await rig.held();
    expect(real.filter(event => held.has(event.id)).length).toBe(20);
    const cursor = rig.saved().facts['wss://relay.example']!;
    expect(cursor['since']).toBeGreaterThan(AGO);
    expect(cursor['until']).toBeUndefined();
    expect(rig.h.errors).toEqual([]);
  });

  it('a row among the real facts, not above them: the paged sweep carries on past it', async () => {
    let real: VerifiedEvent[] = [];
    const rig = await catchUpRig(cleanup, h => { real = writtenFacts(h, 20, AGO); return [...real, poison(h, tier => ({ tags: [['v', tier], ['c', '999999'], ['x', 'y']], created_at: AGO + 9 }))]; }, { negentropy: 'refuses' });
    await rig.pass();
    const held = await rig.held();
    expect(real.filter(event => held.has(event.id)).length).toBe(20);
  });

  it('32 rows with an unsafe date above 20 real facts, on a paged relay: all 20 arrive and the panel is never told "checked" before they do; a compared relay agrees', async () => {
    const flood = (h: World) => Array.from({ length: 32 }, (_, n) => poison(h, tier => ({ tags: [['v', tier], ['c', String(9_000 + n)]], created_at: 1e16 + 2_000 * n })));
    let real: VerifiedEvent[] = [];
    const paged = await catchUpRig(cleanup, h => { real = writtenFacts(h, 20, AGO); return [...real, ...flood(h)]; }, { negentropy: 'refuses' });
    const heldPaged = await paged.held();
    expect(real.filter(event => heldPaged.has(event.id)).length).toBe(20);
    expect(paged.checks.length).toBeGreaterThan(0);
    expect(paged.checks.filter(check => check.checkedAtSec !== null).length).toBe(1);
    expect(paged.checks.at(-1)).toMatchObject({ checkedAtSec: NOW, paged: true });
    expect(paged.h.errors).toEqual([]);
    const compared = await catchUpRig(cleanup, h => { real = writtenFacts(h, 20, AGO); return [...real, ...flood(h)]; });
    const heldCompared = await compared.held();
    expect(real.filter(event => heldCompared.has(event.id)).length).toBe(20);
  });

  it('a row each pass costs one fetch and no more, and is never stored: the poison stays a difference for ever', async () => {
    const rig = await catchUpRig(cleanup, h => [...writtenFacts(h, 2, AGO), poison(h, shapes['an extra tag']!)]);
    const fetches = () => rig.relay.log.reqs.filter(filter => (filter['kinds'] as number[]).includes(4460) && filter['ids'] !== undefined).length;
    const before = fetches();
    await rig.pass();
    expect(fetches()).toBe(before + 1);
    expect((await rig.held()).has(rig.relay.events[2]!.id)).toBe(false);
    expect((await rig.parked()).has(rig.relay.events[2]!.id)).toBe(false);
  });
});

/** Anyone can address a wrap to this device: all it takes is the device's public key. A stranger's wrap is never a reason to stop reading the wraps below it. */
describe('a stranger\'s malformed wraps to this device', () => {
  const stranger = newDeviceKey(insecureSeededRng('catch-up-malformed-stranger')), second = 'ab'.repeat(32);
  const wrap = (h: World, options: { created_at: number; content: string; tags?: string[][] }): VerifiedEvent => {
    const device = h.s.fx.devices.mumPhone.pubkey;
    return signDeterministic({ kind: 1059, tags: [['p', device]], ...options }, stranger.secretKey);
  };
  const secondP = (h: World, n: number, from = AGO): VerifiedEvent => wrap(h, { created_at: from + n, content: 'junk ' + n, tags: [['p', h.s.fx.devices.mumPhone.pubkey], ['p', second]] });
  const wrapsCursor = (rig: { saved(): unknown }) => (rig.saved() as { wraps: Record<string, { since: number; until?: number }> }).wraps['wss://relay.example']!;

  it.each([1, 100, 600])('%d wraps with a second recipient: the sweep carries on and a real wrap below them arrives', async count => {
    let real: VerifiedEvent | null = null;
    const rig = await catchUpRig(cleanup, h => { real = wrap(h, { created_at: AGO - 10, content: 'real' }); return [...Array.from({ length: count }, (_, n) => secondP(h, n)), real]; });
    await rig.pass();
    expect((await rig.held()).has(real!.id)).toBe(true);
    expect(wrapsCursor(rig).since).toBeGreaterThan(AGO - 10);
    expect(rig.h.errors).toEqual([]);
  });

  it('32 wraps with an unsafe date, that no page can count: the sweep is not fooled into ending, and a real wrap below them arrives', async () => {
    let real: VerifiedEvent | null = null;
    const rig = await catchUpRig(cleanup, h => { real = wrap(h, { created_at: AGO - 10, content: 'real' }); return [...Array.from({ length: 32 }, (_, n) => wrap(h, { created_at: 1e16 + 2000 * n, content: 'unsafe ' + n })), real]; });
    await rig.pass();
    expect((await rig.held()).has(real!.id)).toBe(true);
    expect(wrapsCursor(rig).since).toBeGreaterThan(AGO - 20);
    expect(rig.h.errors).toEqual([]);
  });

  it('the first page of the wraps and the first page of the facts carry the same ceiling', async () => {
    const rig = await catchUpRig(cleanup, h => writtenFacts(h, 1, AGO), { negentropy: 'refuses' });
    const first = (kind: number) => rig.relay.log.reqs.find(filter => (filter['kinds'] as number[]).includes(kind))!;
    expect(first(1059)['until']).toBe(NOW + 86_400);
    expect(first(4460)['until']).toBe(NOW + 86_400);
  });
});
