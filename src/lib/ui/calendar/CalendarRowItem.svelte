<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import type { CalendarRow } from '../../views/calendar';
  import { isWallTime } from '../../core/calendar';
  import { shell } from '../shell/shell.svelte';
  import { occurrenceChange } from './occurrence-change';
  import { clockLabel, longDate } from '../log/format';
  import { t } from '../t';
  import { calendarEventHref, deadlineHref, withCalendarFrom } from './navigation';

  // `back` is the calendar page this row is drawn on; events and deadlines carry it so Back from the item returns there.
  // `deadlineTo` is where it goes, already checked against the local data (deadlineLink); without it the item itself.
  // Each mark carries the person's initial, so whose it is never rests on colour alone. `ownerName` is the owner of a deadline or log marker; `unmarked` leaves the marks off.
  let { row, back, deadlineTo, ownerName, unmarked = false }: { row: CalendarRow; back?: string; deadlineTo?: string; ownerName?: string; unmarked?: boolean } = $props();
  const marker = $derived(row.kind === 'event' && isWallTime(row.start) ? occurrenceChange(row.source.event, row.occurrence, row.start.tz) : null);
  function openOwner(): void { shell.setViewing(row.owner); }
</script>

<li class="calendar-row" class:soft={row.kind === 'deadline' && row.hardness === 'soft'} class:completed={row.kind === 'deadline' && row.completed}>
  {#if row.kind === 'event'}
    <a href={calendarEventHref(row.owner, row.id, row.recurrenceId, back)}>
      <span class="when">{row.allDay ? t('calendar.allDay') : isWallTime(row.start) ? clockLabel(row.start.time) : ''}</span>
      <span class="row-title">{row.summary}</span>
      {#if row.participants.length > 0}<span class="people">{#each row.participants as person (person.pubkey)}<span data-colour={person.colour}>{#if !unmarked}<PersonCounter colour={person.colour} name={person.name} />{/if}<span class="visually-hidden">{person.name}</span></span>{/each}</span>{/if}
      {#if shell.snap.profile?.role === 'child' && row.source.creator}<span class="by">{t('calendar.setBy', { name: row.source.creator.name })}</span>{/if}
      {#if row.calendar}<span class="kind"><bdi>{row.calendar.name}</bdi></span>{/if}
      {#if marker}<span class="change-sticker">{marker}</span>{/if}
      {#if row.endDate !== row.date}<span class="until">{t('calendar.untilDate', { date: longDate(row.endDate) })}</span>{/if}
    </a>
  {:else if row.kind === 'deadline'}
    <a href={deadlineTo ?? deadlineHref(row, back)} onclick={openOwner} data-colour={row.colour ?? undefined}>
      {#if !unmarked}<PersonCounter colour={row.colour ?? undefined} name={ownerName} />{/if}{#if ownerName}<span class="visually-hidden">{ownerName}</span>{/if}<span class="row-title">{row.summary}</span>
      <span class="kind">{row.hardness === 'hard' ? t('calendar.hardDeadline') : t('calendar.softDeadline')}</span>
      {#if row.time}<span class="when">{clockLabel(row.time)}</span>{/if}
      {#if row.completed}<span class="kind">{t('plan.statusDone')}</span>{/if}
    </a>
  {:else}
    <a href={withCalendarFrom(row.entryIds.length === 1 ? `/log/${row.entryIds[0]}?owner=${row.owner}` : `/log?date=${row.date}`, back)} onclick={openOwner} data-colour={row.colour ?? undefined}>
      <PersonCounter colour={row.colour ?? undefined} name={ownerName} /><span class="row-title">{row.summary}</span>
      <span class="kind">{t('entry.calendarMarker', { count: String(row.count) })}</span>
    </a>
  {/if}
</li>

<style>
  li { list-style:none; margin:0; min-width:0; }
  a { display:flex; align-items:center; flex-wrap:wrap; gap:.35rem; min-height:var(--target); padding:.4rem .5rem; border-radius:var(--radius); color:var(--text); text-decoration:none; background:var(--surface-2); }
  a:hover { text-decoration:underline; }
  .row-title { overflow-wrap:anywhere; }
  .when { font-variant-numeric:tabular-nums; font-size:.8rem; }
  .kind, .until { font-size:.75rem; color:var(--text-muted); }
  .by { flex-basis: 100%; }
  .soft a { background:var(--surface); border:1px dashed var(--border); }
  .completed .row-title { text-decoration:line-through; }
  .people { display:inline-flex; gap:.15rem; }
  /* The initial needs more room than a plain mark, and less than the header's. */
  .calendar-row :global(svg.counter.named) { width:1.5rem; height:1.5rem; }
  .calendar-row :global(svg.counter.named text) { font-size:28px; }
</style>
