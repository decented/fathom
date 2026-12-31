<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../t';
  import type { Timers } from '../../app/runtime-ports';
  import type { Clock } from '../../core/ports';
  import { focusOnMount } from './focus';
  import { watchHidden } from './hidden-pause';
  import { screenAwake } from './screen-awake.svelte';
  import { holdSecureScreen } from './secure-screen';
  import { createScanHint, type ScanHint, type ScanHintStage } from './scan-hint';
  import { createScanNotice, type ScanNotice } from './scan-notice';
  import { classifyScanEnd } from './scan-end';
  import { setupHeldMessage } from './device-setup-held';
  import { childTargetLimited, childTargetReceives, type createChildDeviceSetupTarget } from './child-device-setup-target.svelte';
  import { onSetupNetworkWaiting, setupNetworkWaiting } from '../../platform/browser/setup-network-status';

  // A child's new device (spec 01 §7; M4 task 10): scan the guardian's code, show the words, then receive and install the setup data.
  let { controller, clock, timers, onfinished, oncancel }: { controller: ReturnType<typeof createChildDeviceSetupTarget>; clock: Clock; timers: Timers; onfinished?: () => void | Promise<void>; oncancel?: () => void | Promise<void> } = $props();
  const view = $derived(controller.state);
  // Spec 14 §4: the recents picture must not hold the code or words, so the window is secure from the moment they exist (also while the page is hidden) until they or this screen are gone.
  $effect(() => { if (!view.words) return; return holdSecureScreen(); });
  let video: HTMLVideoElement | undefined = $state();
  let failed = $state(false), cameraStopped = $state(false);
  // The preview is shown from the moment the camera plays, and only while it scans.
  let playing = $state(false);
  let hint = $state<ScanHintStage>('none'), scanHint: ScanHint | null = null;
  // A QR the scan cannot use (someone else's, the other kind's) is said once, plainly, and the scan carries on; it clears by itself and when the scan ends.
  let unusable = $state(false), scanNotice: ScanNotice | null = null;
  $effect(() => { if (view.phase !== 'camera') { playing = false; scanHint?.reset(); scanNotice?.clear(); } });
  let waiting = $state(setupNetworkWaiting());
  // Spec 02 §3: while a step runs the display stays on, so a wait longer than the phone's screen time-out does not hide the page and end it. Where it can't be kept on, the person is asked to.
  const awake = screenAwake(), running = $derived(!!view.words || ['camera', 'receiving'].includes(view.phase));
  $effect(() => { if (!running) return; return awake.hold(); });
  // Spec 02 §3: while the page is hidden no words are drawn and receiving goes on; past the limit it ends. The 2 minutes start when the words first exist while hidden. The camera stops by itself (its frame owner).
  let paused = $state(false), timedOut = $state(false), hiddenWatch: ReturnType<typeof watchHidden> | null = null;
  $effect(() => { if (view.words || view.phase === 'receiving') hiddenWatch?.arm(); });
  async function scan(): Promise<void> {
    failed = false; cameraStopped = false;
    try { await controller.start({ video: video!, onUnusableCode: () => scanNotice?.notify() }); }
    catch (error) {
      // The person's own exit (the frame's Back, leaving the page) closes the controller first: nothing is said.
      const end = classifyScanEnd(error, controller.state.phase);
      if (end === 'camera-stopped') cameraStopped = true; else if (end !== 'left') failed = true; // a child's screen has no sentence of its own for a missing or refused camera, as before
    }
  }
  async function receive(from: () => Promise<void> = controller.receive): Promise<void> {
    failed = false;
    // A receive that fails says so by its phase. The frame shows its own failure to open the finished profile.
    try { await from(); if (controller.state.phase === 'done') await onfinished?.(); } catch (error) { console.error(error); }
  }
  onMount(() => {
    const owned = controller;
    scanHint = createScanHint(timers, stage => { hint = stage; });
    scanNotice = createScanNotice(timers, visible => { unusable = visible; });
    const unwait = onSetupNetworkWaiting((value) => { waiting = value; });
    const stop = (): void => { void owned.close().catch(() => {}); };
    const limited = (): boolean => childTargetLimited(owned.state);
    hiddenWatch = watchHidden({ document, clock, timers }, { limited, paused(hidden) { paused = hidden; }, ended() { if (!limited()) return false; timedOut = true; stop(); return true; } });
    window.addEventListener('pagehide', stop);
    return () => { scanHint?.reset(); scanHint = null; scanNotice?.clear(); scanNotice = null; unwait(); hiddenWatch?.stop(); window.removeEventListener('pagehide', stop); stop(); };
  });
</script>

<section class="setup-page" aria-labelledby="child-device-target-title">
  <h1 id="child-device-target-title" tabindex="-1" use:focusOnMount>{t('setup.child.target.title')}</h1>
  {#if running && awake.unavailable}<p role="status">{t('setup.device.keepScreenOn')}</p>{/if}
  {#if view.phase === 'idle' || view.phase === 'camera'}
    <p>{t('setup.child.target.scanBody')}</p>
    <!-- svelte-ignore a11y_media_has_caption (silent live camera preview has no audio) -->
    <video class="camera-preview" class:waiting={!playing} bind:this={video} muted playsinline aria-label={t('setup.device.target.cameraLabel')} onplaying={() => { if (view.phase === 'camera') { playing = true; scanHint?.playing(); } }}></video>
    {#if view.phase === 'camera'}
      <p role="status">{t(hint === 'none' ? 'common.loading' : 'setup.device.scan.hold')}</p>
      {#if hint === 'still'}<p role="status">{t('setup.device.scan.still')}</p>{/if}
      {#if unusable}<p role="status">{t('setup.device.scan.unusable')}</p>{/if}
    {/if}
    {#if view.phase === 'idle'}<div class="actions"><button type="button" class="primary" onclick={() => void scan()}>{t('setup.child.target.scan')}</button></div>{/if}
  {/if}
  {#if view.words && !paused}
    <p>{t('setup.child.target.compare')}</p>
    <p id="target-words" class="words" aria-label={t('setup.device.wordsLabel')}>{view.words.join(' ')}</p>
    <p role="status">{t('setup.child.target.waiting')}</p>
    {#if waiting && view.hello === 'sending'}<p role="status">{t('setup.device.network.waiting')}</p>{/if}
    {#if childTargetReceives(view.phase)}
      {#if view.hello === 'failed'}
        <p class="problem" role="alert">{t('setup.device.target.helloFailed')}</p>
        <button type="button" onclick={() => void controller.sendHello()}>{t('setup.device.target.helloRetry')}</button>
      {:else if view.hello === 'refused'}
        <p class="problem" role="alert">{t(view.error === 'expired' ? 'setup.child.target.helloExpired' : 'setup.child.target.helloClock')}</p>
        <!-- A clock can be put right, and this sends the same hello from the same key. A new scan would make another key, and if an earlier send did arrive, a competing hello. -->
        {#if view.error !== 'expired'}<button type="button" onclick={() => void controller.sendHello()}>{t('setup.device.target.helloRetry')}</button>{/if}
      {/if}
    {/if}
  {/if}
  {#if view.phase === 'receiving'}<p id="child-device-target-input" role="status">{t('setup.child.target.receiving')}</p>
  {:else if view.phase === 'none'}<p id="child-device-target-input" role="status">{t('setup.child.target.none')}</p>
  {:else if view.phase === 'not-fetched'}<p id="child-device-target-input" class="problem" role="alert">{t('setup.child.target.notFetched')}</p>
  {:else if view.phase === 'not-saved'}<p id="child-device-target-input" class="problem" role="alert">{t('setup.child.target.notSaved')}</p>
  {:else if view.phase === 'refused'}<p class="problem" role="alert">{t('setup.child.target.refused')}</p>
  {:else if view.phase === 'already-here'}<p class="problem" role="alert">{t('setup.child.target.alreadyHere')}</p>
  {:else if view.phase === 'removed-here'}
    <p id="child-device-target-again" role="alert">{t('setup.child.target.again', { name: view.child ?? '' })}</p>
    {#if view.error === 'open-elsewhere'}<p class="problem" role="alert">{t('setup.child.target.openElsewhere')}</p>{/if}
    <div class="actions">
      <button type="button" class="primary" onclick={() => void receive(controller.setUpAgain)}>{t('setup.child.target.againYes')}</button>
      <button type="button" onclick={() => void oncancel?.()}>{t('common.cancel')}</button>
    </div>
  {:else if view.phase === 'being-made'}<p class="problem" role="alert">{t('setup.child.target.beingMade', { guardian: view.by ?? '' })}</p>
  {:else if view.phase === 'done'}<p id="child-device-target-input" role="status">{t('setup.child.target.done')}</p>{/if}
  {#if view.phase === 'expired'}<p class="problem" role="alert">{t('setup.device.target.expired')}</p>
  {:else if view.phase === 'held'}<p class="problem" role="alert">{t(setupHeldMessage(view.error) ?? 'setup.device.held')}</p>{/if}
  {#if timedOut}<p id="device-setup-hidden-ended" role="alert">{t('setup.device.hiddenEnded')}</p>{/if}
  {#if cameraStopped}<p class="problem" role="alert">{t('setup.device.cameraStopped')}</p>{:else if failed}<p class="problem" role="alert">{t('setup.child.target.scanFailed')}</p>{/if}
  {#if childTargetReceives(view.phase)}
    <div class="actions"><button type="button" class="primary" onclick={() => void receive()}>{t('setup.child.target.receive')}</button></div>
  {/if}
</section>

<style>
  .words { font-size: 1.4rem; font-weight: 600; overflow-wrap: anywhere; }
</style>
