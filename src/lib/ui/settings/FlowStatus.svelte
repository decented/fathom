<script lang="ts">
  import { t } from '../t';
  import { signerWords } from '../signer-words';
  import { shell } from '../shell/shell.svelte';
  import { flowView } from './flow-errors';
  import { familyHost } from './family-host.svelte';

  // What a family flow is waiting for, or why it stopped (spec 14 §3: a refusal is a message and a manual retry, never a silent loop). `id` is the flow's
  // name in the scheduler. `offerDrop` lets the person choose to remove without the closing batch, after the refusal that says it cannot be had (spec 02 §4).
  let { id, ondrop }: { id: string; ondrop?: () => void } = $props();

  const view = $derived(flowView(familyHost.waitingFor(id)));
</script>

<div class="flow-status">
  {#if view?.kind === 'waiting'}
    <p role="status">{t(signerWords(view.what, shell.snap.sessionState?.signerLink === 'nip55'))}</p>
  {:else if view?.kind === 'problem'}
    <p class="problem" role="alert">{t(view.why)}</p>
    <div class="actions">
      {#if view.retry}<button type="button" class="primary" onclick={() => shell.retryWork()}>{t('common.retry')}</button>{/if}
      {#if view.drop && ondrop}<button type="button" class="danger" onclick={ondrop}>{t('family.removeAnyway')}</button>{/if}
    </div>
  {:else}
    <p role="status">{t('family.working')}</p>
  {/if}
</div>
