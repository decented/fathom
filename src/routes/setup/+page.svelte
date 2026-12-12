<script lang="ts">
  import { t } from '$lib/ui/t';
  import { focusOnMount } from '$lib/ui/setup/focus';
  import RemovedNotice from '$lib/ui/setup/RemovedNotice.svelte';
  import TrialNotice from '$lib/ui/android/TrialNotice.svelte';
  import { canScanSetupCode } from '$lib/ui/setup/device-info';

  // The welcome screen (spec 15 §2): new setup, another device, restore, invitation and a child's device. Web and Android accept the existing invitation
  // paste route (M4 task 11c); desktop keeps its browser notice. A child's device is set up from a guardian's code (M4 task 10).
</script>

<svelte:head>
  <title>{t('setup.welcome.title')}</title>
</svelte:head>

<main class="setup-page">
  <RemovedNotice />
  <h1 tabindex="-1" use:focusOnMount>{t('setup.welcome.title')}</h1>
  <p>{t('setup.welcome.line1')}</p>
  <p>{t('setup.welcome.line2')}</p>
  <p>{t('setup.welcome.line3')}</p>
  {#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice /><TrialNotice kind="signers" />{/if}

  <h2 class="visually-hidden">{t('setup.choices.label')}</h2>
  <ul class="choices">
    <li><a class="button primary" href="/setup/sign-in">{t('setup.choice.new')}</a></li>
    {#if canScanSetupCode(navigator.userAgent)}
      <li>
        <a class="button add-device" href="/setup/device" aria-describedby="add-device-help">{t('setup.device.target.title')}</a>
        <p id="add-device-help" class="help">{t('setup.choice.deviceHelp')}</p>
      </li>
    {/if}
    <li><a class="button" href="/setup/restore">{t('setup.choice.restore')}</a></li>
    {#if import.meta.env.VITE_FATHOM_TARGET !== 'desktop'}
      <li><a class="button" href="/setup/invited">{t('setup.choice.invited')}</a></li>
    {:else}
      <li>
        <p class="choice-off">
          <span>{t('setup.choice.invited')}</span>
          <span>{t('setup.choice.invitedBrowser')}</span>
        </p>
      </li>
    {/if}
    {#if import.meta.env.VITE_FATHOM_TARGET !== 'desktop'}<li><a class="button" href="/setup/child-device">{t('setup.choice.child')}</a></li>{/if}
  </ul>
</main>

<style>
  /* Keep the short explanation in view when Tab reaches the second choice at large text sizes. */
  .add-device {
    scroll-margin-bottom: min(5rem, 45vh);
  }
  #add-device-help {
    text-align: center;
  }
</style>
