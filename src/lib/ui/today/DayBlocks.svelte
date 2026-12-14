<script lang="ts">
  import { type DayPlan, lanesOf, minuteOf, type PlanBlock, timeOf } from '../../views/day-plan';
  import type { CalendarEventRow } from '../../views/calendar';
  import { type Clock, localParts } from '../../views/time';
  import { clockLabel } from '../log/format';
  import { lengthText } from '../plan/length-format';
  import { t } from '../t';
  import { type DayDrag, type DragItem, HOUR_REM, SNAP_MINUTES } from './day-drag.svelte';

  // The plan as blocks of time (spec 08 §8): the things with no time at the top, then the whole day, with the calendar's events drawn in and not movable.
  let { plan, events, clock, canEdit, drag, onplace, onopen, ontick }: {
    plan: DayPlan;
    events: readonly CalendarEventRow[];
    clock: Clock;
    canEdit: boolean;
    drag: DayDrag;
    onplace: (block: PlanBlock, start: string | null) => void;
    onopen: (block: PlanBlock) => void;
    ontick: (block: PlanBlock, box: HTMLInputElement) => void;
  } = $props();

  const HOURS = Array.from({ length: 24 }, (_, h) => h);
  const rem = (minutes: number): string => `${(minutes / 60) * HOUR_REM}rem`;
  // Nothing is drawn shorter than a quarter of an hour: it would be too thin to read or press.
  const endOf = (start: number, minutes: number): number => Math.min(1440, start + Math.max(SNAP_MINUTES, minutes));

  interface Shown { key: string; start: number; end: number; block?: PlanBlock; event?: CalendarEventRow }
  const shown = $derived<Shown[]>([
    ...plan.timed.map((block) => {
      const start = Math.min(minuteOf(block.start!), 1440 - SNAP_MINUTES);
      return { key: block.id, start, end: endOf(start, block.minutes), block };
    }),
    ...events.filter((e) => !e.allDay).map((event) => {
      const start = Math.min(event.date < plan.date || !('time' in event.start) ? 0 : minuteOf(event.start.time), 1440 - SNAP_MINUTES);
      const end = event.end.date > plan.date || !('time' in event.end) ? 1440 : minuteOf(event.end.time);
      return { key: event.key, start, end: endOf(start, end - start), event };
    }),
  ]);
  const lanes = $derived(lanesOf(shown));
  const inOrder = $derived([...shown].sort((a, b) => a.start - b.start || a.end - b.end));
  const allDay = $derived(events.filter((e) => e.allDay));
  const now = $derived(minuteOf(localParts(clock.nowSec, clock.tz).time));

  const item = (block: PlanBlock): DragItem | null => (canEdit ? { key: block.id, title: block.title, minutes: block.minutes, drop: (start) => onplace(block, start) } : null);
  const source = (node: HTMLElement, it: DragItem | null) => drag.source(node, it);
  const when = (start: number, end: number): string => `${clockLabel(timeOf(start))} – ${clockLabel(timeOf(end))}`;

  let box = $state<HTMLElement>();
  let grid = $state<HTMLElement>();
  let waiting = $state<HTMLElement>();
  $effect(() => {
    drag.box = box ?? null;
    drag.grid = grid ?? null;
    drag.waiting = waiting ?? null;
    return () => drag.cancel();
  });
  // Opened at the part of the day that matters: an hour before now, or before the first thing if that is earlier.
  let placed = false;
  $effect(() => {
    if (placed || !box || !grid) return;
    placed = true;
    const from = Math.min(now, ...plan.timed.map((b) => minuteOf(b.start!))) - 60;
    box.scrollTop = (Math.max(0, from) / 1440) * grid.offsetHeight;
  });
</script>

{#snippet tick(block: PlanBlock)}
  {#if canEdit}<input type="checkbox" checked={block.done} aria-label={t('day.doneLabel', { title: block.title })} onchange={(e) => ontick(block, e.currentTarget)} />{/if}
{/snippet}
{#snippet name(block: PlanBlock, about: string)}
  {#if canEdit}
    <button type="button" class="open" id={`plan-${block.id}-edit`} onclick={() => onopen(block)} aria-label={t('day.openLabel', { title: block.title, when: about })}><span class:done={block.done}>{block.title}</span></button>
  {:else}<span class="open" class:done={block.done}>{block.title}<span class="visually-hidden">, {about}{block.done ? `, ${t('common.done')}` : ''}</span></span>{/if}
{/snippet}

<div class="waiting" class:over={drag.overWaiting} bind:this={waiting} role="group" aria-label={t('day.anyTime')}>
  <h3>{t('day.anyTime')}</h3>
  {#if allDay.length > 0}<ul>{#each allDay as e (e.key)}<li class="fixed">{e.summary}<span class="meta">{t('calendar.allDay')}</span></li>{/each}</ul>{/if}
  {#if plan.untimed.length > 0}
    <ul>
      {#each plan.untimed as block (block.id)}
        <li class:lifted={drag.item?.key === block.id} use:source={item(block)}>
          {#if canEdit}<span class="grip" data-grip aria-hidden="true"></span>{/if}
          {@render tick(block)}
          {@render name(block, t('day.anyTime'))}
          <span class="meta">{lengthText(block.minutes)}</span>
        </li>
      {/each}
    </ul>
  {/if}
  {#if canEdit}<p class="meta">{plan.untimed.length > 0 || plan.ready.habits.some((h) => h.canAdd) ? t('day.dragHint') : t('day.anyTimeEmpty')}</p>{/if}
</div>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="box" bind:this={box} role="group" aria-label={t('day.blocks')} tabindex="0">
  <div class="grid" bind:this={grid} style:height={rem(1440)}>
    {#each HOURS as h (h)}<div class="hour" style:top={rem(h * 60)} aria-hidden="true"><span>{clockLabel(timeOf(h * 60), true)}</span></div>{/each}
    <div class="lanes">
      {#each inOrder as s (s.key)}
        {@const lane = lanes.get(s.key)!}
        {#if s.block}
          <div
            class="block"
            class:lifted={drag.item?.key === s.key}
            class:finished={s.block.done}
            class:short={s.end - s.start < 30}
            class:tight={s.end - s.start < 45}
            style:top={rem(s.start)}
            style:height={rem(s.end - s.start)}
            style:left={`${(100 * lane.lane) / lane.lanes}%`}
            style:width={`${100 / lane.lanes}%`}
            use:source={item(s.block)}
          >
            {#if canEdit}<span class="grip" data-grip aria-hidden="true"></span>{/if}
            {@render tick(s.block)}
            {@render name(s.block, when(s.start, s.start + s.block.minutes))}
          </div>
        {:else if s.event}
          <div class="block event" style:top={rem(s.start)} style:height={rem(s.end - s.start)} style:left={`${(100 * lane.lane) / lane.lanes}%`} style:width={`${100 / lane.lanes}%`}>
            <span class="open">{s.event.summary}<span class="visually-hidden">, {when(s.start, s.end)}</span></span>
          </div>
        {/if}
      {/each}
      {#if drag.item && drag.minute !== null}
        <div class="block ghost" style:top={rem(drag.minute)} style:height={rem(Math.max(SNAP_MINUTES, drag.item.minutes))} aria-hidden="true">
          <span class="open">{clockLabel(timeOf(drag.minute))} {drag.item.title}</span>
        </div>
      {/if}
    </div>
    <div class="now" style:top={rem(now)} aria-hidden="true"></div>
  </div>
</div>

<style>
  .waiting { border: 1px dashed var(--border); border-radius: var(--radius); padding: .5rem .75rem; min-width: 0; }
  .waiting.over { outline: 3px solid var(--accent); outline-offset: -3px; }
  h3 { margin: 0; font-size: 1rem; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: .5rem; min-height: var(--target); min-width: 0; user-select: none; overflow-wrap: anywhere; }
  .fixed { justify-content: space-between; }
  .meta { margin: 0; font-size: .875rem; color: var(--text-muted); }
  .box { position: relative; height: min(32rem, 65vh); overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
  .grid { position: relative; }
  .hour { position: absolute; inset-inline: 0; border-top: 1px solid var(--border); }
  .hour span { display: block; width: 3.25rem; padding-inline-start: .35rem; font-size: .8rem; color: var(--text-muted); }
  .lanes { position: absolute; inset-block: 0; inset-inline: 3.5rem .35rem; }
  .block {
    position: absolute; box-sizing: border-box; display: flex; align-items: flex-start; gap: .35rem; min-width: 0; padding: .15rem .35rem; overflow: hidden;
    border: 1px solid var(--border); border-inline-start: 4px solid var(--accent); border-radius: var(--radius); background: var(--surface-2); color: var(--text);
    user-select: none; container-type: inline-size;
  }
  .block.short { padding-block: 0; align-items: center; }
  .event { border-style: dashed; background: var(--surface); }
  .ghost { left: 0; width: 100%; border: 2px solid var(--accent); background: var(--surface); pointer-events: none; }
  .lifted { opacity: .45; }
  .finished { border-inline-start-color: var(--border); }
  .done { text-decoration: line-through; }
  .open { flex: 1; min-width: 0; text-align: start; overflow: hidden; text-overflow: ellipsis; font-weight: 600; line-height: 1.3; }
  button.open { border: 0; background: none; color: inherit; padding: 0; min-height: 1.6rem; min-width: 1.5rem; cursor: pointer; }
  li button.open { min-height: var(--target); overflow-wrap: anywhere; }
  .short .open { white-space: nowrap; }
  button.open:focus-visible { outline-offset: -2px; }
  input { flex: none; width: 1.5rem; height: 1.5rem; margin: 0; }
  .grip { flex: none; width: 1.5rem; align-self: stretch; min-height: 1.5rem; max-height: 2.5rem; cursor: grab; touch-action: none; background: radial-gradient(circle, currentColor 1.5px, transparent 2px) center / .5rem .5rem; opacity: .65; }
  .now { position: absolute; inset-inline: 3.25rem 0; border-top: 2px solid var(--danger); pointer-events: none; }
  .block:not(.short) { flex-wrap: wrap; align-content: flex-start; }
  .block:not(.short) .open { flex-basis: 0; }
  /* Several things at once on a phone: the name takes the first line and the grip and tick go under it. A block under three quarters of an hour has room for its name only,
     and pressing that opens everything else. */
  @container (max-width: 8rem) {
    .block:not(.short) .open { order: -1; flex-basis: 100%; }
    .tight .grip, .tight input { display: none; }
  }
</style>
