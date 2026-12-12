<script lang="ts">
  import { clockLabel, longDate } from '../../log/format';
  import { withCalendarFrom } from '../navigation';
  import { t } from '../../t';
  import type { CommunityRow } from './rows';

  // A followed community's event on the Calendar screen (spec 09 §13): read-only, labelled with the community's title in words (never by colour alone), and a link to its own page.
  let { row, back }: { row: CommunityRow; back: string } = $props();
</script>

<li class="calendar-row community-row">
  <a href={withCalendarFrom(`/calendar/community/${row.follow}/${row.event}`, back)}>
    <span class="when">{row.allDay ? t('calendar.allDay') : clockLabel(row.time)}</span>
    <span class="row-title"><bdi>{row.summary}</bdi></span>
    <span class="kind"><bdi>{row.community}</bdi></span>
    {#if row.endDate !== row.date}<span class="until">{t('calendar.untilDate', { date: longDate(row.endDate) })}</span>{/if}
  </a>
</li>

<style>
  li { list-style:none; margin:0; min-width:0; }
  a { display:flex; align-items:center; flex-wrap:wrap; gap:.35rem; min-height:var(--target); padding:.4rem .5rem; border-radius:var(--radius); color:var(--text); text-decoration:none; background:var(--surface); border:1px dashed var(--border); }
  a:hover { text-decoration:underline; }
  .row-title { overflow-wrap:anywhere; }
  .when { font-variant-numeric:tabular-nums; font-size:.8rem; }
  .kind, .until { font-size:.75rem; color:var(--text-muted); overflow-wrap:anywhere; }
</style>
