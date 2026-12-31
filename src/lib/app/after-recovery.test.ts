import { expect, it } from 'vitest';
import type { Snapshot } from '../core';
import { deviceItemId } from '../core/facts/fields';
import { watchAfterRecovery } from './after-recovery';
import { RECOVERY_ID } from './backup';
import type { RecoveryPorts } from './backup';
import { restoreRecoverKey } from './device-db';
import type { ProfileSession } from './runtime';

// Spec 02 §2 "After the recovery": when a device that had joined takes its recovery up again.
const me = 'a'.repeat(64), lost = 'b'.repeat(64), added = 'c'.repeat(64), person = 'd'.repeat(64);

/** A session of a device that had bound itself after a recovery, whose record then came to list `added`; `now` is what it holds, for a test to change. */
function world() {
  const bound = (by: string | null) => ({ person, by }), listeners = new Set<() => void>(), settings = new Map<string, string>(), pending: string[] = [];
  const now = { own: true, listed: [lost, added], devices: new Map<string, { person: string; by: string | null }>([[lost, bound('identity')]]), cuts: new Set([lost]), conflicts: new Set<string>(), role: 'guardian', closed: false, finishing: false };
  const snapshot = (): Snapshot => ({ records: [{ devices: { [person]: now.listed } }], ledger: { devices: now.devices, conflicts: now.conflicts, identityCuts: (d: string) => (now.cuts.has(d) ? ['0'] : []),
    heldFacts: (d: string) => (d === me && now.own ? [{ content: { type: 'device', op: 'create', item: deviceItemId(me) } }] : []) } }) as unknown as Snapshot;
  const session = { get closed() { return now.closed; }, profile: { id: 'p1', person, device: me, get role() { return now.role; } }, snapshot, state: () => ({ finishingRestore: now.finishing }), setFinishingRestore: (on: boolean) => { now.finishing = on; },
    subscribeSnapshot: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); }, subscribeRestoreReading: () => () => undefined, addHostPending: (id: string) => { pending.push(id); return () => undefined; } } as unknown as ProfileSession;
  const errors: unknown[] = [], ports = { db: { setting: async (k: string) => settings.get(k) ?? null, putSetting: async (k: string, v: string | null) => { if (v === null) settings.delete(k); else settings.set(k, v); } }, clock: { nowSeconds: () => 1 }, onError: (e: unknown) => errors.push(e) } as unknown as RecoveryPorts;
  const settled = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r)); expect(errors).toEqual([]); };
  return { now, bound, session, ports, pending, settings, listeners, settled, changed: () => { for (const fn of listeners) fn(); } };
}

it('is taken up again once the record lists another device of the person that the identity hasn\'t removed, with a note of its own, and only once', async () => {
  const w = world(); w.now.listed = [lost]; w.now.devices.set(me, w.bound(null)); const off = watchAfterRecovery(w.session, w.ports); await w.settled(); expect(w.pending).toEqual([]);
  w.now.listed = [lost, added]; w.now.devices.delete(me); w.changed(); w.changed(); await w.settled(); w.changed(); await w.settled();
  expect(w.pending).toEqual([RECOVERY_ID]); expect(w.now.finishing).toBe(true); expect(JSON.parse(w.settings.get(restoreRecoverKey('p1'))!)).toMatchObject({ from: lost });
  off(); expect(w.listeners.size).toBe(0);
});

it.each<[string, (w: ReturnType<typeof world>) => void]>([
  ['this device counts', (w) => w.now.devices.set(me, w.bound(null))],
  ['it was removed itself', (w) => w.now.devices.set(me, w.bound('device'))],
  ['it is in a conflict, which the identity settles', (w) => w.now.conflicts.add(me)],
  ['another device had set it up', (w) => { w.now.own = false; }],
  ['the identity has removed every other device the record lists', (w) => w.now.cuts.add(added)],
  ['no recovery had gone before', (w) => { w.now.devices.delete(lost); w.now.cuts.clear(); }],
  ['it is a child\'s', (w) => { w.now.role = 'child'; }],
  ['a recovery is under way', (w) => { w.now.finishing = true; }],
  ['a note of one is there', (w) => { w.settings.set(restoreRecoverKey('p1'), '{}'); }],
  ['the profile is closed', (w) => { w.now.closed = true; }],
])('isn\'t where %s', async (_name, change) => {
  const w = world(); change(w); const kept = w.settings.get(restoreRecoverKey('p1')); watchAfterRecovery(w.session, w.ports); await w.settled(); w.changed(); await w.settled();
  expect(w.pending).toEqual([]); expect(w.settings.get(restoreRecoverKey('p1'))).toBe(kept);
});

it('looks again where something changed while it looked', async () => {
  const w = world(), { db } = w.ports, real = db.setting; let first = true;
  // The first look finds a note, which is gone by the time something changes.
  db.setting = async (key) => { if (!first) return real(key); first = false; w.changed(); return '{}'; };
  watchAfterRecovery(w.session, w.ports); await w.settled(); expect(w.pending).toEqual([RECOVERY_ID]);
});
