<script lang="ts">
  import type { ProjectRow } from '$lib/views';
  import { untrack } from 'svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { personNames } from '../person-names';
  import { tierReaders } from '../share/widening';
  import { t } from '../t';
  import { type PlanActions, holdEditingWhile } from './actions.svelte';
  import DeadlineFields from './DeadlineFields.svelte';
  import { deadlineFrom, type DeadlineKind } from './forms';
  import { settleFocus } from './refocus';
  import { TODO_TITLE_MAX, todoTier } from './requests';

  // Quick-add (spec 08 §3): the title first, then an optional deadline and project. One save per Add, by the person's own click. In a shared project it says who will read it, and asks only when that has changed since
  // the project was chosen (08 §4 "The question").
  let { owner, actions, projects }: { owner: string; actions: PlanActions; projects: readonly ProjectRow[] } = $props();

  let title = $state('');
  let kind = $state<DeadlineKind>('hard');
  let date = $state('');
  let time = $state('');
  let projectId = $state('');
  let saving = $state(false);
  let input = $state<HTMLInputElement>();

  holdEditingWhile(() => title !== '' || date !== '' || projectId !== '');

  const live = liveSnapshot();
  const begun = $derived(title !== '' || date !== '');
  const readersNow = (): string[] => (live.value ? tierReaders(live.value, owner, todoTier(live.value, owner, projectId)) : []);
  let told: readonly string[] = [];
  $effect(() => {
    void [owner, projectId, begun];
    told = untrack(readersNow);
  });
  const names = $derived(live.value && todoTier(live.value, owner, projectId) === 'family' ? personNames([...live.value.ledger.record.guardians, ...live.value.ledger.record.children].filter((p) => p.pubkey !== owner && readersNow().includes(p.pubkey))) : '');
  const active = $derived(projects.filter((p) => p.status === 'active'));

  async function add(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving || title.trim() === '') return;
    saving = true;
    const submitted = { owner, title, projectId, kind, date, time };
    try {
      const ok = await actions.addTodo(owner, { title, notes: '', projectId, deadline: deadlineFrom(submitted) }, told);
      // An offline write may take long enough for the person to have started the next task.
      if (ok && owner === submitted.owner && title === submitted.title && projectId === submitted.projectId
        && kind === submitted.kind && date === submitted.date && time === submitted.time) {
        title = '';
        date = '';
        kind = 'hard';
        projectId = '';
        input?.focus();
      }
      if (!ok) queueMicrotask(() => settleFocus(null, [input]));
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
        <select id="quick-project" bind:value={projectId} aria-describedby={names ? 'quick-readers' : undefined}>
          <option value="">{t('plan.noProject')}</option>
          {#each active as p (p.id)}<option value={p.id}>{p.title}</option>{/each}
        </select>
        {#if names}<p id="quick-readers" class="readers" role="status">{t('share.readers', { names })}</p>{/if}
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
  .readers {
    margin: 0.25rem 0 0;
    color: var(--text-muted);
  }
  .line input {
    flex: 1 1 9rem;
    min-width: 0;
  }
</style>
