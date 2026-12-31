import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { blankCalendarForm } from './form';
import { formFault } from './form-check';
import CalendarFormFields from './CalendarFormFields.svelte';

const form = (zone: string) => ({ ...blankCalendarForm('2026-12-22', 'Europe/London'), summary: 'Call', zone });

describe('choosing a time zone', () => {
  it('a city that names one zone is accepted', async () => {
    const { resolveZone } = await import('./zone');
    expect(resolveZone('New York')).toBe('America/New_York');
    expect(resolveZone(' london ')).toBe('Europe/London');
    expect(resolveZone('Europe/London')).toBe('Europe/London');
    expect(resolveZone('UTC')).toBe('UTC');
    expect(resolveZone('Atlantis')).toBe('Atlantis');
    expect(resolveZone('')).toBe('');
    expect(formFault(form('New York'))).toBeNull();
  });
  it('a blank zone stays blank, for a file that names a zone Fathom does not know', async () => {
    const { withZones } = await import('./zone');
    expect(withZones(form('')).zone).toBe('');
    expect(formFault(form(''))?.field).toBe('event-zone');
  });
  it('the box offers the zones to choose from', () => {
    const body = render(CalendarFormFields, { props: { form: form('Europe/London'), people: [], children: [] } }).body;
    expect(body).toMatch(/<input[^>]*id="event-zone"[^>]*list="event-zones"|<input[^>]*list="event-zones"[^>]*id="event-zone"/);
    expect(body).toContain('<datalist id="event-zones">');
    expect(body).toContain('value="Europe/London"');
  });
});
