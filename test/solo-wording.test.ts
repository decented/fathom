import { render } from 'svelte/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { successorConfig } from '../src/lib/app/device-removal';
import type { ProfileSession } from '../src/lib/app/runtime';
import { members } from '../src/lib/views';
import { familyWorld, GUARDIAN_ANSWERS } from './fakes/family-world';
import TodayScreen from '../src/lib/ui/today/TodayScreen.svelte';
import LogList from '../src/lib/ui/log/LogList.svelte';
import { newProjectRequest } from '../src/lib/ui/plan/requests';
import PlanScreen from '../src/lib/ui/plan/PlanScreen.svelte';
import CalendarScreen from '../src/lib/ui/calendar/CalendarScreen.svelte';
import CalendarFormFields from '../src/lib/ui/calendar/CalendarFormFields.svelte';
import { blankCalendarForm } from '../src/lib/ui/calendar/form';
import EntryEditorScreen from '../src/lib/ui/log/EntryEditor.svelte';
import { EntryEditor } from '../src/lib/ui/log/editor.svelte';
import SettingsIndex from '../src/lib/ui/settings/SettingsIndex.svelte';
import BackupSection from '../src/lib/ui/settings/BackupSection.svelte';
import FamilySection from '../src/lib/ui/settings/FamilySection.svelte';

const state = vi.hoisted(() => ({ session: null as ProfileSession | null, url: new URL('http://localhost/') }));
vi.mock('$app/state', () => ({ page: { get url() { return state.url; }, params: {}, state: {} } }));
vi.mock('$app/navigation', () => ({ goto: async () => undefined }));
vi.mock('../src/lib/ui/shell/shell.svelte', () => ({
  shell: {
    get snap() {
      const session = state.session!, snap = session.snapshot()!;
      return { session, sessionState: session.state(), profile: session.profile, profiles: [session.profile], people: members(snap), viewing: session.profile.person };
    },
    editsHeld: false, finishingRestore: false, weekStart: 1, after: () => () => undefined,
  },
}));
vi.mock('../src/lib/ui/log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return state.session!.snapshot(); } }) }));

// Only the workflow people deliberately open in order to add somebody uses the relationship terms.
const addSomeoneRoutes = new Set(['/settings/family/add']);
const relationshipWords = /family|guardian|child|everyone|sending/i;
const contents = (html: string) => html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

describe('the language of a signed-in solo adult', () => {
  beforeAll(async () => {
    const w = familyWorld();
    const row = await w.setUpGuardian({ ...GUARDIAN_ANSWERS, kind: 'solo', name: 'Riley', deviceLabel: 'Tablet' }, { lock: false });
    state.session = await w.open(w.main.runtime, row);
  });
  afterAll(async () => { await state.session?.close(); });

  for (const [route, expected, show] of [
    ['/', 'Still to come', () => render(TodayScreen)],
    ['/log', 'Journal', () => render(LogList)],
    ['/plan', 'No to-dos yet.', () => render(PlanScreen)],
    ['/calendar', 'New event', () => render(CalendarScreen)],
    ['/calendar/new', 'Only you can see this event.', () => render(CalendarFormFields, {
      props: { solo: true, form: blankCalendarForm('2026-12-04', 'UTC'), people: members(state.session!.snapshot()!), children: [] },
    })],
    ['/log/new', 'Only you can read this.', () => {
      const session = state.session!, owner = session.profile.person;
      const editor = new EntryEditor(session, { kind: 'new', id: '01'.repeat(16), owner, date: '2026-12-04' }, owner);
      return render(EntryEditorScreen, { props: { editor, onsaved: () => undefined, ondiscarded: () => undefined } });
    }],
    ['/settings', 'People', () => render(SettingsIndex)],
    ['/settings/family', 'Only you use this Fathom.', () => render(FamilySection)],
    ['/settings/backup', 'Export now', () => render(BackupSection)],
  ] as const) {
    it(route, () => {
      state.url = new URL(route, state.url);
      const words = contents(show().body);
      expect(words).toContain(expected);
      expect(addSomeoneRoutes.has(route)).toBe(false);
      expect(words).not.toMatch(relationshipWords);
    });
  }

  it('uses personal wording for an already-shared project on an older solo profile', async () => {
    const session = state.session!, owner = session.profile.person;
    const request = newProjectRequest(session.snapshot()!, owner, '03'.repeat(16), {
      title: 'Garden', description: '', deadline: { kind: 'none' },
    }, true);
    expect((await session.fathom().save(request)).ok).toBe(true);
    state.url = new URL('/plan', state.url);
    await expect.poll(() => contents(render(PlanScreen).body)).toContain('Shared project');
    const words = contents(render(PlanScreen).body);
    expect(words).toContain('Garden');
    expect(words).not.toMatch(relationshipWords);
  });

  it('says where the newest keys are when an entry can\'t be saved for want of them, and keeps the words written', async () => {
    const session = state.session!, owner = session.profile.person, f = session.fathom(), snap = f.snapshot()!;
    // A newer root of theirs is named that this device hasn't got: another device made it.
    const named = successorConfig(snap, snap.records.at(-1)!.vaults.find((v) => v.pubkey === owner)!, 'e7'.repeat(32), 2, '2026-01-01T00:00:00.000Z').req;
    expect(await f.saveMany([named])).toMatchObject({ ok: true });
    const editor = new EntryEditor(session, { kind: 'new', id: '04'.repeat(16), owner, date: '2026-12-04' }, owner); editor.text = 'Kept on the page';
    expect(await editor.save()).toBe(false);
    state.url = new URL('/log/new', state.url);
    const words = contents(render(EntryEditorScreen, { props: { editor, onsaved: () => undefined, ondiscarded: () => undefined } }).body);
    expect(words).toContain('The newest keys are on another device of yours. Open Fathom there. If you no longer have it, remove it in Settings, Devices.');
    expect(editor.text).toBe('Kept on the page'); expect(words).not.toMatch(relationshipWords);
  });

  it('keeps the relationship-specific add forms on the one opt-in route', () => {
    state.url = new URL('/settings/family/add', state.url);
    expect(addSomeoneRoutes.has(state.url.pathname)).toBe(true);
    expect(contents(render(FamilySection, { props: { adding: true } }).body)).toMatch(/add a child/i);
  });
});
