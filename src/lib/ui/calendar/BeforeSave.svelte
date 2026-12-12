<script lang="ts">
  import type { FamilyRecord } from '../../core/family/record';
  import { isCalendarDate } from '../../core/calendar';
  import { clockLabel, dayHeading, weekdayLabel, weekdayName } from '../log/format';
  import { personNames } from '../person-names';
  import { t, type MessageId } from '../t';
  import { WEEKDAYS, type CalendarForm } from './form';

  let { form, original, editing, scope, record, viewer, solo, audienceOwner, knownChildren, localPeople }: {
    form: CalendarForm; original: CalendarForm; editing: boolean; scope: 'occurrence' | 'series' | 'following';
    record: FamilyRecord; viewer: string; solo: boolean; audienceOwner: string | null;
    knownChildren: readonly string[] | null; localPeople: readonly string[];
  } = $props();

  const title = $derived(form.summary.trim() || t('calendar.newEvent'));
  const day = $derived(isCalendarDate(form.startDate) ? weekdayName(form.startDate) : '');
  function whenOn(date: string, end = false) {
    const weekday = weekdayName(date);
    if (scope === 'following') return t('calendar.fromDay', { day: dayHeading(date) });
    if (scope === 'series' && form.frequency !== 'none') {
      if (form.frequency === 'WEEKLY' && form.interval === '1' && (!end || form.startDate === form.endDate)) {
        const names = form.days.map(value => ({ name: weekdayLabel(WEEKDAYS.indexOf(value), 'long') }));
        return t('calendar.everyDayName', { day: personNames(names) || weekday });
      }
      return t('calendar.inSeries');
    }
    return t('calendar.thisDay', { day: weekday });
  }
  const when = $derived(day ? whenOn(form.startDate) : '');
  const change = $derived.by(() => {
    if (!day) return t('calendar.chooseDateSummary');
    const times = !form.allDay && /^\d{2}:\d{2}$/.test(form.startTime);
    const ends = times && form.hasEnd && /^\d{2}:\d{2}$/.test(form.endTime);
    if (!editing) {
      const date = dayHeading(form.startDate);
      if (!times) return t('calendar.newDaySummary', { title, date });
      const start = clockLabel(form.startTime);
      if (!ends) return t('calendar.newStartSummary', { title, date, start });
      const end = form.endDate === form.startDate && form.endZone === form.zone ? clockLabel(form.endTime)
        : t('calendar.dayAndTime', { date: dayHeading(form.endDate), time: clockLabel(form.endTime) });
      return t('calendar.newTimeSummary', { title, date, start, end });
    }
    if (times && !original.allDay && form.startTime !== original.startTime && original.startTime) {
      return t('calendar.beforeStart', { title, time: clockLabel(form.startTime), when, old: clockLabel(original.startTime) });
    }
    if (ends && original.hasEnd && !original.allDay && form.endTime !== original.endTime && original.endTime) {
      return t('calendar.beforeEnd', { title, time: clockLabel(form.endTime), when: whenOn(form.endDate, true), old: clockLabel(original.endTime) });
    }
    const labels: [readonly (keyof CalendarForm)[], MessageId][] = [
      [['summary'], 'calendar.title'], [['description'], 'calendar.description'], [['location'], 'calendar.location'],
      [['startDate', 'startTime', 'allDay', 'zone'], 'calendar.startDate'], [['hasEnd', 'endDate', 'endTime', 'endZone'], 'calendar.endDate'],
      [['days', 'frequency', 'interval', 'repeatEnd', 'untilDate', 'count'], 'calendar.repeat'],
      [['participants'], 'calendar.participants'], [['reminders'], 'calendar.reminders'], [['children'], 'calendar.audience'],
    ];
    const changed = labels.filter(([keys]) => keys.some(k => JSON.stringify(form[k]) !== JSON.stringify(original[k]))).map(([, key]) => ({ name: t(key) }));
    return t('calendar.beforeFields', { title, fields: personNames(changed), when });
  });

  const audience = $derived.by(() => {
    if (solo) return t('calendar.onlyYou');
    if (audienceOwner) return t('calendar.audience.ownerChose', { name: audienceOwner });
    if (editing && knownChildren === null) return t('calendar.selectedAudience');
    const members = [...record.guardians, ...record.children.filter(c => form.children.includes(c.pubkey))].filter(p => p.pubkey !== viewer);
    const hasProfile = (person: { pubkey: string }) => !!record.devices[person.pubkey]?.length || localPeople.includes(person.pubkey);
    const withProfile = members.filter(hasProfile);
    const without = members.filter(person => !hasProfile(person));
    const additions = record.children.filter(c => form.children.includes(c.pubkey) && !knownChildren?.includes(c.pubkey));
    const removals = record.children.filter(c => !form.children.includes(c.pubkey) && knownChildren?.includes(c.pubkey));
    const names = personNames(withProfile) || t('calendar.audience.you');
    const lines = [editing ? t('calendar.audience.changeReaders', { names }) : t('calendar.audience.newReaders', { names })];
    for (const person of without) lines.push(t('calendar.audience.noProfile', { name: person.name }));
    if (editing) {
      if (additions.length) lines.push(t('calendar.audience.added', { names: personNames(additions) }));
      if (removals.length) lines.push(t('calendar.audience.removed', { names: personNames(removals) }));
      if (!additions.length && !removals.length) lines.push(t('calendar.audience.nobodyNew'));
    }
    return lines.join(' ');
  });
</script>

<div class="pre-save" aria-live="polite">
  <p>{change}</p><p>{audience}</p>
</div>

<style>
  .pre-save { margin-top: 1rem; padding-block-start: .6rem; border-block-start: 2px solid var(--paper-ink); overflow-wrap: anywhere; }
  p { margin: .25rem 0; line-height: 1.25; }
  p:first-child { font-family: var(--display); font-weight: 700; font-size: 1.125em; }
</style>
