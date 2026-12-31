<script lang="ts">
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { signerWords } from '../signer-words';
  import { shell } from '../shell/shell.svelte';
  import AllowAlwaysFix from './AllowAlwaysFix.svelte';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';
  import RemoveSetup from './RemoveSetup.svelte';
  import SignerAskLine from '../settings/SignerAskLine.svelte';
  import { setupLinkOutOfReach, workView } from './work-view';

  // The part of first run that happens in the background (spec 01 §4 "in detail"): "Allow always" check, the vault, the family record, this device.
  // It runs as the open session's pending work and resumes on every open. This screen opens the profile in focus, then says what the work is
  // doing, what it is waiting for (named: Signet to answer, the network), or why it stopped, with Try again and Remove (spec 01 §4: a setup
  // problem is a message and a manual retry, never a silent loop). When the work is done the setup leaves the unfinished list and the layout
  // moves on to Today.

  function stageWord(stage: MessageId): MessageId {
    if (shell.snap.profile?.role === 'adult') {
      if (stage === 'setup.work.record') return 'solo.setupRecord';
      if (stage === 'setup.work.device') return 'solo.setupDevice';
    }
    return stage;
  }
  const focus = $derived(setupFlow.focused(shell.snap));
  const open = $derived(shell.snap.screen === 'open' && focus !== null && shell.snap.profile?.id === focus.profileId);
  const view = $derived(workView(focus?.state ?? null, open ? shell.snap.sessionState : null));
  const failed = $derived(shell.snap.screen === 'failed');
  // What the screen says is happening, in one status line that is always on the page (a live region added together with its text is often missed).
  const statusId = $derived<MessageId | null>(failed ? null : view.kind === 'opening' ? 'setup.work.opening' : view.kind === 'working' ? stageWord(view.stage) : view.kind === 'waiting' ? view.what : null);
  const SLOW_AFTER_MS = 4000;

  let removing = $state(false);
  let asked: string | null = null;
  // The steps ask Signet, which may be asleep; a request waits up to five minutes before the app records "waiting" (spec 14 §3). So after a few
  // seconds on one stage, the screen says what it is waiting for rather than looking stuck. A new stage starts the count again. `view` is a new object on
  // every snapshot, so the effect follows this string, which keeps its value while the stage does (review R8-08).
  const stageKey = $derived(view.kind === 'working' ? view.stage : view.kind);
  let slow = $state(false);
  $effect(() => {
    void stageKey;
    slow = false;
    const timer = setTimeout(() => (slow = true), SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  });

  // Open the profile once (the controller registers first run's work when it opens, plan Task 8).
  $effect(() => {
    const id = focus?.profileId;
    if (shell.snap.screen === 'booting' || shell.snap.screen === 'failed' || !id || open || asked === id) return;
    asked = id;
    void shell.choose(id);
  });

  function tryAgain(): void {
    if (failed) {
      asked = null;
      void shell.reload();
    } else shell.retryWork();
  }

  /** Every step is saved, so the person can leave a Signet that does not answer: the list of people has Continue and Remove for this set-up (spec 01 §4). Nothing is removed here. */
  async function later(): Promise<void> {
    await shell.showPicker();
    shell.navigate('/');
  }
</script>

<svelte:head>
  <title>{t('setup.work.title')}</title>
</svelte:head>

{#if removing && focus}
  <main class="setup-page">
    <RemoveSetup profileId={focus.profileId} onkeep={() => (removing = false)} />
  </main>
{:else if view.kind === 'allow-always-off'}
  <AllowAlwaysFix nip55={shell.snap.sessionState?.signerLink === 'nip55'} onretry={tryAgain} oncancel={() => (removing = true)} />
{:else}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.work.title')}</h1>

    <p class="status" role="status">{statusId ? t(signerWords(statusId, shell.snap.sessionState?.signerLink === 'nip55')) : ''}</p>
    <p class="status" role="status">{slow && !failed && view.kind === 'working' ? t(signerWords('setup.work.slow', shell.snap.sessionState?.signerLink === 'nip55')) : ''}</p>
    <SignerAskLine />
    {#if slow && !failed && view.kind === 'working'}
      <div class="actions">
        <button type="button" onclick={() => void later()}>{t('setup.later')}</button>
      </div>
    {/if}

    {#if failed}
      <p class="problem" role="alert">{t('profile.openFailed')}</p>
      <div class="actions">
        <button type="button" class="primary" onclick={tryAgain}>{t('common.retry')}</button>
        <button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
      </div>
    {:else if view.kind === 'waiting'}
      <div class="actions">
        <button type="button" onclick={tryAgain}>{t('common.retry')}</button>
        {#if view.what === 'setup.wait.needsSigner' || view.what === 'setup.wait.cantReach' || view.what === 'setup.wait.refusedReconnect' || setupLinkOutOfReach(shell.snap.sessionState)}<button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>{/if}
        <button type="button" onclick={() => void later()}>{t('setup.later')}</button>
      </div>
    {:else if view.kind === 'refused'}
      <h2>{t('setup.refused.title')}</h2>
      <p class="problem" role="alert">{t(view.why)}</p>
      {#if shell.snap.sessionState?.signerLink !== 'nip55'}<p>{t('setup.heartwood.line')}</p>{/if}
      <div class="actions">
        <button type="button" class="primary" onclick={tryAgain}>{t('common.retry')}</button>
        <button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
      </div>
    {:else if view.kind === 'problem'}
      <h2>{t('setup.problem.title')}</h2>
      <p class="problem" role="alert">{t(view.why)}</p>
      <div class="actions">
        {#if view.retry}
          <button type="button" class="primary" onclick={tryAgain}>{t('common.retry')}</button>
        {/if}
        <button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
      </div>
    {:else if view.kind === 'corrupt'}
      <h2>{t('setup.problem.title')}</h2>
      <p class="problem" role="alert">{t(view.why)}</p>
      <div class="actions">
        <button type="button" class="primary" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
      </div>
    {/if}
  </main>
{/if}
