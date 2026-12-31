<script lang="ts">
  import PartFailed from '$lib/ui/shell/PartFailed.svelte';
  import { onMount } from 'svelte';
  import { t } from '$lib/ui/t';
  import { focusOnMount } from '$lib/ui/setup/focus';
  import RemovedNotice from '$lib/ui/setup/RemovedNotice.svelte';
  import TrialNotice from '$lib/ui/android/TrialNotice.svelte';
  import { canScanSetupCode } from '$lib/ui/setup/device-info';
  import { shell } from '$lib/ui/shell/shell.svelte';

  // The welcome screen (spec 15 §2): new setup, another device, restore, invitation and a child's device. Web and Android accept the existing invitation
  // paste route (M4 task 11c); desktop keeps its browser notice. A child's device is set up from a guardian's code (M4 task 10).

  // A person can come back here in the middle of a set-up: what is not finished is offered here as it is on the picker (spec 01 §4 "Resuming, in detail").
  const unfinished = $derived(shell.snap.unfinished);

  let welcome: HTMLElement;
  let shortcut: HTMLDivElement;
  let first: HTMLAnchorElement;
  let jump = $state(false);

  // At large text sizes, the Android trial and connection notices can fill several screens. Leave them readable
  // before sign-in. Offer a shortcut only if the first action would be off the screen without it.
  onMount(() => {
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const bottom = first.getBoundingClientRect().bottom + window.scrollY - shortcut.getBoundingClientRect().height;
        jump = bottom > window.innerHeight;
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(welcome);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      cancelAnimationFrame(frame);
    };
  });

  // Tab can leave the explanation below the screen when the link itself is already in view.
  // Wait for the browser's focus scroll. In a short window leave the link itself in view first.
  function showDeviceChoice(event: FocusEvent): void {
    const link = event.currentTarget as HTMLAnchorElement;
    requestAnimationFrame(() => {
      if (document.activeElement !== link || !link.matches(':focus-visible')) return;
      const choice = link.parentElement;
      if (!choice) return;
      const ring = parseFloat(getComputedStyle(choice).scrollMarginTop);
      const target = choice.getBoundingClientRect().height + ring <= window.innerHeight ? choice : link;
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }

  function showChoices(): void {
    first.focus({ preventScroll: true });
    first.scrollIntoView({ block: 'start' });
  }
</script>

<svelte:head>
  <title>{t('setup.welcome.title')}</title>
</svelte:head>

<main class="setup-page" bind:this={welcome}>
  <RemovedNotice />
  <h1 tabindex="-1" use:focusOnMount>{t('setup.welcome.title')}</h1>
  <div class="shortcut" bind:this={shortcut}>
    {#if jump}
      <button type="button" onclick={showChoices} aria-controls="setup-choices">{t('setup.choices.jump')}</button>
    {/if}
  </div>
  <p>{t('setup.welcome.line1')}</p>
  <p>{t('setup.welcome.line2')}</p>
  <p>{t('setup.welcome.line3')}</p>
  <p>{t('setup.welcome.signet')}</p>
  {#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice /><TrialNotice kind="signers" />{/if}

  {#if unfinished.length > 0}
    <div class="unfinished">
      {#await import('$lib/ui/setup/UnfinishedSetups.svelte')}
        <p role="status">{t('common.loading')}</p>
      {:then panel}
        <panel.default setups={unfinished} />
      {:catch}
        <PartFailed />
      {/await}
    </div>
  {/if}

  <h2 class="visually-hidden">{t('setup.choices.label')}</h2>
  <ul id="setup-choices" class="choices">
    <li><a class="button primary" bind:this={first} href="/setup/sign-in">{t('setup.choice.new')}</a></li>
    {#if canScanSetupCode(navigator.userAgent)}
      <li class="device-choice">
        <a class="button" href="/setup/device" aria-describedby="add-device-help" onfocus={showDeviceChoice}>{t('setup.device.target.title')}</a>
        <p id="add-device-help" class="help">{t('setup.choice.deviceHelp')}</p>
      </li>
    {/if}
    <li><a class="button" href="/setup/restore">{t('setup.choice.restore')}</a></li>
    <li><a class="button" href="/setup/invited">{t('setup.choice.invited')}</a></li>
    {#if import.meta.env.VITE_FATHOM_TARGET !== 'desktop'}<li><a class="button" href="/setup/child-device">{t('setup.choice.child')}</a></li>{/if}
  </ul>
</main>

<style>
  h1 { margin-bottom: 0; }
  .shortcut { display: flow-root; }
  .shortcut button {
    margin-top: .75rem;
    padding-inline: 0;
    background: transparent;
    border: 0;
    color: var(--link);
    text-decoration: underline;
    text-underline-offset: .15em;
    max-width: 100%;
  }
  .primary { scroll-margin-top: .5rem; }
  .unfinished { margin-bottom: 1.5rem; }

  .device-choice { scroll-margin-top: var(--ring-room); }
  #add-device-help {
    text-align: center;
  }
</style>
