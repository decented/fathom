import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import CalendarFormFields from '../CalendarFormFields.svelte';
import { blankCalendarForm } from '../form';

const body = (repeatUnread?: boolean, post?: string) => render(CalendarFormFields, { props: { form: blankCalendarForm('2026-12-01', 'Europe/London'), people: [], children: [], repeatUnread, post } }).body;

it('says beside the repeat, and to a screen reader on it, that the post mentions a repeat that was not filled in', () => {
  expect(body()).not.toContain('event-repeat-unread');
  expect(body(true)).toMatch(/<select id="event-repeat" aria-describedby="event-repeat-unread"[\s\S]*?<p id="event-repeat-unread"[^>]*>The post mentions a repeat/);
  // The post can be opened there, to check it; without a note, or for a photo, which is shown itself, there is none.
  expect(body(true, 'Yoga in term time')).toMatch(/event-repeat-unread"[^>]*>[^<]*<\/p>[\s\S]*?<details[\s\S]*?Show the post[\s\S]*?Yoga in term time/);
  expect(body(true)).not.toContain('<details');
  expect(body(false, 'Yoga')).not.toContain('<details');
});
