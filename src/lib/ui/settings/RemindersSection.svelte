<script lang="ts">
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
</script>

<svelte:head><title>{t('settings.reminders')}</title></svelte:head>
<h1 tabindex="-1" use:focusOnMount>{t('settings.reminders')}</h1>
<p>{t('reminders.help')}</p>
{#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice kind="reminders" /><ReminderNotes exactAlarms={reminderHost.exactAlarms} exactAlarmsSettable={reminderHost.exactAlarmsSettable} permission={reminderHost.permission} enabled={reminderHost.preferences.enabled} open={(page) => void reminderHost.openSystemSettings(page)} askAgain={() => void reminderHost.askAgain()} />{:else if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#await import('../desktop/ReminderNotes.svelte') then { default: DesktopNotes }}<DesktopNotes kind="notice" />{/await}{:else}<p class="help">{t('reminders.webNotice')}</p>
<p class="help">{t('reminders.privacy')}</p>{/if}

<section aria-labelledby="reminders-permission">
  <h2 id="reminders-permission">{t('reminders.permissionTitle')}</h2>
  {#if !reminderHost.ready}<p role="status">{t('common.loading')}</p>
  {:else if reminderHost.permission === 'unsupported'}{#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice kind="unsupported" />{:else if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}{#await import('../desktop/ReminderNotes.svelte') then { default: DesktopNotes }}<DesktopNotes kind="unavailable" />{/await}{:else}<p>{t('reminders.unsupported')}</p>{/if}
  {:else}
    <p role="status">{reminderHost.preferences.enabled && reminderHost.permission === 'granted' ? t('reminders.on') : t('reminders.off')}</p>
    {#if reminderHost.permission === 'denied' && import.meta.env.VITE_FATHOM_TARGET !== 'android'}<p class="help">{t('reminders.permissionHelp')}</p>{/if}
    <div class="actions">
      {#if reminderHost.preferences.enabled}
        <button type="button" disabled={held} onclick={() => void reminderHost.disable()}>{t('reminders.disable')}</button>
      {:else}
        <button type="button" class="primary" disabled={held || reminderHost.permission === 'denied'} onclick={() => void reminderHost.enable()}>{t('reminders.enable')}</button>
      {/if}
    </div>
  {/if}
</section>
<section aria-labelledby="reminders-default">
  <h2 id="reminders-default">{t('reminders.defaultTitle')}</h2>
  <div class="field">
    <label for="reminder-lead">{t('reminders.defaultLead')}</label>
    <select id="reminder-lead" value={reminderHost.preferences.defaultLeadMinutes} disabled={held} onchange={(e) => void reminderHost.defaultLead(Number(e.currentTarget.value))}>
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
    {#await import('../desktop/BackgroundPanel.svelte') then { default: BackgroundPanel }}<BackgroundPanel />{/await}
  {/if}
{/if}
{#if reminderHost.issueCount > 0}<p role="status" class="help">{t('reminders.unavailable')}</p>{/if}
{#if reminderHost.problem}<p class="problem" role="alert">{t(reminderHost.problem)}</p>{/if}
{#if shell.editsHeld}<p class="help">{shell.finishingRestore ? t('restore.finishing.editor') : t('sync.readOnly')}</p>{/if}
