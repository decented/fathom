<script lang="ts">
  import { t } from '../t';
  import type { PlanActions } from './actions.svelte';

  // The ten-second undo after a tick (spec 08 §5). The live region is always there so the line is announced when it appears.
  let { actions }: { actions: PlanActions } = $props();
</script>

<div class="toast-region" role="status">
  {#if actions.toast}
    <div class="toast">
      <span>{t('plan.ticked', { title: actions.toast.title })}</span>
      <button type="button" onclick={() => void actions.undo()}>{t('plan.undo')}</button>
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
