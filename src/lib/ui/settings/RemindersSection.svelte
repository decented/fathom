<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { tick } from 'svelte';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { reminderHost } from '../reminders/host.svelte';
  import { t, type MessageId } from '../t';
  import TrialNotice from '../android/TrialNotice.svelte';
  import ReminderNotes from '../android/ReminderNotes.svelte';

  const leadChoices: readonly { minutes: number; label: MessageId }[] = [
    { minutes: 0, label: 'reminders.lead.atStart' }, { minutes: 5, label: 'reminders.lead.five' },
    { minutes: 15, label: 'reminders.lead.fifteen' }, { minutes: 30, label: 'reminders.lead.thirty' },
    { minutes: 60, label: 'reminders.lead.hour' }, { minutes: 1440, label: 'reminders.lead.day' },
  ];
  const held = $derived(shell.editsHeld || reminderHost.busy || !reminderHost.ready);
  const child = $derived(shell.snap.profile?.role === 'child');
  const unread = $derived(reminderHost.preferenceIssue === 'read');
  const retryOff = $derived(reminderHost.preferenceIssue === 'turn-off');
  let permissionSection: HTMLElement;
  async function changeLead(select: HTMLSelectElement): Promise<void> {
    await reminderHost.defaultLead(Number(select.value));
    // A rejected write leaves the saved value unchanged, so Svelte has no change to render.
    if (select.isConnected) select.value = String(reminderHost.preferences.defaultLeadMinutes);
  }
  let turningOff = $state(false);
  async function changeSetting(action: 'retryRead' | 'enable' | 'disable' | 'askAgain'): Promise<void> {
    const section = permissionSection;
    const previous = document.activeElement;
    if (action === 'disable') turningOff = true;
    try { await reminderHost[action](); }
    finally { turningOff = false; }
    await tick();
    // The action can remove the button. Keep keyboard focus here unless the person has moved on.
    if (section.isConnected && (document.activeElement === previous || document.activeElement === document.body)) {
      (section.querySelector<HTMLElement>('button:not(:disabled)') ?? section.querySelector('h2'))?.focus();
    }
  }
</script>

<svelte:head><title>{t('settings.reminders')}</title></svelte:head>
<h1 tabindex="-1" use:focusOnMount>{t('settings.reminders')}</h1>
<p>{t('reminders.help')}</p>
{#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice kind="reminders" /><ReminderNotes exactAlarms={reminderHost.exactAlarms} exactAlarmsSettable={reminderHost.exactAlarmsSettable} permission={reminderHost.permission} enabled={reminderHost.preferences.enabled} open={(page) => void reminderHost.openSystemSettings(page)} askAgain={() => void reminderHost.askAgain()} />{:else if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#await import('../desktop/ReminderNotes.svelte') then { default: DesktopNotes }}<DesktopNotes kind="notice" />{:catch}<PartFailed />{/await}{:else}<p class="help">{t('reminders.webNotice')}</p>
<p class="help">{t('reminders.privacy')}</p>{/if}

<section aria-labelledby="reminders-permission" bind:this={permissionSection}>
  <h2 id="reminders-permission" tabindex="-1">{t('reminders.permissionTitle')}</h2>
  {#if !reminderHost.ready}
    <p role="status">{t('common.loading')}</p>
  {:else if turningOff}
    <p role="status">{t('reminders.turningOff')}</p>
  {:else if unread || retryOff}
    <p role="alert" class="problem">{unread ? t('reminders.readFailed') : t('reminders.turnOffFailed')}</p>
    <button type="button" disabled={unread ? reminderHost.busy : held} onclick={() => void changeSetting(unread ? 'retryRead' : 'disable')}>
      {unread ? t('reminders.retryRead') : t('reminders.retryTurnOff')}
    </button>
  {:else}
    {#if reminderHost.preferenceIssue === 'invalid'}<p role="alert" class="problem">{t('reminders.invalid')}</p>{/if}
    {#if reminderHost.permission === 'unsupported'}
      {#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice kind="unsupported" />{:else if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#await import('../desktop/ReminderNotes.svelte') then { default: DesktopNotes }}<DesktopNotes kind="unavailable" />{:catch}<PartFailed />{/await}{:else}<p>{t('reminders.unsupported')}</p>{/if}
    {/if}
    {#if !reminderHost.preferences.enabled}
      <p role="status">{t('reminders.off')}</p>
    {:else if reminderHost.permission === 'granted'}
      <p role="status">{t('reminders.on')}</p>
    {:else if reminderHost.permission !== 'unsupported'}
      <p role="status">{t('reminders.paused')}</p>
    {/if}
    {#if reminderHost.permission === 'denied' && reminderHost.problem !== 'reminders.permissionHelp' && import.meta.env.VITE_FATHOM_TARGET !== 'android'}<p class="help">{t('reminders.permissionHelp')}</p>{/if}
    <div class="actions">
      {#if reminderHost.preferences.enabled}
        {#if import.meta.env.VITE_FATHOM_TARGET !== 'android' && reminderHost.permission === 'default'}
          <button type="button" disabled={held} onclick={() => void changeSetting('askAgain')}>{t('reminders.askPermission')}</button>
        {/if}
        <button type="button" disabled={held} onclick={() => void changeSetting('disable')}>{t('reminders.disable')}</button>
      {:else if reminderHost.permission !== 'unsupported'}
        <button type="button" class="primary" disabled={held || reminderHost.permission === 'denied'} onclick={() => void changeSetting('enable')}>{t('reminders.enable')}</button>
      {/if}
    </div>
  {/if}
</section>
<section aria-labelledby="reminders-default">
  <h2 id="reminders-default">{t('reminders.defaultTitle')}</h2>
  <div class="field">
    <label for="reminder-lead">{t('reminders.defaultLead')}</label>
    <select id="reminder-lead" value={unread ? '' : reminderHost.preferences.defaultLeadMinutes} disabled={held || unread || retryOff} onchange={(e) => void changeLead(e.currentTarget)}>
      {#if unread}<option value="" disabled>{t('reminders.leadUnknown')}</option>{/if}
      {#each leadChoices as choice}<option value={choice.minutes}>{t(choice.label)}</option>{/each}
    </select>
    <p class="help">{t('reminders.defaultHelp')}</p>
  </div>
  <p class="help">{t('reminders.deadlineHelp')}</p>
  {#if shell.snap.profile?.role === 'guardian'}<p class="help">{t('reminders.childDeadlines')}</p>{/if}
</section>
<!-- The build target is compared alone, so other builds drop the branch and its import (desktop/BackgroundPanel.svelte). A child's profile never gets it: the choice is the device owner's. -->
{#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}
  {#if !child}
    {#await import('../desktop/BackgroundPanel.svelte') then { default: BackgroundPanel }}<BackgroundPanel />{:catch}<PartFailed />{/await}
  {/if}
{/if}
{#if reminderHost.issueCount > 0}<p role="status" class="help">{t('reminders.unavailable')}</p>{/if}
{#if reminderHost.problem}<p class="problem" role="alert">{t(reminderHost.problem)}</p>{/if}
{#if shell.editsHeld}<p class="help">{shell.finishingRestore ? t('restore.finishing.editor') : t('sync.readOnly')}</p>{/if}
