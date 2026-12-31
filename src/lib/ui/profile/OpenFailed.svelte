<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import TryList from './TryList.svelte';

  // A profile that would not open for a reason other than its lock (spec 14 §3: a corrupt or missing device key). Nothing is erased.
  const canSwitch = $derived(shell.snap.profiles.length > 1);
</script>

<main class="failed">
  <h1>{t('errors.generic')}</h1>
  <p role="alert">{t('profile.openFailed')}</p>
  <!-- The build target is compared alone, so other builds drop the branch and its import (desktop/DesktopNote.svelte). -->
  {#if import.meta.env.VITE_FATHOM_TARGET === 'desktop'}
    {#if shell.snap.failure === 'keychain' || shell.snap.failure === 'keychain-mismatch'}
      {#await import('../desktop/DesktopNote.svelte') then { default: DesktopNote }}<DesktopNote which={shell.snap.failure === 'keychain' ? 'keychainUnavailable' : 'keychainMismatch'} />{:catch}<PartFailed />{/await}
    {/if}
  {/if}
  <TryList problem="unknown" />
  <div class="actions">
    {#if shell.snap.failure === 'device-setup-pending' && shell.snap.profile}
      <button type="button" class="primary" onclick={() => void shell.continueDeviceSetup(shell.snap.profile!.id)}>{t('common.continue')}</button>
    {/if}
    <button type="button" class="primary" onclick={() => void shell.reload()}>{t('common.retry')}</button>
    {#if canSwitch}
      <button type="button" onclick={() => void shell.showPicker()}>{t('profile.chooseAfter')}</button>
    {/if}
  </div>
</main>

<style>
  .failed {
    max-width: 30rem;
    margin: 0 auto;
    padding: 3rem 1rem;
  }
  .actions {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
</style>
