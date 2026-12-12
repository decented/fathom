import { describe, expect, it } from 'vitest';
import { backTarget, type BackShell } from './back-target';

const OPEN: BackShell = { covered: false, session: true };
const owner = 'a'.repeat(64);
const to = (href: string, shell: BackShell = OPEN): string | null => backTarget(new URL(href, 'https://localhost'), shell);

describe('where hardware Back goes: the parent of the screen showing', () => {
  it('Today is the top: Back leaves the app', () => {
    expect(to('/')).toBeNull();
    expect(to('/?x=1')).toBeNull();
  });

  it('a section root goes to Today', () => {
    for (const root of ['/log', '/plan', '/calendar', '/timeline', '/settings']) expect(to(root), root).toBe('/');
    expect(to('/calendar?view=week&date=2026-12-02')).toBe('/');
    expect(to('/log?date=2026-12-02')).toBe('/');
    expect(to('/log/')).toBe('/');
    expect(to('/timeline')).toBe('/');
  });

  it('a settings page goes to Settings; a page below one goes to that page', () => {
    for (const page of ['about', 'backup', 'communities', 'devices', 'family', 'me', 'models', 'reminders', 'storage', 'sync', 'this-device', 'device-setup']) expect(to(`/settings/${page}`), page).toBe('/settings');
    expect(to('/settings/this-device/connect')).toBe('/settings/this-device');
    expect(to('/settings/family/add')).toBe('/settings/family');
    expect(to('/settings/child-device-setup?child=x')).toBe('/settings');
    expect(to('/settings/storage/anything/deeper')).toBe('/settings');
    expect(to('/settings/nothing-here')).toBe('/settings');
  });

  it('the calendar: new events (with any query, a capture too) and events go to the calendar; the editor of an event goes to the event', () => {
    expect(to('/calendar/new')).toBe('/calendar');
    expect(to('/calendar/new?date=2026-12-02')).toBe('/calendar');
    expect(to('/calendar/new?capture=1')).toBe('/calendar');
    expect(to('/calendar/new?draft=d1')).toBe('/calendar');
    expect(to(`/calendar/event/${owner}/e1`)).toBe('/calendar');
    expect(to(`/calendar/event/${owner}/e1?occurrence=2026-12-02`)).toBe('/calendar');
    expect(to('/calendar/community/f1/ev1')).toBe('/calendar');
    expect(to(`/calendar/event/${owner}/e1/edit`)).toBe(`/calendar/event/${owner}/e1`);
    expect(to(`/calendar/event/${owner}/e1/edit?draft=d&scope=occurrence&occurrence=2026-12-02`)).toBe(`/calendar/event/${owner}/e1?occurrence=2026-12-02`);
  });

  it('keeps the calendar day through event creation, edits and saves, ignoring invalid targets', () => {
    const from = '/calendar?view=day&date=2026-10-20';
    const query = `from=${encodeURIComponent(from)}`;
    const event = `/calendar/event/${owner}/e1`;
    expect(to(`/calendar/new?${query}`)).toBe(from);
    expect(to(`${event}/edit?${query}&occurrence=2026-10-20`)).toBe(`${event}?${query}&occurrence=2026-10-20`);
    expect(to(`${event}?${query}`)).toBe(from);
    expect(to(event, { ...OPEN, calendarFrom: from })).toBe(from);
    expect(to(event, { ...OPEN, calendarFrom: '/calendar?view=day&date=2026-02-30' })).toBe('/calendar');
    expect(to(event, { ...OPEN, calendarFrom: 'https://example.org' })).toBe('/calendar');
  });

  it('the log: a new entry and an entry go to the log; the editor goes to the entry, keeping the owner', () => {
    expect(to('/log/new')).toBe('/log');
    expect(to('/log/new?guided=1')).toBe('/log');
    expect(to('/log/e1')).toBe('/log');
    expect(to(`/log/e1?owner=${owner}&saved=1`)).toBe('/log');
    expect(to('/log/e1/edit')).toBe('/log/e1');
    expect(to(`/log/e1/edit?owner=${owner}&draft=d1`)).toBe(`/log/e1?owner=${owner}`);
    expect(to('/log/e1/edit?owner=not-a-key')).toBe('/log/e1');
  });

  it('the plan: items go to the plan, a form to its project, and an item opened from the calendar goes back to that calendar page', () => {
    expect(to('/plan/project/new')).toBe('/plan');
    expect(to('/plan/project/p1')).toBe('/plan');
    expect(to(`/plan/project/p1?owner=${owner}`)).toBe('/plan');
    expect(to('/plan/todo/t1')).toBe('/plan');
    expect(to('/plan/project/p1/edit')).toBe('/plan/project/p1');
    expect(to(`/plan/project/p1/edit?owner=${owner}`)).toBe(`/plan/project/p1?owner=${owner}`);
    const from = '/calendar?view=week&date=2026-12-02';
    expect(to(`/plan/todo/t1?owner=${owner}&from=${encodeURIComponent(from)}`)).toBe(from);
    expect(to(`/plan/project/p1/edit?owner=${owner}&from=${encodeURIComponent(from)}`)).toBe(`/plan/project/p1?owner=${owner}&from=${encodeURIComponent(from)}`);
    expect(to(`/plan/todo/t1?from=${encodeURIComponent('/settings/device-setup')}`)).toBe('/plan');
  });

  it('the timeline: a portfolio goes to the timeline, its editor to the portfolio, the evidence file to the portfolio it was opened from', () => {
    expect(to('/timeline?portfolio=new')).toBe('/timeline');
    expect(to('/timeline?portfolio=p1')).toBe('/timeline');
    expect(to(`/timeline?portfolio=p1&owner=${owner}`)).toBe('/timeline');
    expect(to('/timeline?portfolio=p1&edit')).toBe('/timeline?portfolio=p1');
    expect(to(`/timeline?portfolio=p1&owner=${owner}&edit`)).toBe(`/timeline?portfolio=p1&owner=${owner}`);
    expect(to('/timeline?portfolio=new&edit')).toBe('/timeline');
    expect(to('/timeline?proof=p1')).toBe('/timeline?portfolio=p1');
    expect(to(`/timeline?proof=p1&owner=${owner}`)).toBe(`/timeline?portfolio=p1&owner=${owner}`);
    expect(to('/timeline?proof')).toBe('/timeline');
    expect(to('/timeline?proof=')).toBe('/timeline');
  });

  it('the verifier goes to the timeline with a profile open, and leaves the app without one', () => {
    expect(to('/verify')).toBe('/timeline');
    expect(to('/verify/')).toBe('/timeline');
    expect(to('/verify', { covered: false, session: false })).toBeNull();
  });

  it('an address the app does not know goes to Today', () => {
    for (const href of ['/nothing', '/log/a/b/c/d', '/timeline/x', '/calendar/event']) expect(to(href), href).not.toBeNull();
    expect(to('/nothing')).toBe('/');
    expect(to('/timeline/x')).toBe('/');
  });

  it('is not ours on the lock, the picker, the handover cover and the device set-up frame, whatever the address', () => {
    const lockOrPicker: BackShell = { covered: false, session: false };
    const cover: BackShell = { covered: true, session: true };
    for (const href of ['/', '/log', '/settings/models', '/calendar/new?capture=1', '/verify', '/setup', '/plan/project/p1/edit']) {
      expect(to(href, lockOrPicker), `lock or picker ${href}`).toBeNull();
      expect(to(href, cover), `cover or set-up frame ${href}`).toBeNull();
      expect(to(href, { covered: true, session: false }), `${href}`).toBeNull();
    }
  });

  it('is not ours on a first-run page: not with a profile open, not with a profile locked', () => {
    for (const href of ['/setup', '/setup/', '/setup/sign-in', '/setup/style', '/setup/who', '/setup/forgotten?profile=p', '/setup/device', '/setup/child-device', '/setup/restore', '/setup/working']) {
      expect(to(href), href).toBeNull();
      expect(to(href, { covered: false, session: false }), href).toBeNull();
    }
  });

  it('never goes to an action address: a capture, a set-up, a pairing, or first run', () => {
    const action = /capture|device-setup|\/connect|^\/setup|sign-in/;
    const hrefs = [
      '/calendar/new?capture=1', '/calendar/new', '/settings/this-device/connect', '/settings/device-setup', '/settings/child-device-setup?child=x', '/settings/device-setup/deeper', '/settings/this-device/connect/x',
      '/settings/family/add', `/calendar/event/${owner}/e1/edit?capture=1`, '/log/new?voice=1', '/timeline?proof', '/verify', '/plan/todo/t1?from=%2Fsetup%2Fsign-in', '/plan/todo/t1?from=%2Fcalendar%2Fnew%3Fcapture%3D1',
    ];
    for (const href of hrefs) {
      const target = to(href);
      if (target !== null) expect(target, href).not.toMatch(action);
    }
  });
});

it('returns from a journal marker or community event to the exact calendar page', () => {
  const from = '/calendar?view=agenda&date=2026-11-02';
  const query = 'from=' + encodeURIComponent(from);
  expect(to('/calendar/community/group/event?' + query)).toBe(from);
  expect(to('/log?date=2026-11-02&' + query)).toBe(from);
  expect(to('/log/id?owner=' + owner + '&' + query)).toBe(from);
  expect(to('/log/id/edit?owner=' + owner + '&' + query)).toBe('/log/id?owner=' + owner + '&' + query);
  expect(to('/log/id?from=%2Fsetup')).toBe('/log');
  expect(to('/log/new?' + query)).toBe('/log');
});
