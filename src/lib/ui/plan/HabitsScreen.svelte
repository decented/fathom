<script lang="ts">
  import { habits } from '$lib/views';
  import { cryptoRng, newId } from '../../core';
  import { liveSnapshot } from '../log/live.svelte';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { createPlanActions, holdEditingWhile } from './actions.svelte';
  import { liveClock } from './clock.svelte';
  import HabitCard from './HabitCard.svelte';
  import { frequencyText } from './habit-format';
  import { HABIT_TITLE_MAX, newHabitRequest } from './habit-requests';
  import LengthAndStart from './LengthAndStart.svelte';
  import { DEFAULT_MINUTES } from '$lib/views/day-plan';
  import './plan.css';

  // Habits (spec 08 §7, 15 §1): the habits of the person being viewed - the viewer's own, or a child's for a guardian, who may set one and sees
  // the days but never ticks them. A new habit first, then the habits in use, then the stopped ones folded away.
  const live = liveSnapshot();
  const actions = createPlanActions();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const own = $derived(viewing === viewer);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === viewing));
  const readOnly = $derived(shell.editsHeld);
  const ticking = liveClock();
  const clock = $derived(ticking.value);

  const list = $derived(live.value ? habits(live.value, viewing, clock, viewer, shell.weekStart) : null);

  let title = $state('');
  let perWeek = $state(7);
  let minutes = $state(DEFAULT_MINUTES.habit);
  let start = $state('');
  let saving = $state(false);
  let input = $state<HTMLInputElement>();

  holdEditingWhile(() => title !== '');

  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || title.trim() === '') return;
    saving = true;
    const submitted = { owner: viewing, title, perWeek, minutes, start };
    const id = newId(cryptoRng);
    try {
      const ok = await actions.run((snap) => [newHabitRequest(snap, submitted.owner, id, submitted)]);
      // An offline write may take long enough for the person to have started the next one.
      if (ok && viewing === submitted.owner && title === submitted.title) {
        title = '';
        perWeek = 7;
        minutes = DEFAULT_MINUTES.habit;
        start = '';
        input?.focus();
      }
    } finally {
      saving = false;
    }
  }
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
        <form class="plan-form add" onsubmit={add} aria-labelledby="habit-add-h">
          <h2 id="habit-add-h" class="visually-hidden">{t('habits.addHeading')}</h2>
          <div class="plan-field">
            <label for="habit-title">{t('habits.name')}</label>
            <input id="habit-title" type="text" bind:this={input} bind:value={title} maxlength={HABIT_TITLE_MAX} autocomplete="off" required />
          </div>
          <div class="plan-inline">
            <div class="plan-field">
              <label for="habit-often">{t('habits.howOften')}</label>
              <select id="habit-often" bind:value={perWeek}>
                {#each [7, 6, 5, 4, 3, 2, 1] as n (n)}<option value={n}>{frequencyText(n)}</option>{/each}
              </select>
            </div>
            <LengthAndStart id="habit" bind:minutes bind:start startLabel={t('day.usualStart')} />
            <button type="submit" class="primary" disabled={saving || title.trim() === ''}>{t('common.add')}</button>
          </div>
        </form>
      {/key}
    {/if}
    {#if actions.error && actions.itemEdits === 0}<p class="plan-error" role="alert">{actions.error}</p>{/if}

    {#if list.active.length === 0 && list.archived.length === 0}
      <p class="empty">{t('habits.empty')}</p>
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
  .add {
    max-width: none;
    gap: 0.5rem;
    margin-bottom: var(--gap);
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
    display: flex;
    align-items: center;
    cursor: pointer;
    font-weight: 600;
    color: var(--text-muted);
  }
</style>
