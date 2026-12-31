import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import CalendarEditor from './CalendarEditor.svelte';

vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { profile: { person: 'aa'.repeat(32) }, session: null, people: [] }; }, editsHeld: false } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ value: null }) }));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/calendar/new?capture=1') } }));
vi.mock('$app/navigation', () => ({ goto: async () => undefined }));

const SENTENCE = 'Fathom couldn’t find a date. Check the post and add it below.';
const review = (fields: object) => ({ fields, check: () => true, original: async () => undefined });
const page = (fields: object): string => render(CalendarEditor, { props: { capture: review(fields) } }).body;

describe('reviewing a post with no date', () => {
  it('says that no date was found', () => expect(page({ summary: 'hello there nothing here' })).toContain(SENTENCE));
  it('says nothing when there is one', () => expect(page({ summary: 'Fete', startDate: '2026-12-24' })).not.toContain(SENTENCE));
});
