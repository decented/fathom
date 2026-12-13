<script lang="ts">
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';
  import { stepHref } from './steps';

  // "Have you used Fathom before?" (spec 01 §4 step 2, 15 §2). Only a definite no leads on; yes is final (spec 01 §4 "Resuming, in detail"),
  // so the screen says so before it is pressed, and a yes goes to restoring.
  let busy = $state(false);
  let failed = $state(false);

  const focus = $derived(setupFlow.focused(shell.snap));
  // Keep the action the person chose on Welcome first, without answering the question for them.
  const restoring = $derived(focus !== null && setupFlow.restoreId === focus.profileId);

  async function answer(usedBefore: boolean): Promise<void> {
    const f = focus;
    if (busy || !f || !shell.setup) return;
    busy = true;
    failed = false;
    try {
      const r = await shell.setup.answerUsedBefore(f.profileId, usedBefore);
      if (r.route === 'wrong-state') {
        failed = true;
        return;
      }
      await shell.refreshSetups();
      const next = setupFlow.focused(shell.snap)?.next;
      shell.navigate(next ? stepHref(next) : r.route === 'restore' ? '/setup/restore' : '/setup/style');
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>{t('setup.usedBefore')}</title>
</svelte:head>

<main class="setup-page">
  <h1 tabindex="-1" use:focusOnMount>{t('setup.usedBefore')}</h1>
  <p>{t(restoring ? 'setup.usedBefore.restoring' : 'setup.usedBefore.body')}</p>
  <p class="lede">{t('setup.usedBefore.final')}</p>
  {#if failed}
    <p class="problem" role="alert">{t('errors.saveFailed')}</p>
  {/if}
  <div class="actions">
    {#each restoring ? [true, false] : [false, true] as usedBefore (usedBefore)}
      <button type="button" class:primary={usedBefore === restoring} aria-disabled={busy} onclick={() => void answer(usedBefore)}>
        {t(usedBefore ? 'setup.usedBefore.yes' : 'setup.usedBefore.no')}
      </button>
    {/each}
  </div>
</main>
