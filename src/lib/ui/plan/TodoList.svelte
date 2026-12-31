<script lang="ts">
  import type { Clock, ProjectRow, TodoList as Todos, TodoRow } from '$lib/views';
  import { t } from '../t';
  import type { PlanActions } from './actions.svelte';
  import QuickAdd from './QuickAdd.svelte';
  import TodoItem from './TodoItem.svelte';

  // The to-do list (spec 08 §3): a quick-add field, then Overdue, Today, This week, Later and No deadline, and the last 7 days of done items
  // under a collapsed "Done". Older done items are history (still stored, on the timeline) and not drawn here.
  let {
    list,
    owner,
    actions,
    clock,
    projects,
    readOnly,
    canAdd,
    waiting = false,
  }: { waiting?: boolean; list: Todos; owner: string; actions: PlanActions; clock: Clock; projects: readonly ProjectRow[]; readOnly: boolean; canAdd: boolean } = $props();

  const open = $derived(list.overdue.length + list.today.length + list.week.length + list.later.length + list.none.length);
</script>

{#snippet group(rows: TodoRow[], label: string, id: string)}
  {#if rows.length > 0}
    <section aria-labelledby={`g-${id}`}>
      <h3 id={`g-${id}`}>{label}</h3>
      <ul>
        {#each rows as row (row.id)}<TodoItem {row} {actions} {clock} {projects} {readOnly} />{/each}
      </ul>
    </section>
  {/if}
{/snippet}

<section aria-labelledby="todos-h" class="todos">
  <h2 id="todos-h">{t('plan.todos')}</h2>

  {#if canAdd && !readOnly}{#key owner}<QuickAdd {owner} {actions} {projects} />{/key}{/if}
  {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role="alert">{actions.error}</p>{/if}

  {#if open === 0 && list.done.length === 0}
    <p class="empty">{waiting ? t('waits.nothingHere') : t('plan.emptyTodos')}</p>
  {:else}
    {@render group(list.overdue, t('plan.groupOverdue'), 'overdue')}
    {@render group(list.today, t('plan.groupToday'), 'today')}
    {@render group(list.week, t('plan.groupWeek'), 'week')}
    {@render group(list.later, t('plan.groupLater'), 'later')}
    {@render group(list.none, t('plan.groupNone'), 'none')}
    {#if list.done.length > 0}
      <details class="done">
        <summary>{t('plan.doneSection', { count: list.done.length })}</summary>
        <ul>
          {#each list.done as row (row.id)}<TodoItem {row} {actions} {clock} {projects} {readOnly} />{/each}
        </ul>
      </details>
    {/if}
  {/if}
</section>

<style>
  .todos {
    min-width: 0;
  }
  h3 {
    font-size: 1rem;
    margin: var(--gap) 0 0.25rem;
    color: var(--text-muted);
  }
  ul {
    margin: 0;
    padding: 0;
  }
  .empty {
    color: var(--text-muted);
  }
  .done {
    margin-top: var(--gap);
  }
  summary {
    min-height: var(--target);
    align-content: center;
    cursor: pointer;
    font-weight: 600;
    color: var(--text-muted);
  }
</style>
