import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc } from '../../../test/fixtures/views';
import { buildLedger, buildModel, epochId, tierKey, type Snapshot } from '../core';
import type { CalendarAccess } from '../views';
import { createNativeReminderSync, type NativeReminderContext } from './native-reminder-sync';
import { DEFAULT_REMINDER_PREFERENCES, NATIVE_REMINDER_HORIZON_SEC, REMINDER_HORIZON_SEC, reminderPlan } from './reminders';
import type { ScheduledReminderItem } from './scheduled-reminders';

const enabled = { ...DEFAULT_REMINDER_PREFERENCES, enabled: true };
const AUD = 'a1'.repeat(16);
const GENERIC = { title: 'Fathom: you have a reminder', body: 'Open Fathom to see what it is.' };
const SECRET_TITLE = 'Therapy with Dr Quillfeather';
const SECRET_NAME = 'Zephyrine';

function world() {
  const s = scenario(); s.standardFamily(); s.fx.vaults.mum.tiers.audience = AUD;
  const records = s.fx.records.map((r) => ({ ...r, vaults: r.vaults.map((v) => v.pubkey === s.fx.people.mum.pubkey ? { ...v, tiers: { ...v.tiers, 'aud-calendar': AUD } } : v) }));
  const snapshot = (): Snapshot => {
    const ledger = buildLedger({ ...s.input(), records, keyFor: (id, epoch) => id === AUD ? epoch === epochId(1, s.fx.vaults.mum.root) ? tierKey(s.fx.vaults.mum.root, epoch, id) : null : s.fx.keyFor(id, epoch), tierIndex: (id) => id === AUD ? { vaultOwner: s.fx.people.mum.pubkey, tierName: 'audience' } : s.fx.tierIndex(id) });
    return { records, ledger, model: buildModel(ledger), highWater: ledger.openedHighWater };
  };
  const event = (n: number, fields: Record<string, unknown>) => s.fact('mumPhone', 'mum', 'audience', { type: 'cal.event', item: itemId(n), op: 'create', set: { summary: 'Event title', start: { date: '2026-10-15', time: '10:00', tz: 'UTC' }, status: 'confirmed', audience: AUD, ...fields } });
  const access: CalendarAccess = { canReadAudience: ({ viewer, epochId: epoch }) => epoch !== undefined && (viewer === s.fx.people.mum.pubkey || viewer === s.fx.people.sam.pubkey) };
  return { s, snapshot, event, access, mum: s.fx.people.mum.pubkey };
}
function harness(w: ReturnType<typeof world>, keepWhileServiceMissing = false) {
  const calls: { kind: 'replaceAll' | 'clear'; profile: string; items?: readonly ScheduledReminderItem[] }[] = [];
  const errors: unknown[] = []; let fail = false;
  const sync = createNativeReminderSync({
    scheduled: { replaceAll: async (profile, items) => { if (fail) throw new Error('native down'); calls.push({ kind: 'replaceAll', profile, items }); }, clear: async (profile) => { calls.push({ kind: 'clear', profile }); }, keepOnly: async () => undefined },
    text: () => GENERIC, onError: (error) => { errors.push(error); }, keepWhileServiceMissing,
  });
  let active = true; let snap: Snapshot | null = w.snapshot(); let nowSec = utc(2026, 10, 15, 8);
  const context: NativeReminderContext = { profileId: 'profile-a', person: w.mum, active: () => active, snapshot: () => snap, clock: () => ({ nowSec, tz: 'UTC' }), access: () => w.access, idKey: () => new Uint8Array(32).fill(7) };
  return { sync, calls, errors, context, active: (v: boolean) => { active = v; }, snapshot: (v: Snapshot | null) => { snap = v; }, now: (sec: number) => { nowSec = sec; }, failing: (v: boolean) => { fail = v; } };
}

describe('hand-over of the planner to the native alarms (14 §4)', () => {
  it('reaches 14 days where the browser plan reaches 7, from the one planner', async () => {
    const w = world(); w.event(1, { summary: 'Soon' }); w.event(2, { summary: 'Day ten', start: { date: '2026-10-25', time: '10:00', tz: 'UTC' } });
    const clock = { nowSec: utc(2026, 10, 15, 8), tz: 'UTC' };
    expect(reminderPlan(w.snapshot(), w.mum, clock, enabled, w.access, { idKey: new Uint8Array(32).fill(7) }).items.map((i) => i.summary)).toEqual(['Soon']);
    expect(REMINDER_HORIZON_SEC).toBe(7 * 86_400); expect(NATIVE_REMINDER_HORIZON_SEC).toBe(14 * 86_400);
    const h = harness(w); h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    expect(h.calls).toHaveLength(1); expect(h.calls[0]!.kind).toBe('replaceAll');
    expect(h.calls[0]!.items!.map((i) => i.at)).toEqual([utc(2026, 10, 15, 9) * 1000, utc(2026, 10, 25, 9) * 1000]);
  });

  it('hands over only generic words, never a title, name or entry id', async () => {
    const w = world(); w.event(7, { summary: SECRET_TITLE, description: SECRET_NAME, participants: [] });
    const h = harness(w); h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    const wire = JSON.stringify(h.calls);
    for (const secret of [SECRET_TITLE, SECRET_NAME, itemId(7), w.mum]) expect(wire).not.toContain(secret);
    const [item] = h.calls[0]!.items!;
    expect(item).toEqual({ id: expect.stringMatching(/^[0-9a-f]{64}$/), at: utc(2026, 10, 15, 9) * 1000, channel: 'calendar', title: GENERIC.title, body: GENERIC.body, openPath: '/calendar' });
  });

  it('does not clear when the app is hidden, locked or its session is gone: the previous list stands', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w); h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    h.active(false); expect(h.sync.update(h.context, enabled, 'granted').items).toEqual([]);
    h.active(true); h.snapshot(null); h.sync.update(h.context, enabled, 'granted'); expect(h.sync.handOver('granted')).toEqual({ items: [], issues: [] });
    await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll']);
  });

  it('clears without consent or permission, once, and hands the list over again when they return', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w);
    h.sync.update(h.context, { ...DEFAULT_REMINDER_PREFERENCES }, 'granted'); h.sync.update(h.context, enabled, 'denied'); h.sync.update(h.context, enabled, 'default');
    await h.sync.settled(); expect(h.calls).toEqual([{ kind: 'clear', profile: 'profile-a' }]);
    h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['clear', 'replaceAll']);
  });

  it('on the desktop a missing notification service keeps and refreshes the list, and only consent off clears it', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w, true);
    h.sync.update(h.context, enabled, 'unsupported'); await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll']);
    expect(h.sync.handOver('unsupported')).not.toBeNull();
    // A withdrawn permission is still a clear, and so is consent off.
    h.sync.update(h.context, enabled, 'denied'); await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll', 'clear']);
    h.sync.update(h.context, enabled, 'unsupported'); h.sync.update(h.context, { ...DEFAULT_REMINDER_PREFERENCES }, 'unsupported'); await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll', 'clear', 'replaceAll', 'clear']);
    // Android has no such state: unsupported there clears, as before.
    const a = harness(w);
    a.sync.update(a.context, enabled, 'unsupported'); await a.sync.settled();
    expect(a.calls.map((c) => c.kind)).toEqual(['clear']);
  });

  it('skips an unchanged list, sends a changed one, and retries after a native failure', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w); h.sync.update(h.context, enabled, 'granted'); h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    expect(h.calls).toHaveLength(1);
    w.event(2, { summary: 'Another', start: { date: '2026-10-16', time: '10:00', tz: 'UTC' } }); h.snapshot(w.snapshot());
    h.failing(true); h.sync.update(h.context, enabled, 'granted'); await h.sync.settled(); expect(h.errors).toHaveLength(1);
    h.failing(false); h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    expect(h.calls).toHaveLength(2); expect(h.calls[1]!.items).toHaveLength(2);
  });

  it('hands over once more as the session ends, from the last context, and not without consent', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w);
    expect(h.sync.handOver('granted')).toBeNull();
    h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    w.event(2, { summary: 'Added just before lock', start: { date: '2026-10-16', time: '10:00', tz: 'UTC' } }); h.snapshot(w.snapshot());
    expect(h.sync.handOver('granted')!.items).toHaveLength(2); await h.sync.settled();
    expect(h.calls.at(-1)!.items).toHaveLength(2);
    h.sync.forget(); expect(h.sync.handOver('granted')).toBeNull();
  });

  it('does not hand over again at the end of the session after a clear (consent off, then a lock before the save is done)', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w);
    h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    h.sync.clear('profile-a'); await h.sync.settled();
    expect(h.sync.handOver('granted')).toBeNull(); await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll', 'clear']);
    // A later update with consent hands the list over again.
    h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll', 'clear', 'replaceAll']);
    expect(h.sync.handOver('granted')).not.toBeNull();
  });

  it('keeps the native list and reports it when the plan is too large to make', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w); h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll']);
    for (let n = 0; n < 210; n++) w.event(100 + n, { reminders: [0, 5, 10, 15, 20, 25, 30, 35, 40, 45], start: { date: '2026-10-16', time: '10:00', tz: 'UTC' } });
    h.snapshot(w.snapshot());
    const plan = h.sync.update(h.context, enabled, 'granted'); await h.sync.settled();
    expect(plan.items).toEqual([]); expect(plan.issues.map((i) => i.code)).toContain('limit-exceeded');
    expect(h.calls.map((c) => c.kind)).toEqual(['replaceAll']);
  }, 120_000);

  it('keeps order across sessions: a call of an old session still in line cannot land after the new session’s list, nor after a clear', async () => {
    const w = world(); w.event(1, {});
    const log: string[] = []; let release!: () => void; let first = true;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ports = (name: string) => ({
      scheduled: { replaceAll: async (_p: string, items: readonly ScheduledReminderItem[]) => { if (first) { first = false; await gate; } log.push(`${name} ${items.length}`); }, clear: async () => { log.push(`${name} clear`); }, keepOnly: async () => undefined },
      text: () => GENERIC,
    });
    const make = (name: string) => createNativeReminderSync(ports(name));
    const base = harness(w).context;
    const old = make('old'); old.update(base, enabled, 'granted');                              // call 1, held in flight
    w.event(2, { summary: 'Later', start: { date: '2026-10-16', time: '10:00', tz: 'UTC' } });
    const changed = { ...base, snapshot: () => w.snapshot() }; old.update(changed, enabled, 'granted');   // call 2, queued behind it
    const fresh = make('new'); fresh.update({ ...base, snapshot: () => w.snapshot() }, enabled, 'granted'); // the new session's list, asked later
    fresh.clear('profile-a');
    release(); await fresh.settled();
    expect(log).toEqual(['old 1', 'old 2', 'new 2', 'new clear']);
  });

  it('follows the planner for the profile person: another person gets another list', async () => {
    const w = world(); w.event(1, {});
    const h = harness(w); const other = { ...h.context, profileId: 'profile-b', person: w.s.fx.people.ada.pubkey };
    h.sync.update(other, enabled, 'granted'); await h.sync.settled();
    expect(h.calls[0]!.profile).toBe('profile-b'); expect(h.calls[0]!.items).toEqual([]);
  });
});
