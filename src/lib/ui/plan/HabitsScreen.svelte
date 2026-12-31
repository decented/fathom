<script lang="ts">
  import { habits } from '$lib/views';
  import { liveSnapshot } from '../log/live.svelte';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { createPlanActions } from './actions.svelte';
  import { liveClock } from './clock.svelte';
  import HabitAdd from './HabitAdd.svelte';
  import HabitCard from './HabitCard.svelte';
  import GoneForms from './GoneForms.svelte';
  import UndoToast from './UndoToast.svelte';
  import './plan.css';
  import { waitsHere } from '../shell/waits-here';

  // Habits (spec 08 §7, 15 §1): the habits of the person being viewed - the viewer's own, or a child's for a guardian, who may set one and sees
  // the days but never ticks them. A new habit first, then the habits in use, then the stopped ones folded away.
  const live = liveSnapshot();
  const waits = $derived(waitsHere(live.value));
  const actions = createPlanActions();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const own = $derived(viewing === viewer);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === viewing));
  const readOnly = $derived(shell.editsHeld);
  const ticking = liveClock();
  const clock = $derived(ticking.value);

  const list = $derived(live.value ? habits(live.value, viewing, clock, viewer, shell.weekStart) : null);
</script>

<svelte:head><title>{t('habits.title')}</title></svelte:head>

<div class="habits">
  <a class="back" href="/plan">{t('common.back')}</a>
  <h1>{#if own || !who}{t('habits.title')}{:else}{t('habits.titleFor', { name: who.name })}{/if}</h1>
  {#if own}<p class="intro">{t('habits.intro')}</p>{/if}

  {#if list === null}
    <p role="status">{t('common.loading')}</p>
  {:else}
    {#if viewing !== '' && !readOnly}
      {#key viewing}
        <HabitAdd owner={viewing} {actions} />
      {/key}
    {/if}
    {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role="alert">{actions.error}</p>{/if}

    {#if live.value}<GoneForms snap={live.value} {actions} {clock} projects={[]} {readOnly} />{/if}

    {#if list.active.length === 0 && list.archived.length === 0}
      <p class="empty">{waits ? t('waits.nothingHere') : t('habits.empty')}</p>
    {:else}
      <ul>
        {#each list.active as row (row.id)}<HabitCard {row} {actions} {clock} {readOnly} />{/each}
      </ul>
      {#if list.archived.length > 0}
        <details class="stopped">
          <summary>{t('habits.stoppedSection', { count: list.archived.length })}</summary>
          <ul>
            {#each list.archived as row (row.id)}<HabitCard {row} {actions} {clock} {readOnly} />{/each}
          </ul>
        </details>
      {/if}
    {/if}
  {/if}
  <UndoToast {actions} />
</div>

<style>
  .habits {
    max-width: 44rem;
  }
  .back {
    display: inline-block;
    margin-bottom: 0.5rem;
  }
  .intro,
  .empty {
    color: var(--text-muted);
  }
  ul {
    margin: 0;
    padding: 0;
  }
  .stopped {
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
