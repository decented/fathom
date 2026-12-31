<script lang="ts">
  import { cryptoRng, newId } from '../../core';
  import { DEFAULT_MINUTES } from '$lib/views/day-plan';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { type PlanActions, holdEditingWhile } from './actions.svelte';
  import { frequencyText } from './habit-format';
  import { HABIT_TITLE_MAX, newHabitRequest } from './habit-requests';
  import LengthAndStart from './LengthAndStart.svelte';
  import './plan.css';

  // The new-habit form (spec 08 §7), for one person: the screen draws it anew for another, so nothing typed for one is added to the other's list.
  let { owner, actions }: { owner: string; actions: PlanActions } = $props();

  let title = $state('');
  let perWeek = $state(7);
  let minutes = $state(DEFAULT_MINUTES.habit);
  let start = $state('');
  let saving = $state(false);
  let input = $state<HTMLInputElement>();

  // A guardian setting a habit for a child is asked about the child.
  const childName = $derived(owner === shell.snap?.profile?.person ? null : (shell.snap?.people?.find((m) => m.pubkey === owner)?.name ?? null));

  holdEditingWhile(() => title !== '');

  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || title.trim() === '') return;
    saving = true;
    const submitted = { owner, title, perWeek, minutes, start };
    const id = newId(cryptoRng);
    try {
      const ok = await actions.run((snap) => [newHabitRequest(snap, submitted.owner, id, submitted)]);
      // An offline write may take long enough for the person to have started the next one.
      if (ok && title === submitted.title) {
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

<form class="plan-form add" onsubmit={add} aria-labelledby="habit-add-h">
  <h2 id="habit-add-h" class="visually-hidden">{t('habits.addHeading')}</h2>
  <div class="plan-field">
    <label for="habit-title">{childName === null ? t('habits.name') : t('habits.nameFor', { name: childName })}</label>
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

<style>
  .add {
    max-width: none;
    gap: 0.5rem;
    margin-bottom: var(--gap);
  }
</style>
