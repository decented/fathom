<script lang="ts">
  import { tick as drawn } from 'svelte';
  import { t } from '../t';
  import { type PlanActions, takeNotice } from './actions.svelte';
  import { settleFocus } from './refocus';

  // The ten-second undo after a tick (spec 08 §5) or after a habit is stopped, and the word that something was deleted. The live region is always there so the line is announced
  // when it appears.
  let { actions }: { actions: PlanActions } = $props();

  // Shown after the region is on the page, so that it is announced.
  $effect(() => {
    const notice = takeNotice();
    if (notice) setTimeout(() => actions.show(notice));
  });

  /** Undo goes with the line, so the focus goes to the row put back. */
  async function undo(pressed: HTMLElement): Promise<void> {
    const id = actions.toast?.id;
    if (id === undefined) return;
    await actions.undo();
    await drawn();
    settleFocus(pressed, [
      document.querySelector<HTMLElement>(`[data-tick="${id}"], [data-row="${id}"] button`),
      document.querySelector<HTMLElement>('main h1'),
      document.getElementById('main'),
    ]);
  }
</script>

<div class="toast-region" role="status">
  {#if actions.toast}
    <div class="toast">
      {#if actions.toast.kind === 'deleted'}
        <span>{t('plan.deleted', { title: actions.toast.title })}</span>
      {:else}
        <span>{t(actions.toast.kind === 'stopped' ? 'habits.stoppedToast' : 'plan.ticked', { title: actions.toast.title })}</span>
        <button type="button" onclick={(e) => void undo(e.currentTarget)}>{t('plan.undo')}</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .toast-region {
    position: sticky;
    /* Above the bottom bar as it is now: AppFrame measures it into --bar-bottom (it grows with enlarged text and a safe-area inset); the token is only the fallback. */
    bottom: calc(var(--bar-bottom, var(--nav-height)) + 0.5rem);
    z-index: 5;
    pointer-events: none;
  }
  @media (min-width: 56rem) {
    .toast-region {
      bottom: 1rem;
    }
  }
  .toast {
    pointer-events: auto;
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    align-items: center;
    justify-content: space-between;
    max-width: 28rem;
    margin-top: 0.5rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: 0 2px 8px rgb(0 0 0 / 0.2);
  }
  .toast span {
    overflow-wrap: anywhere;
  }
</style>
