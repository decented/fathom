<script lang="ts">
  import type { PlanBlock } from '../../views/day-plan';
  import { holdEditingWhile } from '../plan/actions.svelte';
  import { BLOCK_TITLE_MAX, type BlockValues } from '../plan/day-plan-requests';
  import LengthAndStart from '../plan/LengthAndStart.svelte';
  import { t } from '../t';

  // One thing in the day: its time, its length, cutting it in two, and taking it out (spec 08 §8).
  let { block, error, onsave, onsplit, onremove, oncancel }: {
    block: PlanBlock;
    error: string | null;
    onsave: (v: { start: string | null; minutes: number; title?: string }, base: BlockValues) => Promise<void>;
    onsplit: () => Promise<void>;
    onremove: () => Promise<void>;
    oncancel: () => void;
  } = $props();

  // The form starts from the block as it was opened, and is drawn anew for another one.
  // svelte-ignore state_referenced_locally
  const opened = { minutes: block.minutes, start: block.start ?? '', title: block.title };
  let minutes = $state(opened.minutes);
  let start = $state(opened.start);
  let title = $state(opened.title);
  let busy = $state(false);
  let form = $state<HTMLFormElement>();

  holdEditingWhile(() => true);
  $effect(() => {
    form?.querySelector<HTMLElement>('input, select')?.focus();
  });

  async function during(work: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await work();
    } finally {
      busy = false;
    }
  }
  function onkeydown(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    oncancel();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<form
  class="plan-form"
  bind:this={form}
  aria-label={t('day.editLabel', { title: block.title })}
  {onkeydown}
  onsubmit={(e) => {
    e.preventDefault();
    void during(() => onsave({ start: start === '' ? null : start, minutes, ...(block.kind === 'other' ? { title } : {}) }, opened));
  }}
>
  {#if block.kind === 'other'}
    <div class="plan-field">
      <label for={`b-${block.id}-title`}>{t('day.what')}</label>
      <input id={`b-${block.id}-title`} type="text" bind:value={title} maxlength={BLOCK_TITLE_MAX} autocomplete="off" required />
    </div>
  {:else}<p class="name">{block.title}</p>{/if}
  <div class="plan-inline"><LengthAndStart id={`b-${block.id}`} bind:minutes bind:start startLabel={t('day.start')} /></div>
  <p class="hint">{t('day.startHint')}</p>
  {#if error}<p class="plan-error" role="alert">{error}</p>{/if}
  <div class="plan-actions">
    <button type="submit" class="primary" disabled={busy || (block.kind === 'other' && title.trim() === '')}>{t('common.save')}</button>
    <button type="button" onclick={oncancel}>{t('common.cancel')}</button>
  </div>
  <div class="plan-actions">
    {#if block.kind !== 'habit' && block.minutes > 1}<button type="button" disabled={busy} onclick={() => void during(onsplit)}>{t('day.split')}</button>{/if}
    <button type="button" disabled={busy} onclick={() => void during(onremove)}>{t('day.takeOut')}</button>
  </div>
</form>

<style>
  form {
    max-width: none;
    margin-block: .5rem;
    padding: .75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
  }
  .name { margin: 0; font-weight: 700; }
  .hint { margin: 0; font-size: .875rem; color: var(--text-muted); }
</style>
