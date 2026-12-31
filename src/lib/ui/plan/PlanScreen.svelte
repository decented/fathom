<script lang="ts">
  import { projects, sharedWithYou, todos } from '$lib/views';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { waitsHere } from '../shell/waits-here';
  import { liveSnapshot } from '../log/live.svelte';
  import { t } from '../t';
  import StillSharedLine from '../wording/StillSharedLine.svelte';
  import { createPlanActions } from './actions.svelte';
  import { liveClock } from './clock.svelte';
  import './plan.css';
  import ProjectList from './ProjectList.svelte';
  import SharedProjects from './SharedProjects.svelte';
  import TodoList from './TodoList.svelte';
  import GoneForms from './GoneForms.svelte';
  import UndoToast from './UndoToast.svelte';

  // Plan (spec 15 §1, 08): the to-dos and the projects of the person being viewed - the viewer's own, or a child's for a guardian. Derived when
  // the snapshot or the minute changes, never per keystroke. In the viewer's own space a "Shared with you" list follows the projects (spec 08 §4).
  const live = liveSnapshot();
  // A device that waits for a yes (spec 15 §1) doesn't say that there is nothing at all.
  const waiting = $derived(waitsHere(live.value) !== null);
  const actions = createPlanActions();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  // Spec 15 §1: Plan has no Family view; the switcher only offers the viewer and, for a guardian, each child.
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const own = $derived(viewing === viewer);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === viewing));
  const readOnly = $derived(shell.editsHeld);

  const ticking = liveClock();
  const clock = $derived(ticking.value);

  const list = $derived(live.value ? todos(live.value, viewing, clock, viewer, shell.weekStart) : null);
  const rows = $derived(live.value ? projects(live.value, viewing, viewer, clock.tz) : []);
  const shared = $derived(live.value && own ? sharedWithYou(live.value, viewer, clock.tz) : []);
  const nameOf = (owner: string): string | null => shell.snap.people.find((m) => m.pubkey === owner)?.name ?? null;
</script>

<svelte:head><title>{t('plan.title')}</title></svelte:head>

<div class="plan">
  <h1>{#if own || !who}{t('plan.title')}{:else}{t('plan.titleFor', { name: who.name })}{/if}</h1>
  {#if shell.snap.viewing === FAMILY_VIEW}<p>{t('family.ownOnly')}</p>{/if}
  {#if own}<StillSharedLine />{/if}
  <p class="habits-link"><a href="/plan/habits">{t('habits.open')}</a></p>

  {#if list === null}
    <p role="status">{t('common.loading')}</p>
  {:else}
    <div class="columns">
      {#if live.value}<GoneForms snap={live.value} {actions} {clock} projects={rows} {readOnly} />{/if}
      <TodoList {list} owner={viewing} {actions} {clock} projects={rows} {readOnly} canAdd={viewing !== ''} {waiting} />
      <div class="projects-column">
        <ProjectList solo={shell.snap.profile?.role === 'adult'} {rows} {clock} {readOnly} canAdd={viewing !== ''} {waiting} />
        <SharedProjects solo={shell.snap.profile?.role === 'adult'} rows={shared} {clock} {nameOf} />
      </div>
    </div>
  {/if}
  <UndoToast {actions} />
</div>

<style>
  .plan {
    max-width: 70rem;
  }
  .projects-column {
    min-width: 0;
  }
  .habits-link {
    margin: 0 0 var(--gap);
  }
  .habits-link a {
    display: inline-flex;
    align-items: center;
    min-height: var(--target);
    font-weight: 600;
  }
  .columns {
    display: grid;
    gap: calc(var(--gap) * 2);
    align-items: start;
  }
  @container sheet (min-width: 36rem) {
    .columns {
      grid-template-columns: minmax(0, 3fr) minmax(16rem, 2fr);
    }
  }
</style>
