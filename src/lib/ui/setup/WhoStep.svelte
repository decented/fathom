<script lang="ts">
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';
  import type { SetupKind } from '../../app/first-run';
  import type { MessageId } from '../t';

  // "Just me" or "A family" (spec 15 §2, 01 §3: a solo adult is a family of one). Choosing saves all the answers in one write (`chooseSetup`),
  // and the next screen opens the profile, which lets first run's work begin. The record is the same either way; "A family" makes the profile a guardian's.
  // Adding children now or later is Settings' (spec 01 §5); that screen arrives with the family tasks.
  let busy = $state(false);
  let problem = $state<MessageId | null>(null);

  const focus = $derived(setupFlow.focused(shell.snap));
  const answered = $derived(setupFlow.style !== null && setupFlow.name !== '' && setupFlow.colour !== null);

  // A reload loses what was typed (only saved progress survives): back to the step that asks for it.
  $effect(() => {
    if (shell.snap.screen !== 'booting' && focus && !answered && !busy) shell.navigate('/setup/style', { replaceState: true });
  });

  async function choose(kind: SetupKind): Promise<void> {
    const f = focus;
    const style = setupFlow.style;
    const colour = setupFlow.colour;
    if (busy || !f || !shell.setup || style === null || colour === null) return;
    busy = true;
    problem = null;
    try {
      const r = await shell.setup.chooseSetup(f.profileId, { kind, style, name: setupFlow.name, colour });
      if (!r.ok) {
        problem = r.reason === 'invalid' ? 'setup.who.invalid' : r.reason === 'keys-locked' ? 'setup.who.keysLocked' : 'errors.generic';
        return;
      }
      // The profile is opened by the next screen, not before: the answers' write used the profile's KeyStore, and first run begins on open.
      setupFlow.focusId = f.profileId;
      await shell.refreshSetups();
      shell.navigate('/setup/working', { replaceState: true });
    } catch {
      problem = 'errors.generic';
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>{t('setup.who.title')}</title>
</svelte:head>

<main class="setup-page">
  <h1 tabindex="-1" use:focusOnMount>{t('setup.who.title')}</h1>
  {#if problem}
    <p class="problem" role="alert">{t(problem)}</p>
  {/if}
  <p class="status" role="status">{busy ? t('setup.who.saving') : ''}</p>
  <ul class="choices">
    <li>
      <button type="button" class="primary wide" aria-disabled={busy} onclick={() => void choose('solo')}>{t('setup.who.solo')}</button>
      <p class="help">{t('setup.who.soloHint')}</p>
    </li>
    <li>
      <button type="button" class="primary wide" aria-disabled={busy} onclick={() => void choose('family')}>{t('setup.who.family')}</button>
      <p class="help">{t('setup.who.familyHint')}</p>
    </li>
  </ul>
  <div class="actions">
    <a class="button" href="/setup/style">{t('common.back')}</a>
  </div>
</main>

<style>
  .wide {
    width: 100%;
    min-height: 3.5rem;
    font-size: 1.125rem;
  }
</style>
