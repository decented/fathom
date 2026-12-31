import { describe, expect, it } from 'vitest';
import { moveCalendarStart, withCaptured, blankCalendarForm, calendarForm, formValues, readCalendarForm } from './form';
import { validCalendarValues } from './requests';
const tier = 'aa'.repeat(16);
describe('calendar forms', () => {
  it('keeps raw invalid draft values while refusing them on save', () => {
    const form = {...blankCalendarForm('2026-10-19','Europe/London'), summary:'Visit', frequency:'WEEKLY' as const,interval:'two'};
    expect(readCalendarForm(form)?.interval).toBe('two');
    expect(() => formValues(form,tier)).toThrow();
    expect(readCalendarForm({...form,reminders:[-1]})).toBeNull();
  });
  it('carries explicit endpoints when moving starts while preserving elapsed duration across zones', () => {
    const form = {...blankCalendarForm('2026-10-24','Europe/London'),hasEnd:true,startTime:'10:00',endDate:'2026-10-24',endTime:'13:00',endZone:'Europe/Paris'};
    const next = moveCalendarStart(form,{date:'2026-10-25',time:'16:00'});
    expect(next.endDate).toBe('2026-10-25'); expect(next.endTime).toBe('19:00');
    const allDay = moveCalendarStart({...form,allDay:true,endDate:'2026-10-27'},{date:'2026-10-26'});
    expect(allDay.endDate).toBe('2026-10-29');
    expect(moveCalendarStart({...form,hasEnd:false},{date:'2026-10-25'}).hasEnd).toBe(false);
  });
  it('round trips independent endpoint zones, repeat limits and explicit no-reminders', () => {
    const event = {eventId:'event',summary:'Flight',start:{date:'2026-10-19',time:'10:00',tz:'Europe/London'},end:{date:'2026-10-19',time:'15:00',tz:'Europe/Paris'},rrule:'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=4',reminders:[]};
    const form = calendarForm(event,[],'UTC');
    expect(form.zone).toBe('Europe/London'); expect(form.endZone).toBe('Europe/Paris');
    const values = formValues(form,tier);
    expect(values.rrule).toBe(event.rrule); expect(values.reminders).toEqual([]);
    expect(values.start).toEqual(event.start); expect(values.end).toEqual(event.end);
    expect(validCalendarValues(values)).toBe(true);
  });
  it('keeps a saved event\'s length when a post that gives no end changes its start', () => {
    const saved = {...blankCalendarForm('2027-01-05','Europe/London'),hasEnd:true,startTime:'19:00',endDate:'2027-01-05',endTime:'20:00'};
    const post = {summary:'Swim',startDate:'2027-01-04',startTime:'19:00',zone:'Europe/London',allDay:false};
    expect(withCaptured(saved,post)).toMatchObject({startDate:'2027-01-04',hasEnd:true,endDate:'2027-01-04',endTime:'20:00'});
    expect(withCaptured(saved,{...post,startDate:'2027-01-12',startTime:'19:30'})).toMatchObject({endDate:'2027-01-12',endTime:'20:30'});
    expect(withCaptured(saved,{...post,zone:'Europe/Paris'})).toMatchObject({endDate:'2027-01-04',endTime:'19:00'});
    expect(withCaptured(saved,{...post,hasEnd:true,endDate:'2027-01-09',endTime:'21:00'})).toMatchObject({endDate:'2027-01-09',endTime:'21:00'});
    // All day in one and timed in the other: the end moves by the same number of days.
    expect(withCaptured({...saved,allDay:true,endDate:'2027-01-07'},{...post,allDay:true})).toMatchObject({endDate:'2027-01-06'});
    expect(withCaptured(saved,{...post,allDay:true,startTime:''})).toMatchObject({endDate:'2027-01-04'});
    // A date or a zone the post left blank is for the person to fill in.
    expect(withCaptured(saved,{...post,startDate:''})).toMatchObject({endDate:'2027-01-05',endTime:'20:00'});
    expect(withCaptured(saved,{...post,zone:''})).toMatchObject({zone:'',endDate:'2027-01-04',endTime:'20:00'});
    expect(withCaptured({...saved,hasEnd:false},post).hasEnd).toBe(false);
  });
});
