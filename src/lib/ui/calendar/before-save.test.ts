import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import type { ComponentProps } from 'svelte';
import { makeFixtureFamily } from '../../../../test/fixtures/family';
import { blankCalendarForm } from './form';
import { clockLabel } from '../log/format';
import BeforeSave from './BeforeSave.svelte';

const words = (props: ComponentProps<typeof BeforeSave>) => render(BeforeSave, { props }).body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const compact = (s: string) => s.replace(/\s+/g, ' ');
function fixture(): ComponentProps<typeof BeforeSave> {
  const family = makeFixtureFamily();
  const { mum, sam, ada } = family.people;
  const original = { ...blankCalendarForm('2026-12-04', 'Europe/London'), summary: 'Swimming', startTime: '16:00', hasEnd: true, endTime: '17:15',
    children: [sam.pubkey, ada.pubkey] };
  return { form: { ...original, endTime: '17:30' }, original, editing: true, scope: 'occurrence', viewer: mum.pubkey,
    record: { ...family.record, devices: { ...family.record.devices, [ada.pubkey]: [] } }, solo: false,
    audienceOwner: null, knownChildren: original.children, localPeople: [] };
}

describe('who can see a calendar change', () => {
  it('names the existing readers and distinguishes a listed person without a profile', () => {
    const p = fixture(), body = words(p);
    expect(body).toContain(compact('Swimming finishes at ' + clockLabel('17:30') + ' this Friday. It was ' + clockLabel('17:15') + '.'));
    expect(body).toContain('Dad and Sam can see the change.');
    expect(body).toContain('Ada is on the list too, but has no profile yet.');
    expect(body).toContain('Nobody new.');
  });

  it('distinguishes a new reader from an unchanged list and recognises a local profile', () => {
    const p = fixture(), [sam, ada] = p.original.children;
    const body = words({ ...p, scope: 'series', knownChildren: [sam!], localPeople: [ada!] });
    expect(body).toContain('Dad, Sam and Ada can see the change.');
    expect(body).toContain('Added to the audience: Ada.');
    expect(body).not.toContain('Nobody new');
    expect(body).not.toContain('no profile');
  });

  it('uses the owner-chose sentence without interpreting the private audience of another guardian', () => {
    const body = words({ ...fixture(), audienceOwner: 'Mum', knownChildren: null });
    expect(body).toContain('All guardians, and the children Mum chose, can see this event. Only Mum can change who sees it.');
    expect(body).not.toMatch(/Sam|Ada|Nobody new/);
  });
});
