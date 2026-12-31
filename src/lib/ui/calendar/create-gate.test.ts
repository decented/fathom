import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { familyWorld } from '../../../../test/fakes/family-world';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { familyFact, latestRecordEvent, nextRecord } from '../../app/records';
import type { Snapshot } from '../../core';

// Spec 09 §3: a guardian who is not managing cannot create a calendar event in this version, and the screen says so before they start: the calendar offers no "New
// event" and the new-event page shows no form (so not "All guardians can read and edit this event"). Drawn by the server renderer through the real components,
// with the shell and the live snapshot standing in for the open profile (the repository has no DOM test environment; the editor's form is made by an effect, which
// the server renderer does not run, so what it shows here is everything before the form).

const state = vi.hoisted(() => ({ snap: null as unknown, viewer: '' }));
vi.mock('../shell/shell.svelte', () => ({
  shell: { get snap() { return { profile: { person: state.viewer }, session: null, people: [], viewing: null }; }, editsHeld: false, weekStart: 1, after: () => () => undefined },
}));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return state.snap as Snapshot | null; } }) }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/calendar') } }));
vi.mock('$app/navigation', () => ({ goto: async () => undefined }));

const BOB = { pubkey: 'ab'.repeat(32), name: 'Bob', colour: 'green' };

/** A family of the managing guardian (Alex) with a second guardian, Bob, joined. */
async function joined(): Promise<{ snap: Snapshot; manager: string }> {
  const w = familyWorld();
  const row = await w.setUpGuardian();
  const session = await w.open(w.main.runtime, row);
  await session.withHost(async (host) => {
    const prev = latestRecordEvent(host.fathom().snapshot()!)!;
    const record = signDeterministic({ kind: 4464, tags: [], created_at: prev.created_at + 1, content: nextRecord(prev, { guardians: [...JSON.parse(prev.content).guardians, BOB] }) }, w.identity.secretKey);
    expect((await host.fathom().saveMany([familyFact(record)])).ok).toBe(true);
  });
  return { snap: session.snapshot()!, manager: row.person };
}

const SENTENCE = 'Only the managing guardian can create calendar events in this version. You can read and edit the events other guardians create.';
const NEW_EVENT = /href="\/calendar\/new/;

describe('the calendar for a guardian who is not managing', () => {
  it('offers no New event, and says why', async () => {
    const { default: CalendarScreen } = await import('./CalendarScreen.svelte');
    const { snap } = await joined();
    state.snap = snap;
    state.viewer = BOB.pubkey;
    const html = render(CalendarScreen).body;
    expect(html).not.toMatch(NEW_EVENT);
    expect(html).toContain(SENTENCE);
  });
  it('the managing guardian is still offered New event, with no such sentence', async () => {
    const { default: CalendarScreen } = await import('./CalendarScreen.svelte');
    const { snap, manager } = await joined();
    state.snap = snap;
    state.viewer = manager;
    const html = render(CalendarScreen).body;
    expect(html).toMatch(NEW_EVENT);
    expect(html).not.toContain(SENTENCE);
  });
  it('the new-event page says so and is not left waiting on a form that never comes', async () => {
    const { default: CalendarEditor } = await import('./CalendarEditor.svelte');
    const { snap, manager } = await joined();
    state.snap = snap;
    state.viewer = BOB.pubkey;
    const blocked = render(CalendarEditor).body;
    expect(blocked).toContain(SENTENCE);
    expect(blocked).not.toContain('All guardians can read and edit');
    expect(blocked).not.toContain('Loading');
    state.viewer = manager;
    expect(render(CalendarEditor).body).not.toContain(SENTENCE);
  });
  it('a child at the new-event address is not told they can edit events', async () => {
    const { default: CalendarEditor } = await import('./CalendarEditor.svelte');
    const { snap } = await joined();
    state.snap = snap;
    state.viewer = 'cd'.repeat(32);
    expect(render(CalendarEditor).body).not.toContain('You can read and edit the events other guardians create.');
  });
});
