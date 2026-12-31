<script lang="ts">
  import PartFailed from '$lib/ui/shell/PartFailed.svelte';
  import '../lib/ui/theme.css';
  import type { AppComposition } from '$lib/ui/shell/root';
  import type { Snippet } from 'svelte';
  import { goto } from '$app/navigation';
  import { onMount, untrack } from 'svelte';
  import { page } from '$app/state';
  import LockScreen from '$lib/ui/lock/LockScreen.svelte';
  import BootFailed from '$lib/ui/profile/BootFailed.svelte';
  import OpenFailed from '$lib/ui/profile/OpenFailed.svelte';
  import UpdatedElsewhere from '$lib/ui/profile/UpdatedElsewhere.svelte';
  import AppFrame from '$lib/ui/shell/AppFrame.svelte';
  import DeviceSetupFrame from '$lib/ui/shell/DeviceSetupFrame.svelte';
  import { isBareRoute } from '$lib/ui/shell/nav';
  import { appStarter } from '$lib/ui/shell/start-gate';
  import { stepHref } from '$lib/ui/setup/steps';
  import { shell } from '$lib/ui/shell/shell.svelte';
  import { t } from '$lib/ui/t';

  // The shell (spec 15 §1, §3, §4; M2 plan Task 13). The lock screen and the picker are screens of this layout, not routes, so showing them
  // never navigates. First-run flows and the verifier render bare, with no profile open (15 §2, §7). The verifier doesn't even start the app: a visit to it
  // opens no device database and so no profile and no sync (spec 10 §5); the app starts the first time the route is anywhere else.
  // Spec 02 §3, 06 §5 (M4 task 6): the device-setup relay transports, loaded on first use (each runs its own setup-scoped sync Worker). A test host passes its own.
  const relays = () => import('$lib/platform/browser/device-setup-relays');
  const relayComposition: AppComposition = {
    deviceSetupHelloTransport: { send: (input) => relays().then((m) => m.sendDeviceSetupHello(input)) },
    deviceSetupHelloCollector: { collect: (input) => relays().then((m) => m.collectDeviceSetupHellos(input)) },
    deviceSetupSourceTransport: { send: (input) => relays().then((m) => m.sendDeviceSetupData(input)) },
    deviceSetupInputTransport: { collect: (input) => relays().then((m) => m.collectDeviceSetupData(input)) },
  };
  let { children, composition = relayComposition }: { children: Snippet; composition?: AppComposition } = $props();

  const bare = $derived(isBareRoute(page.url.pathname));
  const screen = $derived(shell.snap.screen);
  // A profile whose first run is not finished has no app to show yet: it goes to the screen for its saved step (spec 01 §4 "Resuming, in detail").
  const unfinishedOpen = $derived(screen === 'open' ? shell.snap.unfinished.find((u) => u.profileId === shell.snap.profile?.id) : undefined);

  let handover = $state<'closing' | 'ready' | null>(null);

  async function handOver(): Promise<void> {
    const profile = shell.snap.profile;
    if (handover || !profile || screen !== 'open') return;
    handover = 'closing';
    try {
      if (profile.lock === 'none') await shell.showPicker();
      else await shell.lockNow();
      handover = ['picker', 'lock'].includes(shell.snap.screen) ? 'ready' : null;
    } catch {
      handover = null;
    }
  }

  async function chooseNext(): Promise<void> {
    if (handover !== 'ready') return;
    handover = 'closing';
    try {
      if (shell.snap.screen !== 'picker') await shell.showPicker();
      if (shell.snap.screen === 'picker') await goto('/', { replaceState: true });
    } finally {
      handover = null;
    }
  }

  const starter = appStarter(() => void shell.start(composition));
  $effect(() => {
    const path = page.url.pathname;
    untrack(() => starter.route(path));
  });
  onMount(() => () => {
    if (starter.started) shell.stop();
  });

  // Hardware Back on the Android app (docs/android-trial.md, "Hardware Back"): the phone takes the press only while the screen showing has a parent in the app; this says so on every navigation and every change of what is showing.
  // Other builds do nothing with Back, and carry none of this.
  let back: Promise<{ sync(): void } | null> | undefined;
  $effect(() => {
    if (import.meta.env.VITE_FATHOM_TARGET === 'android') {
      const read = () => ({ url: page.url, shell: { calendarFrom: page.state?.calendarFrom, covered: !!(shell.updatedElsewhere || shell.boot || shell.privateSetup || shell.setupMode !== 'ordinary' || handover), session: screen === 'open' && !unfinishedOpen } });
      read();
      back ??= import('$lib/ui/shell/back-android').then((m) => m.startAndroidBack(read)).catch(() => null);
      void back.then((control) => control?.sync());
    }
  });

  // A device with no profile has nothing to show but first run. The shell does this itself, so it waits for any open editor (spec 14 §7).
  $effect(() => {
    if (shell.setupMode === 'ordinary' && !shell.privateSetup && screen === 'none' && !bare) shell.navigate('/setup', { replaceState: true });
  });
  $effect(() => {
    if (shell.setupMode === 'ordinary' && !shell.privateSetup && unfinishedOpen && !bare) shell.navigate(stepHref(unfinishedOpen.next), { replaceState: true });
  });
</script>

<svelte:head>
  <title>{t('app.name')}</title>
</svelte:head>

<svelte:window onpointerdown={shell.activity} onkeydown={shell.activity} ontouchstart={shell.activity} />

<!-- t() is not reactive: the app is remounted when the style it is painted with changes, and not while an editor is open. -->
{#key shell.painted}
  {#if shell.updatedElsewhere}
    <UpdatedElsewhere />
  {:else if shell.boot}
    <BootFailed problem={shell.boot} />
  {:else if shell.privateSetup}
    <DeviceSetupFrame owner={shell.privateSetup} />
  {:else if shell.setupMode !== 'ordinary'}
    <p class="status" role="status">{t('common.loading')}</p>
  {:else if handover}
    {#await import('$lib/ui/shell/HandoverCover.svelte')}
      <p role="status">{t('common.loading')}</p>
    {:then cover}
      <cover.default ready={handover === 'ready'} choose={() => void chooseNext()} />
    {:catch}
      <PartFailed />
    {/await}
  {:else if bare}
    {@render children()}
  {:else if screen === 'open' && !unfinishedOpen}
    <AppFrame onhandover={() => void handOver()}>{@render children()}</AppFrame>
  {:else if screen === 'lock'}
    <LockScreen />
  {:else if screen === 'picker'}
    {#await import('$lib/ui/profile/ProfilePicker.svelte')}
      <p role="status">{t('common.loading')}</p>
    {:then picker}
      <picker.default />
    {:catch}
      <PartFailed />
    {/await}
  {:else if screen === 'failed'}
    <OpenFailed />
  {:else}
    <p class="status" role="status">{screen === 'none' ? t('profile.none') : t('common.loading')}</p>
  {/if}
{/key}

<style>
  .status {
    padding: 3rem 1rem;
    text-align: center;
  }
</style>
