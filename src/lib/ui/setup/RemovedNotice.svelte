<script lang="ts">
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { reminderView } from './reminder';

  // After Remove (or a sign-in given up) Fathom cannot end the Signet connection itself, so it says how (spec 01 §4, 17 S10): the short npub is how My
  // Signet lists this device under Connections. The reminder is saved on the device when the setup is removed and stays on the next screens (the
  // picker, the welcome, the app) until the person has read it and chosen Done. The live region is always on the page; only its text comes and goes.
  const reminders = $derived(shell.snap.reminders);
</script>

<div class:notice={reminders.length > 0} class:shown={reminders.length > 0}>
  <div role="status">
    {#each reminders as saved (saved)}
      {@const view = reminderView(saved)}
      <p>{view.npub === null ? t('setup.removed.unknown') : view.oldConnection ? t('setup.removed.oldConnection', { npub: view.npub }) : t('setup.removed', { npub: view.npub })}</p>
    {/each}
  </div>
  {#if reminders.length > 0}
    <button type="button" onclick={() => void shell.dismissReminders()}>{t('common.done')}</button>
  {/if}
</div>

<style>
  .notice.shown {
    margin: 0 0 1.5rem;
    padding: 0.75rem 1rem;
    border-radius: var(--radius);
    background: var(--surface-2);
    border: 1px solid var(--border);
  }
  p {
    margin: 0 0 0.75rem;
    overflow-wrap: anywhere;
  }
</style>
