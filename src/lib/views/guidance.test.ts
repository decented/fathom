import { describe, expect, it } from 'vitest';
import { scenario } from '../../../test/fixtures/scenario';
import { itemId, snapshotOf, utc } from '../../../test/fixtures/views';
import { guidanceContext } from './guidance';
import { buildLedger, buildModel, epochId, tierKey, type Snapshot } from '../core';
import { calendarAccess } from '../app/audience-access';

const MUM_AUD = 'a1'.repeat(16); const DAD_AUD = 'a2'.repeat(16);
function calendarFamily() {
  const s = scenario(); s.standardFamily();
  s.fx.vaults.mum.tiers.audience = MUM_AUD; s.fx.vaults.dad.tiers.audience = DAD_AUD;
  const records = s.fx.records.map((r) => ({ ...r, vaults: r.vaults.map((v) => ({ ...v, tiers: { ...v.tiers, ...(v.pubkey === s.fx.people.mum.pubkey ? { audience: MUM_AUD } : v.pubkey === s.fx.people.dad.pubkey ? { audience: DAD_AUD } : {}) } })) }));
  const ownerFor = (tier: string) => tier === MUM_AUD ? s.fx.vaults.mum : tier === DAD_AUD ? s.fx.vaults.dad : null;
  const snapshot = (): Snapshot => {
    const ledger = buildLedger({ ...s.input(), records,
      keyFor: (tier, epoch) => { const v = ownerFor(tier); return v ? epoch === epochId(1, v.root) ? tierKey(v.root, epoch, tier) : null : s.fx.keyFor(tier, epoch); },
      tierIndex: (tier) => { const v = ownerFor(tier); return v ? { vaultOwner: v.owner, tierName: 'audience' as const } : s.fx.tierIndex(tier); },
    });
    return { records, ledger, model: buildModel(ledger), highWater: ledger.openedHighWater };
  };
  const access = (snap: Snapshot, person: string, tiers = [MUM_AUD, DAD_AUD]) => calendarAccess(snap, { person, keyAccessRevision: 'test', canReadEpoch: (tier, epoch) => { const v = ownerFor(tier); return !!v && tiers.includes(tier) && epoch === epochId(1, v.root); } }, null);
  const event = (owner: 'mum' | 'dad', n: number, fields: Record<string, unknown> = {}) => s.fact(owner === 'mum' ? 'mumPhone' : 'dadPhone', owner, 'audience', { type: 'cal.event', item: itemId(n), op: 'create', set: {
    summary: `${owner} ${n}`, status: 'confirmed', audience: owner === 'mum' ? MUM_AUD : DAD_AUD,
    start: { date: '2026-10-18', time: '08:00', tz: 'UTC' }, ...fields,
  } });
  return { s, snapshot, access, event, sam: s.fx.people.sam.pubkey, mum: s.fx.people.mum.pubkey, dad: s.fx.people.dad.pubkey };
}

describe('guidance context (spec 08 §5, 11)', () => {
  it('contains only the person’s own projects, due to-dos and entries, even on a full guardian snapshot', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    const sam = s.fx.people.sam.pubkey;
    for (const [i, owner, device, tier] of [[1, 'mum', 'mumPhone', 'private'], [10, 'sam', 'samPhone', 'own']] as const) {
      const person = s.fx.people[owner].pubkey;
      s.fact(device, owner, tier, { type: 'project', item: itemId(i), op: 'create', set: { title: `${owner} project`, owner: person, status: 'active', deadline: { kind: 'none' } } });
      s.fact(device, owner, tier, { type: 'todo', item: itemId(i + 1), op: 'create', set: { title: `${owner} today`, owner: person, deadline: { kind: 'hard', date: '2026-10-18' } } });
      s.fact(device, owner, tier, { type: 'todo', item: itemId(i + 2), op: 'create', set: { title: `${owner} overdue`, owner: person, deadline: { kind: 'soft', date: '2026-10-17' } } });
      s.fact(device, owner, tier, { type: 'todo', item: itemId(i + 3), op: 'create', set: { title: `${owner} later`, owner: person, deadline: { kind: 'hard', date: '2026-10-19' } } });
    }
    s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(30), op: 'create', set: { date: '2026-10-18', mode: 'write', text: 'Child only' } });
    const snap = snapshotOf(s);
    const clock = { nowSec: utc(2026, 10, 18), tz: 'UTC' };
    const own = guidanceContext(snap, mum, clock);
    expect(own.band).toBe('adult');
    expect(own.hasEntriesToday).toBe(false);
    expect(own.projects.map((p) => p.title)).toEqual(['mum project']);
    expect(own.todos.map((t) => t.title)).toEqual(['mum overdue', 'mum today']);
    const child = guidanceContext(snap, sam, clock);
    expect(child.hasEntriesToday).toBe(true);
    expect(child.projects.map((p) => p.title)).toEqual(['sam project']);
    expect(child.todos.map((t) => t.title)).toEqual(['sam overdue', 'sam today']);
  });

  it('uses the actual viewer capability and qualified asked nodes, preserving two owners with the same raw event ID', () => {
    const w = calendarFamily();
    w.event('mum', 50); w.event('dad', 50, { participants: [w.sam] });
    const clock = { nowSec: utc(2026, 10, 18), tz: 'UTC' };
    let snap = w.snapshot();
    expect(guidanceContext(snap, w.sam, clock).events).toEqual([]);
    expect(guidanceContext(snap, w.sam, clock, undefined, w.access(snap, w.mum)).events).toEqual([]);
    expect(guidanceContext(snap, w.sam, clock, undefined, w.access(snap, w.sam, [MUM_AUD])).events).toEqual([{ id: `${w.mum}:${itemId(50)}`, eventId: itemId(50), title: 'mum 50' }]);
    w.s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(80), op: 'create', set: { date: '2026-10-18', mode: 'guided_tree', turns: [
      { from: 'fathom', node: `calendar:${w.mum}:${itemId(50)}`, text: 'Exact displayed question?' }, { from: 'person', text: '' },
    ], event_ids: [itemId(50)] } });
    w.s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(81), op: 'create', set: { date: '2026-10-18', mode: 'guided_tree', turns: [{ from: 'fathom', node: `calendar:${w.dad}:${itemId(50)}`, text: 'Other person already asked' }] } });
    w.s.fact('samPhone', 'sam', 'own', { type: 'entry', item: itemId(82), op: 'create', set: { date: '2026-10-17', mode: 'guided_tree', turns: [{ from: 'fathom', node: `calendar:${w.dad}:${itemId(50)}`, text: 'Yesterday does not consume today' }] } });
    snap = w.snapshot();
    expect(guidanceContext(snap, w.sam, clock, undefined, w.access(snap, w.sam)).events).toEqual([{ id: `${w.dad}:${itemId(50)}`, eventId: itemId(50), title: 'dad 50' }]);
  });

  it('selects ended timed occurrences by viewer-zone instant, including midnight and spanning events', () => {
    const w = calendarFamily();
    w.event('mum', 1, { start: { date: '2026-10-17', time: '23:00', tz: 'UTC' }, end: { date: '2026-10-18', time: '00:00', tz: 'UTC' } });
    w.event('mum', 2, { start: { date: '2026-10-18', time: '11:00', tz: 'UTC' }, end: { date: '2026-10-18', time: '13:00', tz: 'UTC' } });
    w.event('mum', 3, { start: { date: '2026-10-16', time: '11:00', tz: 'UTC' }, end: { date: '2026-10-18', time: '11:00', tz: 'UTC' } });
    w.event('mum', 4, { start: { date: '2026-10-17', time: '18:00', tz: 'America/Los_Angeles' }, end: { date: '2026-10-17', time: '19:00', tz: 'America/Los_Angeles' } });
    w.event('mum', 5, { status: 'cancelled' });
    w.event('mum', 6, { start: { date: '2026-10-18' } });
    w.event('mum', 7, { start: { date: '2026-10-18', time: '23:00', tz: 'UTC' }, end: { date: '2026-10-19', time: '00:00', tz: 'UTC' } });
    const snap = w.snapshot();
    const events = guidanceContext(snap, w.sam, { nowSec: utc(2026, 10, 18), tz: 'UTC' }, undefined, w.access(snap, w.sam)).events;
    expect(events.map((event) => event.title)).toEqual(['mum 1', 'mum 4', 'mum 3']);
  });

  it('asks about an inclusive all-day event from the following local midnight, across DST', () => {
    const w = calendarFamily();
    // The last occupied day is the 23-hour spring-forward day in London.
    w.event('mum', 90, { start: { date: '2026-03-28' }, end: { date: '2026-03-29' } });
    const snap = w.snapshot(); const access = w.access(snap, w.sam);
    expect(guidanceContext(snap, w.sam, { nowSec: utc(2026, 3, 29, 22, 59), tz: 'Europe/London' }, undefined, access).events).toEqual([]);
    const atMidnight = guidanceContext(snap, w.sam, { nowSec: utc(2026, 3, 29, 23), tz: 'Europe/London' }, undefined, access);
    expect(atMidnight.date).toBe('2026-03-30');
    expect(atMidnight.events).toEqual([{ id: `${w.mum}:${itemId(90)}`, eventId: itemId(90), title: 'mum 90' }]);
    expect(guidanceContext(snap, w.sam, { nowSec: utc(2026, 3, 30, 8), tz: 'Europe/London' }, undefined, access).events).toEqual(atMidnight.events);
    expect(guidanceContext(snap, w.sam, { nowSec: utc(2026, 3, 31, 8), tz: 'Europe/London' }, undefined, access).events).toEqual([]);
  });
});
