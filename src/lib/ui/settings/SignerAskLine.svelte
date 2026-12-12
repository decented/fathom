<script lang="ts">
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';

  // Work waits because My Signet gave no silent answer (spec 01 §2, docs/m5-nip55.md). Nothing switches the phone to My Signet with no tap, so this is the way to answer now: the tap may open its screen, once. It never blocks anything.
  const needed = $derived(shell.snap.sessionState?.signerNeedsTap === true);
</script>

{#if needed}
  <p class="line" role="status">
    {t('signer.ask.line')}
    <button type="button" onclick={() => shell.retryWork()}>{t('signer.ask.action')}</button>
  </p>
{/if}

<style>
  .line {
    margin: 0 0 1.5rem;
    padding: 0.75rem 1rem;
    border-radius: var(--radius);
    background: var(--surface-2);
    border: 1px solid var(--border);
  }
</style>
