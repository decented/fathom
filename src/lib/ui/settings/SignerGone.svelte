<script lang="ts">
  import { untrack } from 'svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { createSignerGone, goneBody, offersAnotherWay } from './signer-gone.svelte';

  // The way to move on when a NIP-55 link is out of reach (spec 01 §2, docs/m5-nip55.md): the logic is in signer-gone.svelte.ts.
  let { confirming = false }: { confirming?: boolean } = $props();
  const flow = createSignerGone(() => shell.releaseNip55Link(), untrack(() => confirming));
  const trouble = $derived(shell.snap.sessionState?.signerTrouble ?? null);
</script>

{#if flow.asking}
  <h2>{t('signer.gone.confirm.title')}</h2>
  <p role="alert">{t('signer.gone.confirm.body')}</p>
  <div class="actions">
    <button type="button" aria-disabled={flow.busy} onclick={() => void flow.confirm()}>{t('signer.gone.confirm.yes')}</button>
    <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => flow.cancel()}>{t('common.cancel')}</button>
  </div>
{:else}
  <p role="status">{t(goneBody(trouble))}</p>
  <div class="actions">
    {#if offersAnotherWay(trouble)}
      <button type="button" onclick={() => flow.ask()}>{t('signer.gone.another')}</button>
    {/if}
    <a class="button" href="/settings/this-device">{t('common.back')}</a>
  </div>
{/if}
