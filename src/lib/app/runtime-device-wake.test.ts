import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture, turn } from '../../../test/fixtures/runtime-outbox';
import { utf8 } from '../core';
import { TICK_MS } from './scheduler';
import { SIGNER_RELAYS } from './signer-relays';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME } from './key-names';

// Spec 02 §2: the managing guardian is asked "List this device?" within a moment of the device's fact arriving, not at the scheduler's next 30 s tick.
// The record check (`hasDevicesToList`) and the listing (`runListDevices`) are covered in list-device.test.ts; here they are stand-ins for a real device fact, and both
// honour the session's declined set they are given, as the real ones do. What is pinned is the runtime's wiring: one `change` trigger on the false to true edge of the
// check, none on any other snapshot, one for "Sync now", and a second device reaching the list-device step after the first was declined.
const pending = vi.hoisted(() => ({ devices: [] as string[], asked: [] as string[], afterLoop: null as (() => Promise<void>) | null, everyRun: null as (() => Promise<void>) | null, asks: false }));
vi.mock('./list-device', async (original) => ({
  ...await original<typeof import('./list-device')>(),
  hasDevicesToList: (_snap: unknown, _person: string, declined: ReadonlySet<string>) => pending.devices.some((device) => !declined.has(device)),
  // The person is asked about the first device not declined, and declines.
  runListDevices: async (_host: unknown, ports: { confirm(...args: unknown[]): Promise<boolean> }, _signal: unknown, declined: Set<string>) => {
    const next = pending.devices.find((device) => !declined.has(device));
    if (next !== undefined) { pending.asked.push(next); if (pending.asks) await ports.confirm({ kind: 'list-device', device: next }); declined.add(next); }
    // A device fact that lands after the step's last look at the record and before the run ends (the real step loops over what it finds, then returns).
    const hook = pending.afterLoop; pending.afterLoop = null; await hook?.(); await pending.everyRun?.();
    return { status: 'done' };
  },
}));
// The real scheduler, with every trigger the runtime asks for written down (a round count would hide triggers that merge into one round).
const triggers = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('./scheduler', async (original) => {
  const actual = await original<typeof import('./scheduler')>();
  return { ...actual, createScheduler: (deps: Parameters<typeof actual.createScheduler>[0]) => {
    const scheduler = actual.createScheduler(deps);
    return { ...scheduler, trigger: (t: Parameters<typeof scheduler.trigger>[0]) => { triggers.list.push(t); scheduler.trigger(t); } };
  } };
});

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { pending.devices = []; pending.asked = []; pending.afterLoop = null; pending.everyRun = null; pending.asks = false; for (const close of cleanup.splice(0).reverse()) await close(); });

async function world() {
  const h = await runtimeOutboxFixture(cleanup, 1);
  // A paired signer, so the list-device step has one to ask (the fixture's reconnect answers as Mum).
  await h.keys.mum.put(SIGNER_KEY_NAME, utf8('bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(SIGNER_RELAYS[0]!)));
  await h.keys.mum.put(SESSION_KEY_NAME, utf8('7a'.repeat(32)));
  const session = await h.tab().open();
  await session.settled(); await turn();
  /** The `change` triggers one act brings, once everything it started has settled. */
  const changes = async (act: () => Promise<unknown> | void): Promise<number> => {
    await session.settled(); await turn();
    const before = triggers.list.filter((t) => t === 'change').length;
    await act(); await session.settled(); await turn();
    return triggers.list.filter((t) => t === 'change').length - before;
  };
  /** A new snapshot from the record (a version that changes nothing the check reads). */
  const snapshotChange = () => h.mode(session.fathom(), 1);
  /** The list-device step is registered, as the shell does (the ports are never read by the stand-in). */
  const wantListing = () => { session.wantListDevices({ clock: h.clock, confirm: async () => false, onError: (e: unknown) => h.errors.push(e) } as never); };
  return { h, session, changes, snapshotChange, wantListing };
}

describe('a device to list wakes the scheduler (spec 02 §2)', () => {
  it('one more change trigger when a snapshot first has a device to list; none for the snapshots before or after', async () => {
    const w = await world();
    const quiet = await w.changes(w.snapshotChange);
    expect(await w.changes(w.snapshotChange), 'nothing to list: the same as before').toBe(quiet);
    pending.devices = ['A']; // the device fact arrives with this snapshot
    expect(await w.changes(w.snapshotChange), 'the edge asks for exactly one more').toBe(quiet + 1);
    expect(await w.changes(w.snapshotChange), 'still something to list: an unrelated snapshot change asks for nothing more').toBe(quiet);
    expect(await w.changes(w.snapshotChange)).toBe(quiet);
    pending.devices = []; await w.changes(w.snapshotChange);
    pending.devices = ['A'];
    expect(await w.changes(w.snapshotChange), 'another device arrives after the list was cleared: a new edge').toBe(quiet + 1);
    expect(w.h.errors).toEqual([]);
  });
  it('a session that opens with a device already to list asks for nothing on the first snapshot after', async () => {
    pending.devices = ['A'];
    const w = await world();
    const quiet = await w.changes(w.snapshotChange);
    pending.devices = [];
    expect(await w.changes(w.snapshotChange)).toBe(quiet);
    pending.devices = ['A'];
    expect(await w.changes(w.snapshotChange), 'but it is an edge once the list has been clear').toBe(quiet + 1);
  });
  it('Sync now asks for exactly one change trigger', async () => {
    const w = await world();
    const before = triggers.list.length;
    w.session.requestOutbox();
    expect(triggers.list.slice(before)).toEqual(['change']);
    await w.session.settled(); await turn();
  });
  it('a device the person declined is not an edge again, on the next snapshots or on a new session\'s list', async () => {
    const w = await world();
    w.wantListing();
    const quiet = await w.changes(w.snapshotChange);
    pending.devices = ['A'];
    await w.changes(w.snapshotChange);
    expect(pending.asked, 'A reached the step and was declined').toEqual(['A']);
    // Nothing more to list (A is declined): a snapshot change wakes nothing, however often it comes. The declined set is the session's.
    expect(await w.changes(w.snapshotChange), 'a declined device is not an edge').toBe(quiet);
    expect(await w.changes(w.snapshotChange)).toBe(quiet);
    expect(pending.asked).toEqual(['A']);
  });
  it('after the person declined device A, device B arriving at the very next snapshot reaches the list-device step in a change round', async () => {
    const w = await world();
    w.wantListing();
    await w.changes(w.snapshotChange);
    pending.devices = ['A'];
    await w.changes(w.snapshotChange);
    expect(pending.asked, 'A reached the step and was declined').toEqual(['A']);
    // No snapshot in between: a decline changes none, so the step's own re-read is what makes B an edge. No tick and no press either.
    pending.devices = ['A', 'B'];
    const quiet = await w.changes(w.snapshotChange);
    expect(pending.asked, 'B reached the step, A was not asked again').toEqual(['A', 'B']);
    expect(quiet, 'the edge, and the step\'s own finished run').toBeGreaterThanOrEqual(2);
    expect(w.h.errors).toEqual([]);
  });
  it('a device that arrives while the step\'s run is ending is asked about in the next round, not at the 30 s tick (gap A)', async () => {
    const w = await world();
    w.wantListing();
    await w.changes(w.snapshotChange);
    // B lands after the step's last look at the record: no edge (the kept answer still says "something to list"), and the run's own re-read then sees B.
    pending.afterLoop = async () => { pending.devices = ['A', 'B']; await w.snapshotChange(); };
    pending.devices = ['A'];
    await w.changes(w.snapshotChange);
    expect(pending.asked, 'A was asked in the first run; B arrived as it ended').toEqual(['A', 'B']);
    expect(w.h.errors).toEqual([]);
  });
  it('a device that lands while the run is going, after the kept answer turned false (A listed), is asked about in the next round (gap A, the edge used up)', async () => {
    const w = await world();
    w.wantListing();
    await w.changes(w.snapshotChange);
    pending.afterLoop = async () => {
      // A's listing changes the snapshot: the kept answer turns false. B's fact then lands while the run is still going: the edge fires, but its round finds the run going and is used up.
      pending.devices = []; await w.snapshotChange();
      pending.devices = ['B']; await w.snapshotChange();
    };
    pending.devices = ['A'];
    const changes = await w.changes(w.snapshotChange);
    expect(pending.asked, 'B reached the step with no tick').toEqual(['A', 'B']);
    expect(changes, 'a few rounds, not a storm').toBeLessThanOrEqual(6);
    expect(w.h.errors).toEqual([]);
  });
  it('rewakes are capped at three in a row for runs that ask nothing; the tick takes over; a drained list and a fresh race start the count again', async () => {
    const w = await world();
    w.wantListing();
    await w.changes(w.snapshotChange);
    let n = 0;
    pending.everyRun = async () => { pending.devices = [...pending.devices, 'D' + ++n]; await w.snapshotChange(); }; // a new device lands as every run ends
    pending.devices = ['A'];
    await w.changes(w.snapshotChange);
    expect(pending.asked, 'the first run and three rewakes, then the cap').toEqual(['A', 'D1', 'D2', 'D3']);
    await w.h.clock.advance(TICK_MS); await w.session.settled(); await turn();
    expect(pending.asked, 'the tick runs the next one; its own race is past the cap and waits for the next tick').toEqual(['A', 'D1', 'D2', 'D3', 'D4']);
    // The races stop and the list drains (a tick for each device still to list; the round after the last run finds the list empty and zeroes the count).
    pending.everyRun = null;
    await w.h.clock.advance(TICK_MS); await w.session.settled(); await turn();
    await w.h.clock.advance(TICK_MS); await w.session.settled(); await turn();
    expect(pending.devices.every((d) => pending.asked.includes(d)), 'everything listed was asked').toBe(true);
    const before = pending.asked.length;
    pending.everyRun = async () => { pending.everyRun = null; pending.devices = [...pending.devices, 'Z']; await w.snapshotChange(); };
    pending.devices = [...pending.devices, 'Y'];
    await w.changes(w.snapshotChange);
    expect(pending.asked.slice(before), 'a fresh race after the drain is rewoken with no tick').toEqual(['Y', 'Z']);
    expect(w.h.errors).toEqual([]);
  });
  it('a run that asks the person zeroes the count: a long chain of asked devices is never capped', async () => {
    const w = await world();
    w.wantListing();
    await w.changes(w.snapshotChange);
    pending.asks = true;
    let n = 0;
    pending.everyRun = async () => { if (n < 6) { pending.devices = [...pending.devices, 'D' + ++n]; await w.snapshotChange(); } };
    pending.devices = ['A'];
    await w.changes(w.snapshotChange);
    expect(pending.asked, 'seven devices, no tick').toEqual(['A', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6']);
    expect(w.h.errors).toEqual([]);
  });
});
