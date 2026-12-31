<script lang="ts">
  import { tick } from 'svelte';
  import type { FactType } from '../../core';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { endSharing } from './press';

  // The button that ends what is still shared, and what it says afterwards. It stays where it is when the list above it empties, so that what became of the press is heard and read.
  let { items, all = false }: { items: readonly { item: string; type: FactType }[]; all?: boolean } = $props();

  let busy = $state(false);
  let failure = $state<string | null>(null);
  let ended = $state(false);
  let said = $state<HTMLElement>();

  async function press(): Promise<void> {
    const session = shell.snap.session, owner = shell.snap.profile?.person;
    if (!session || !owner || busy) return;
    busy = true;
    failure = null;
    failure = await endSharing(session.fathom(), owner, items);
    busy = false;
    if (failure !== null) return;
    ended = true;
    // The button has gone.
    await tick();
    said?.focus();
  }
</script>

{#if ended}
  <p role="status" tabindex="-1" bind:this={said}>{t('wording.ended')}</p>
{:else if items.length > 0 && !shell.editsHeld}
  <p><button type="button" aria-disabled={busy} onclick={() => void press()}>{busy ? t('editor.saving') : t(all ? 'wording.stopAll' : 'wording.stop')}</button></p>
{/if}
{#if failure}<p class="error" role="alert">{failure}</p>{/if}

<style>
  .error {
    color: var(--danger);
    font-weight: 600;
  }
</style>
