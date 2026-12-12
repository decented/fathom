import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import { harness, MINE } from '../../../../../test/fixtures/share-harness';
import { addFollow, readCommunities } from '../../../app/communities';
import { memoryDeviceDb } from '../../../app/device-db-memory';
import { itemKey } from '../../../core';
import type { CommunityRead, CommunitySource } from './read-community';
import { CommunityHost } from './host.svelte';

const secret = new Uint8Array(32).fill(41);
const stranger = new Uint8Array(32).fill(42);
const publisher = getPublicKey(secret);
const NOW = 1_800_000_000;
const link = (identifier = 'club') => ({ publisher, identifier, relays: ['wss://r.example'] });
const dated = (name: string, start: string, end?: string) =>
  finalizeEvent({ kind: 31922, created_at: 5, content: 'Bring a coat.', tags: [['d', name], ['title', name], ['start', start], ...(end ? [['end', end]] : [])] }, secret);
const list = (identifier: string, members: string[], extra: string[] = []) =>
  finalizeEvent({ kind: 31924, created_at: 10, content: '', tags: [['d', identifier], ['title', 'The club'], ...members.map((m) => ['a', `31922:${publisher}:${m}`]), ...extra.map((a) => ['a', a])] }, secret);
const eose = (events: unknown[]): CommunityRead => ({ events, relays: [{ url: 'wss://r.example', outcome: 'eose' }] });

async function setup(role: 'adult' | 'guardian' | 'child', read: (source: CommunitySource, signal: AbortSignal) => Promise<CommunityRead>, timeoutMs?: number) {
  const db = memoryDeviceDb();
  const host = new CommunityHost({ db, profileId: 'p', role, now: () => NOW, read, ...(timeoutMs ? { timeoutMs } : {}) });
  return { db, host };
}

describe('the community host', () => {
  it('reads nothing for a child\'s profile, whatever is stored', async () => {
    const read = vi.fn();
    const { db, host } = await setup('child', read);
    await addFollow(db, 'p', link(), NOW);
    await host.open();
    await host.load();
    await host.readDue();
    await host.refresh();
    expect(read).not.toHaveBeenCalled();
    expect(host.follows).toEqual([]);
    expect(host.ready).toBe(true);
  });

  it('reads a due layer once when it opens, sending only the link\'s relays, publisher and identifier', async () => {
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose([list('club', ['a']), dated('a', '2026-12-05')]));
    const { db, host } = await setup('guardian', read);
    await addFollow(db, 'p', link(), NOW - 3600);
    await host.open();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]![0]).toEqual({ relays: ['wss://r.example'], publisher, identifier: 'club' });
    expect(host.follows[0]).toMatchObject({ title: 'The club', readAt: NOW, failed: false });
    expect(host.rows({ from: '2026-12-01', to: '2027-01-01' }, 'UTC').map((r) => [r.summary, r.date, r.community])).toEqual([['a', '2026-12-05', 'The club']]);
    // Fresh now: opening again does not read.
    const again = vi.fn();
    const second = new CommunityHost({ db, profileId: 'p', role: 'guardian', now: () => NOW + 60, read: again });
    await second.open();
    expect(again).not.toHaveBeenCalled();
    expect(second.rows({ from: '2026-12-01', to: '2027-01-01' }, 'UTC')).toHaveLength(1);
  });

  it('loading from the device reads nothing from the network, so Settings can open without a read', async () => {
    const read = vi.fn();
    const { db, host } = await setup('guardian', read);
    await addFollow(db, 'p', link(), NOW);
    await host.load();
    expect(read).not.toHaveBeenCalled();
    expect(host.follows).toHaveLength(1);
  });

  it('switching a layer on reads nothing: it shows what the device kept until Calendar opens or Refresh is chosen', async () => {
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose([list('club', ['a']), dated('a', '2026-12-05')]));
    const { db, host } = await setup('guardian', read);
    await addFollow(db, 'p', link(), NOW - 7200);
    await host.open();
    await host.setOn(host.follows[0]!.id, false);
    read.mockClear();
    const later = new CommunityHost({ db, profileId: 'p', role: 'guardian', now: () => NOW + 86_400, read });
    await later.load();
    await later.setOn(later.follows[0]!.id, true);
    expect(read).not.toHaveBeenCalled();
    expect(later.follows[0]!.on).toBe(true);
    expect(later.rows({ from: '2026-12-01', to: '2027-01-01' }, 'UTC')).toHaveLength(1);
    await later.refresh();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not read a layer that is off, and Refresh reads only the layers that are on', async () => {
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose([list('club', [])]));
    const { db, host } = await setup('adult', read);
    await addFollow(db, 'p', link('club'), NOW);
    await addFollow(db, 'p', link('other'), NOW);
    await host.open();
    read.mockClear();
    const [first, second] = host.follows;
    await host.setOn(first!.id, false);
    expect(read).not.toHaveBeenCalled();
    await host.refresh();
    expect(read.mock.calls.map((c) => c[0].identifier)).toEqual([second!.type === 'public' ? second!.identifier : '']);
    expect(host.rows({ from: '2026-12-01', to: '2027-01-01' }, 'UTC')).toEqual([]);
  });

  it('Refresh or opening right after a layer is switched off does not read it, and a read in flight is dropped', async () => {
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose([list('club', [])]));
    const { db, host } = await setup('adult', read);
    await addFollow(db, 'p', link(), NOW - 7200); // a read is due
    await host.load();
    const id = host.follows[0]!.id;
    const switching = host.setOn(id, false); // the saved state has not caught up yet
    await host.refresh();
    await host.readDue();
    await switching;
    expect(read).not.toHaveBeenCalled();
    await host.refresh();
    expect(read).not.toHaveBeenCalled();

    // A read that is already running when the layer goes off is not recorded when its answer arrives.
    await host.setOn(id, true);
    let answer!: (value: CommunityRead) => void;
    const slow = vi.fn((_: CommunitySource, __: AbortSignal) => new Promise<CommunityRead>((resolve) => { answer = resolve; }));
    const second = new CommunityHost({ db, profileId: 'p', role: 'adult', now: () => NOW, read: slow });
    await second.load();
    const reading = second.refresh();
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    const off = second.setOn(id, false);
    answer(eose([list('club', ['a']), dated('a', '2026-12-05')]));
    await Promise.all([reading, off]);
    expect((await readCommunities(db, 'p')).follows[0]).toMatchObject({ on: false, readAt: null });
  });

  it('a failed read keeps the layer, says nothing is updated, and is not read again by anything but a new opening or Refresh', async () => {
    const read = vi.fn(async () => { throw new Error('down'); });
    const { db, host } = await setup('guardian', read);
    await addFollow(db, 'p', link(), NOW);
    await host.open();
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.follows[0]).toMatchObject({ failed: true, readAt: null, on: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('switching a layer off ends its read and does not count as a failed read; the layer is then off', async () => {
    let seen: AbortSignal | undefined;
    const read = vi.fn((_: CommunitySource, signal: AbortSignal) => { seen = signal; return new Promise<CommunityRead>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))); });
    const { db, host } = await setup('guardian', read);
    const added = await addFollow(db, 'p', link(), NOW);
    if (!added.ok) throw new Error('follow');
    const loading = host.open();
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    expect(host.reading.has(added.follow.id)).toBe(true);
    await host.setOn(added.follow.id, false);
    await loading;
    expect(seen?.aborted).toBe(true);
    expect(host.reading.size).toBe(0);
    expect(host.follows[0]).toMatchObject({ on: false, failed: false });
    expect((await readCommunities(db, 'p')).follows[0]).toMatchObject({ on: false, failed: false });
  });

  it('leaving the screen ends every read and drops a result that arrives later', async () => {
    let finish: ((value: CommunityRead) => void) | undefined;
    const read = vi.fn((_: CommunitySource, __: AbortSignal) => new Promise<CommunityRead>((resolve) => { finish = resolve; }));
    const { db, host } = await setup('guardian', read);
    await addFollow(db, 'p', link(), NOW);
    const loading = host.open();
    await vi.waitFor(() => expect(finish).toBeDefined());
    host.close();
    finish!(eose([list('club', [])]));
    await loading;
    expect((await readCommunities(db, 'p')).follows[0]).toMatchObject({ readAt: null, title: 'club' });
  });

  it('a read that runs out of time is a failed read', async () => {
    const read = vi.fn((_: CommunitySource, signal: AbortSignal) => new Promise<CommunityRead>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')))));
    const { db, host } = await setup('guardian', read, 30);
    await addFollow(db, 'p', link(), NOW);
    await host.open();
    expect(host.follows[0]).toMatchObject({ failed: true, on: true });
  });

  it('following reads once, with the layer on; following the same address again reads nothing', async () => {
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose([list('club', ['a']), dated('a', '2026-12-05')]));
    const { host } = await setup('guardian', read);
    await host.open();
    const first = await host.follow(link());
    expect(first).toMatchObject({ ok: true, added: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.follows[0]).toMatchObject({ on: true, title: 'The club' });
    await host.follow(link());
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('stopping removes the follow and its events; the left-out count comes from the list', async () => {
    const other = `31922:${getPublicKey(stranger)}:x`;
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose([list('club', ['a'], [other, `31922:${getPublicKey(stranger)}:y`]), dated('a', '2026-12-05')]));
    const { db, host } = await setup('guardian', read);
    await addFollow(db, 'p', link(), NOW);
    await host.open();
    expect(host.leftOut).toBe(2);
    await host.stop(host.follows[0]!.id);
    expect(host.follows).toEqual([]);
    expect(host.rows({ from: '2026-12-01', to: '2027-01-01' }, 'UTC')).toEqual([]);
    expect((await readCommunities(db, 'p')).follows).toEqual([]);
  });
});

describe('a calendar shared with children (C.3, C.4)', () => {
  const FUTURE = '2027-02-01';
  const eventsFor = (...names: string[]) => [list('club', names), ...names.map((n) => dated(n, FUTURE))];
  const partial = (events: unknown[]): CommunityRead => ({ events, relays: [{ url: 'wss://r.example', outcome: 'timeout' }] });
  async function shared(mode: 'check' | 'auto', read: (source: CommunitySource, signal: AbortSignal) => Promise<CommunityRead>, role: 'guardian' | 'child' = 'guardian') {
    const h = harness();
    const db = memoryDeviceDb();
    const host = new CommunityHost({ db, profileId: 'p', role, now: () => NOW, read, port: () => h.port, audience: () => MINE });
    await host.load();
    await addFollow(db, 'p', link(), NOW - 7200);
    await host.load();
    await host.setShare(host.follows[0]!.id, { children: [h.sam], mode, skips: [] });
    // The layer is off: only being shared makes this calendar read.
    await host.setOn(host.follows[0]!.id, false);
    const live = () => [...h.snap().model.items.values()].filter((i) => i.type === 'cal.event' && i.result.state && !i.result.state.tombstoned);
    return { h, db, host, live };
  }

  it('reads a shared follow when Calendar opens even though its layer is off, and a layer that is off and not shared is still not read', async () => {
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose(eventsFor('a')));
    const { host, db } = await shared('check', read);
    expect(host.follows[0]).toMatchObject({ on: false, share: { mode: 'check' } });
    await host.open();
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.follows[0]!.readAt).toBe(NOW);
    expect(host.rows({ from: '2027-01-01', to: '2027-03-01' }, 'UTC')).toEqual([]);
    // Another follow with the layer off and no sharing is left alone, exactly as before.
    await addFollow(db, 'p', link('other'), NOW - 7200);
    await host.load();
    await host.setOn(host.follows.find((f) => f.type === 'public' && f.identifier === 'other')!.id, false);
    read.mockClear();
    await host.readDue();
    expect(read).not.toHaveBeenCalled();
  });

  it('check-first copies nothing from a read: the event waits, and sharing it puts it on the family calendar', async () => {
    const { host, h, live } = await shared('check', async () => eose(eventsFor('a')));
    await host.open();
    await host.refreshPlans();
    expect(live()).toHaveLength(0);
    const plan = host.plans[host.follows[0]!.id]!;
    expect(plan.waiting.map((w) => [w.kind, w.title])).toEqual([['new', 'a']]);
    expect(await host.shareItem(host.follows[0]!.id, plan.waiting[0]!)).toBeNull();
    expect(live()).toHaveLength(1);
    expect(h.snap().model.items.get(itemKey(h.mum, live()[0]!.item, 'cal.event'))!.result.state!.fields).toMatchObject({ audience: MINE });
    expect(host.plans[host.follows[0]!.id]!.waiting).toEqual([]);
  });

  it('automatic mode copies only after a complete read: a partial read changes nothing', async () => {
    let complete = false;
    const { host, live } = await shared('auto', async () => (complete ? eose(eventsFor('a')) : partial(eventsFor('a'))));
    await host.open();
    expect(host.follows[0]).toMatchObject({ failed: true });
    expect(live()).toHaveLength(0);
    complete = true;
    await host.refresh();
    expect(host.follows[0]).toMatchObject({ failed: false });
    expect(live()).toHaveLength(1);
  });

  it('while edits are held nothing is copied, and the copy follows once they are allowed again', async () => {
    const { host, h, live } = await shared('auto', async () => eose(eventsFor('a')));
    h.state.held = true;
    await host.open();
    expect(live()).toHaveLength(0);
    expect(host.shareProblems[host.follows[0]!.id]).toBe('held');
    h.state.held = false;
    await host.runShares();
    expect(live()).toHaveLength(1);
    expect(host.shareProblems[host.follows[0]!.id]).toBeUndefined();
  });

  it('a host that has been closed copies nothing, even when asked after the profile has changed (C-m1)', async () => {
    const { host, live } = await shared('check', async () => eose(eventsFor('a')));
    await host.open();
    await host.refreshPlans();
    const plan = host.plans[host.follows[0]!.id]!;
    expect(plan.waiting).toHaveLength(1);
    host.close();
    expect(await host.shareItem(host.follows[0]!.id, plan.waiting[0]!)).toBe('no-snapshot');
    expect(live()).toHaveLength(0);
  });

  it('unfollowing a shared follow runs stop sharing first: the unedited upcoming copies go, then the follow', async () => {
    const { host, live, db } = await shared('auto', async () => eose(eventsFor('a', 'b')));
    await host.open();
    expect(live()).toHaveLength(2);
    expect(await host.stop(host.follows[0]!.id)).toBeNull();
    expect(live()).toHaveLength(0);
    expect(host.follows).toEqual([]);
    expect((await readCommunities(db, 'p')).follows).toEqual([]);
  });

  it('unfollowing with "keep" leaves the copies, and an unfollow that cannot remove them does not unfollow', async () => {
    const { host, h, live } = await shared('auto', async () => eose(eventsFor('a')));
    await host.open();
    h.state.refuse = true;
    expect(await host.stop(host.follows[0]!.id)).toBe('refused');
    expect(host.follows).toHaveLength(1);
    expect(live()).toHaveLength(1);
    h.state.refuse = false;
    expect(await host.stop(host.follows[0]!.id, 'keep')).toBeNull();
    expect(host.follows).toEqual([]);
    expect(live()).toHaveLength(1);
  });

  it('a child\'s profile makes no community contact, whatever is stored, and a profile with no open family copies nothing', async () => {
    const read = vi.fn(async (_: CommunitySource, __: AbortSignal) => eose(eventsFor('a')));
    const { db, h } = await shared('auto', read);
    const child = new CommunityHost({ db, profileId: 'p', role: 'child', now: () => NOW, read, port: () => h.port, audience: () => MINE });
    await child.open();
    await child.refresh();
    await child.runShares();
    expect(read).not.toHaveBeenCalled();
    expect(child.follows).toEqual([]);
    expect(h.state.saves).toBe(0);
    const bare = new CommunityHost({ db, profileId: 'p', role: 'guardian', now: () => NOW, read });
    await bare.load();
    await bare.runShares();
    expect(h.state.saves).toBe(0);
  });
});
