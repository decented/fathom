<script lang="ts">
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';

  // Remove an unfinished setup (spec 01 §4 "Resuming, in detail": deletes the profile's keys, its row and its database, and says how to disconnect
  // Fathom in Signet). It asks first, because it cannot be undone; the keys of a setup are the only copy of its device key.
  let { profileId, ondone, onkeep }: { profileId: string; ondone?: () => void; onkeep: () => void } = $props();

  let busy = $state(false);
  let problem = $state<MessageId | null>(null);

  async function remove(): Promise<void> {
    if (busy) return;
    busy = true;
    problem = null;
    try {
      const r = await shell.removeSetup(profileId);
      if (r === null) return;
      if (r.removed) {
        // The shell has saved the reminder to disconnect it in My Signet (`shell.removeSetup`).
        setupFlow.reset();
        ondone?.();
      } else {
        problem = r.reason === 'open-elsewhere' ? 'setup.remove.openElsewhere' : 'setup.remove.refused';
      }
    } catch {
      problem = 'errors.generic';
    } finally {
      busy = false;
    }
  }
</script>

<section aria-labelledby="remove-title-{profileId}">
  <h2 id="remove-title-{profileId}" tabindex="-1" use:focusOnMount>{t('setup.remove.title')}</h2>
  <p>{t('setup.remove.body')}</p>
  {#if problem}
    <p class="problem" role="alert">{t(problem)}</p>
  {/if}
  <div class="actions">
    <button type="button" class="primary" aria-disabled={busy} onclick={() => void remove()}>{t('setup.remove.confirm')}</button>
    <button type="button" aria-disabled={busy} onclick={() => { if (!busy) onkeep(); }}>{t('setup.remove.keep')}</button>
  </div>
</section>

<style>
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin-top: 0.75rem;
  }
  .problem {
    color: var(--danger);
    font-weight: 600;
  }
  h2 {
    font-size: 1.125rem;
    margin: 0.75rem 0 0.5rem;
  }
  h2:focus {
    outline: none;
  }
</style>
