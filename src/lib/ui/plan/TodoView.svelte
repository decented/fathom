<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { page } from '$app/state';
  import { projects, todoById } from '$lib/views';
  import { liveSnapshot } from '../log/live.svelte';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { calendarBackTarget } from '../calendar/navigation';
  import { createPlanActions } from './actions.svelte';
  import { liveClock } from './clock.svelte';
  import './plan.css';
  import GoneForms from './GoneForms.svelte';
  import TodoItem from './TodoItem.svelte';
  import UndoToast from './UndoToast.svelte';

  // One to-do (spec 08 §3): the row the Plan list draws, on its own, where a calendar deadline opens it. Back returns to the calendar page it
  // was opened from. A to-do that is not there (yet) shows the not-found state in place and keeps the URL, so one that arrives by sync then appears; the calendar sends such a link to the Plan list (deadlineLink).
  let { id }: { id: string } = $props();

  const live = liveSnapshot();
  const actions = createPlanActions();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const readOnly = $derived(shell.editsHeld);
  const ticking = liveClock();
  const clock = $derived(ticking.value);

  const owner = $derived(page.url.searchParams.get('owner') ?? viewing);
  const row = $derived(live.value ? todoById(live.value, owner, id, clock, viewer, shell.weekStart) : null);
  const ownerProjects = $derived(live.value ? projects(live.value, owner, viewer, clock.tz) : []);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === owner));
  const calendarBack = $derived(calendarBackTarget(page.url.searchParams));
</script>

<svelte:head><title>{t('plan.todoTitle')}</title></svelte:head>

{#if live.value}<div class="todo-view"><GoneForms snap={live.value} {actions} {clock} projects={ownerProjects} {readOnly} /></div>{/if}

{#if row}
  <article class="todo-view" aria-labelledby="todo-h">
    <a class="back" href={calendarBack ?? '/plan'}>{calendarBack ? t('calendar.back') : t('common.back')}</a>
    {#if who && owner !== viewer}<p class="who"><span class="who-name" data-colour={who.colour}><PersonCounter colour={who.colour} />{who.name}</span></p>{/if}
    <h1 id="todo-h" class="visually-hidden">{row.title}</h1>
    {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role="alert">{actions.error}</p>{/if}
    <ul>
      <TodoItem {row} {actions} {clock} projects={ownerProjects} {readOnly} ownPage />
    </ul>
  </article>
{:else if live.value}
  <p role="status">{t('errors.notFound')}</p>
  <a href="/plan">{t('common.back')}</a>
{:else}
  <p role="status">{t('common.loading')}</p>
{/if}
<UndoToast {actions} />

<style>
  .todo-view {
    max-width: 44rem;
  }
  .back {
    display: inline-block;
    margin-bottom: 0.5rem;
  }
  .who {
    margin: 0 0 0.5rem;
  }
  .who-name {
    display: inline-flex;
    gap: 0.35rem;
    align-items: center;
    font-weight: 600;
  }
  ul {
    margin: 0;
    padding: 0;
  }
</style>
