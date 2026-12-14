<script lang="ts">
  import type { DayPlan } from '../../views/day-plan';
  import { DEFAULT_MINUTES } from '../../views/day-plan';
  import type { Clock } from '../../views/time';
  import type { TodoRow } from '../../views/todos';
  import { clockLabel } from '../log/format';
  import { BLOCK_TITLE_MAX, type NewBlock } from '../plan/day-plan-requests';
  import { deadlineText } from '../plan/format';
  import { lengthText } from '../plan/length-format';
  import { t } from '../t';
  import type { DayDrag, DragItem } from './day-drag.svelte';

  // What can go into the day (spec 08 §8): habits with how many are left, to-dos, projects to set time aside for, and anything else. With
  // the time blocks a thing can also be dragged to its time (`draggable`). `full` is false for the habits alone, waiting above the day.
  let { ready, clock, full, drag, draggable, onadd }: {
    ready: DayPlan['ready'];
    clock: Clock;
    full: boolean;
    drag: DayDrag;
    draggable: boolean;
    /** True when it was saved. */
    onadd: (b: NewBlock, title: string) => Promise<boolean>;
  } = $props();

  let other = $state('');

  const item = (key: string, title: string, minutes: number, b: NewBlock): DragItem | null =>
    !draggable ? null : { key, title, minutes, drop: (start) => void onadd({ ...b, start }, title) };
  const source = (node: HTMLElement, it: DragItem | null) => drag.source(node, it);

  async function addOther(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const typed = other;
    if (typed.trim() === '') return;
    if ((await onadd({ kind: 'other', title: typed }, typed.trim())) && other === typed) other = '';
  }
</script>

{#snippet thing(key: string, title: string, meta: string | null, minutes: number, b: NewBlock)}
  <li class:lifted={drag.item?.key === key} class:drag={draggable} use:source={item(key, title, minutes, b)}>
    {#if draggable}<span class="grip" data-grip aria-hidden="true"></span>{/if}
    <span class="what"><span class="title">{title}</span>{#if meta}<span class="meta">{meta}</span>{/if}</span>
    <button type="button" aria-label={t('day.addLabel', { title })} onclick={() => void onadd(b, title)}>{t('common.add')}</button>
  </li>
{/snippet}
{#snippet todoThing(row: TodoRow)}
  {@render thing(`todo:${row.id}`, row.title, row.deadline.kind === 'none' ? null : deadlineText(row.deadline, clock.tz), DEFAULT_MINUTES.todo, { kind: 'todo', refId: row.id })}
{/snippet}

<div class="tray">
  {#if ready.habits.length > 0}
    <h3>{t('habits.title')}</h3>
    <ul>
      {#each ready.habits as h (h.id)}
        {@const count = h.perWeek < 7 ? t('day.weekCount', { planned: h.planned ? 1 : 0, done: h.doneThisWeek, left: h.left }) : null}
        {@const about = [lengthText(h.minutes), h.start === null ? null : clockLabel(h.start), count].filter((x) => x !== null).join(' · ')}
        {#if h.canAdd}
          {@render thing(`habit:${h.id}`, h.title, about, h.minutes, { kind: 'habit', refId: h.id, start: h.start })}
        {:else}
          <li><span class="what"><span class="title">{h.title}</span><span class="meta">{count}</span></span><span class="meta">{h.planned ? t('day.planned') : t('habits.doneToday')}</span></li>
        {/if}
      {/each}
    </ul>
  {/if}
  {#if full}
    {#if ready.due.length > 0}
      <h3>{t('day.dueTodos')}</h3>
      <ul>{#each ready.due as row (row.id)}{@render todoThing(row)}{/each}</ul>
    {/if}
    {#if ready.projects.length > 0}
      <h3>{t('day.projectTime')}</h3>
      <ul>
        {#each ready.projects as p (p.id)}{@render thing(`project:${p.id}`, p.title, lengthText(DEFAULT_MINUTES.project), DEFAULT_MINUTES.project, { kind: 'project', refId: p.id })}{/each}
      </ul>
    {/if}
    {#if ready.otherTodos.length > 0}
      <details open={ready.due.length === 0 && ready.otherTodos.length <= 5}>
        <summary>{t('day.otherTodos', { count: ready.otherTodos.length })}</summary>
        <ul>{#each ready.otherTodos as row (row.id)}{@render todoThing(row)}{/each}</ul>
      </details>
    {/if}
    <h3 id="day-other-h">{t('day.somethingElse')}</h3>
    <ul>
      {@render thing('other:lunch', t('day.lunch'), null, DEFAULT_MINUTES.other, { kind: 'other', title: t('day.lunch') })}
      {@render thing('other:break', t('day.break'), null, 15, { kind: 'other', title: t('day.break'), minutes: 15 })}
    </ul>
    <form class="plan-inline" onsubmit={addOther}>
      <div class="plan-field">
        <label for="day-other">{t('day.what')}</label>
        <input id="day-other" type="text" bind:value={other} maxlength={BLOCK_TITLE_MAX} autocomplete="off" />
      </div>
      <button type="submit" disabled={other.trim() === ''}>{t('day.addThis')}</button>
    </form>
  {/if}
</div>

<style>
  .tray { display: grid; gap: .5rem; min-width: 0; grid-template-columns: minmax(0, 1fr); }
  h3 { margin: .5rem 0 0; font-size: 1rem; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: .6rem; min-height: var(--target); padding-block: .2rem; border-bottom: 1px solid var(--border); }
  li.drag { user-select: none; }
  li.lifted { opacity: .5; }
  .what { flex: 1; min-width: 0; display: grid; overflow-wrap: anywhere; }
  .title { font-weight: 600; }
  .meta { font-size: .875rem; color: var(--text-muted); }
  summary { min-height: var(--target); display: flex; align-items: center; cursor: pointer; font-weight: 700; }
  .grip { flex: none; width: 1.75rem; height: 2.25rem; cursor: grab; touch-action: none; background: radial-gradient(circle, currentColor 1.5px, transparent 2px) center / .5rem .5rem; opacity: .65; }
</style>
