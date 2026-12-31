<script lang="ts">
  import type { Clock, ProjectRow } from '$lib/views';
  import type { Snapshot } from '../../core';
  import type { PlanActions } from './actions.svelte';
  import HabitCard from './HabitCard.svelte';
  import { tierOf } from './requests';
  import TodoItem from './TodoItem.svelte';

  // A to-do or a habit is edited in its row, and the row goes when the thing is deleted on another device. Its open form is drawn here instead, with
  // what was typed; saving says why it cannot be saved, and Cancel closes it.
  let { snap, actions, clock, projects, readOnly }: { snap: Snapshot; actions: PlanActions; clock: Clock; projects: readonly ProjectRow[]; readOnly: boolean } = $props();

  const todos = $derived.by(() => {
    void actions.formsVersion;
    return [...actions.itemForms.values()].flatMap((f) => (f.row && tierOf(snap, f.row.owner, f.row.id, 'todo') === null ? [f.row] : []));
  });
  const habits = $derived.by(() => {
    void actions.formsVersion;
    return [...actions.habitForms.values()].flatMap((f) => (tierOf(snap, f.row.owner, f.row.id, 'habit') === null ? [f.row] : []));
  });
</script>

{#if todos.length + habits.length > 0}
  <ul>
    {#each todos as row (row.id)}<TodoItem {row} {actions} {clock} {projects} {readOnly} />{/each}
    {#each habits as row (row.id)}<HabitCard {row} {actions} {clock} {readOnly} />{/each}
  </ul>
{/if}

<style>
  ul {
    margin: 0;
    padding: 0;
  }
</style>
