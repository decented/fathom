<script lang="ts">
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { goneLine, offersAnotherWay } from './signer-gone.svelte';

  // The standing line (spec 01 §2, 15 §1): this adult's open profile has no usable connection to Signet, so what needs Signet waits; everything else carries on. It is shown in the frame and in Settings, This device, and it never blocks anything.
  const needed = $derived(shell.snap.sessionState?.signerCleared != null);
  const gone = $derived(shell.snap.sessionState?.signer === 'unreachable' && shell.snap.sessionState?.signerLink === 'nip55');
  const trouble = $derived(shell.snap.sessionState?.signerTrouble ?? null);
</script>

{#if needed}
  <p class="line" role="status">
    {t('signer.again.line')}
    <a href="/settings/this-device/connect">{t('signer.again.action')}</a>
  </p>
{:else if gone}
  <p class="line" role="status">
    {t(goneLine(trouble))}
    {#if offersAnotherWay(trouble)}<a href="/settings/this-device/connect">{t('signer.gone.action')}</a>{/if}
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
