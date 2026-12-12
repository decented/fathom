<script lang="ts">
  import type { ProjectRow } from '$lib/views';
  import { t } from '../t';
  import { type PlanActions, holdEditingWhile } from './actions.svelte';
  import DeadlineFields from './DeadlineFields.svelte';
  import { deadlineFrom, type DeadlineKind } from './forms';
  import { TODO_TITLE_MAX } from './requests';

  // Quick-add (spec 08 §3): the title first, then an optional deadline and project. One save per Add, by the person's own click.
  let { owner, actions, projects }: { owner: string; actions: PlanActions; projects: readonly ProjectRow[] } = $props();

  let title = $state('');
  let kind = $state<DeadlineKind>('hard');
  let date = $state('');
  let time = $state('');
  let projectId = $state('');
  let saving = $state(false);
  let input = $state<HTMLInputElement>();

  holdEditingWhile(() => title !== '' || date !== '' || projectId !== '');

  const active = $derived(projects.filter((p) => p.status === 'active'));

  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || title.trim() === '') return;
    saving = true;
    const submitted = { owner, title, projectId, kind, date, time };
    try {
      const ok = await actions.addTodo(owner, { title, notes: '', projectId, deadline: deadlineFrom(submitted) });
      // An offline write may take long enough for the person to have started the next task.
      if (ok && owner === submitted.owner && title === submitted.title && projectId === submitted.projectId
        && kind === submitted.kind && date === submitted.date && time === submitted.time) {
        title = '';
        date = '';
        kind = 'hard';
        projectId = '';
        input?.focus();
      }
    } finally {
      saving = false;
    }
  }
</script>

<form class="plan-form quick" onsubmit={add} aria-labelledby="quick-h">
  <h2 id="quick-h" class="visually-hidden">{t('plan.quickAdd')}</h2>
  <div class="plan-field">
    <label for="quick-title">{t('plan.todoTitle')}</label>
    <div class="line">
      <input id="quick-title" type="text" bind:this={input} bind:value={title} maxlength={TODO_TITLE_MAX} autocomplete="off" required />
      <button type="submit" class="primary" disabled={saving || title.trim() === ''}>{t('common.add')}</button>
    </div>
  </div>
  <div class="plan-inline">
    <DeadlineFields bind:kind bind:date bind:time quick prefix="quick" />
    {#if active.length > 0}
      <div class="plan-field">
        <label for="quick-project">{t('plan.project')}</label>
        <select id="quick-project" bind:value={projectId}>
          <option value="">{t('plan.noProject')}</option>
          {#each active as p (p.id)}<option value={p.id}>{p.title}</option>{/each}
        </select>
      </div>
    {/if}
  </div>
</form>

<style>
  .quick {
    max-width: none;
    gap: 0.5rem;
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .line input {
    flex: 1 1 9rem;
    min-width: 0;
  }
</style>
