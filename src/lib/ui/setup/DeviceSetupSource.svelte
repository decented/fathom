<script lang="ts">
  import { SETUP_CODE_PX_PER_MODULE } from './qr';
  import { onMount, untrack } from 'svelte';
  import type { Timers } from '../../app/runtime-ports';
  import type { Clock } from '../../core/ports';
  import type { DeviceSetupSourcePreparation, KnownDeviceSetupSourceBound } from '../../core';
  import { t } from '../t';
  import { focusOnMount } from './focus';
  import { watchHidden } from './hidden-pause';
  import { screenAwake } from './screen-awake.svelte';
  import { holdSecureScreen } from './secure-screen';
  import { heldMessage } from './device-setup-source-delivery.svelte';
  import { sourceCarriesOn } from './source-carries-on';
  import type { createDeviceSetupSource } from './device-setup-source.svelte';
  import { onSetupNetworkWaiting, setupNetworkWaiting } from '../../platform/browser/setup-network-status';

  // Source screen inside the composition root's retained-core setup owner.
  // The only confirmation action calls the controller's exact opaque candidate.
  let { controller, clock, timers, onbound, onprepare, onsend }: {
    controller: ReturnType<typeof createDeviceSetupSource>;
    clock: Clock; timers: Timers;
    onprepare?: () => void | Promise<unknown>;
    onsend?: () => void | Promise<void>;
    onbound?: (bound: KnownDeviceSetupSourceBound) => void | Promise<void>;
  } = $props();
  const view = $derived(controller.state);
  // Spec 14 §4: the recents picture must not hold the code or words, so the window is secure from the moment they exist (also while the page is hidden) until they or this screen are gone.
  $effect(() => { if (!(view.qr || view.words)) return; return holdSecureScreen(); });
  const busy = $derived(['inspecting', 'opening', 'confirming', 'staging', 'closing'].includes(view.phase));
  let failed = $state(false);
  // Spec 02 §3: while the page is hidden nothing is drawn and the ceremony goes on, so the person can open a signer on this same phone; past the limit it ends.
  let paused = $state(false), timedOut = $state(false);
  // Spec 05 §6 busy (M4 task 6): set-up's relay reads wait while another tab or window is syncing.
  let waiting = $state(setupNetworkWaiting());
  async function start(): Promise<void> {
    try { await controller.start(); } catch { failed = true; }
  }
  async function confirm(): Promise<void> {
    try { const result = await controller.confirm(); if (result.kind === 'bound') await onbound?.(result); }
    catch { failed = true; }
  }
  async function resumePreparation(reference: DeviceSetupSourcePreparation): Promise<void> {
    failed = false;
    try { if (controller.select(reference).kind === 'selected') await controller.stage(); }
    catch { failed = true; }
  }
  // Spec 02 §3: once the person has said the words match (or chosen a set-up to carry on), the rest prepares and sends by itself. Each step keeps its own proofs and durable
  // state; only the press is gone. A button stays for preparation that failed or stopped moving.
  let stalled = $state(false);
  // Spec 02 §3: while a step runs the display stays on, so a wait longer than the phone's screen time-out does not hide the page and end it. Where it can't be kept on, the person is asked to.
  const awake = screenAwake(), running = $derived(['opening', 'qr', 'candidate', 'confirming', 'staging'].includes(view.phase) || view.phase === 'bound' && !failed && !stalled && !(view.staged?.pending === 0 && !onsend));
  $effect(() => { if (!running) return; return awake.hold(); });
  const carryOn = sourceCarriesOn({
    settled: () => controller.settled(),
    pending: () => { const now = controller.state; return now.phase === 'bound' && now.staged ? now.staged.pending : null; },
    prepare: () => onprepare ? onprepare() : controller.stage(),
    send: () => onsend?.(),
    canSend: () => onsend !== undefined,
    stalled() { stalled = true; },
    failed() { failed = true; },
  });
  $effect(() => {
    const staged = view.staged, phase = view.phase;
    untrack(() => { if (!failed && !stalled) carryOn.step(phase === 'bound' ? staged : null); });
  });
  function prepareAgain(): void { failed = false; stalled = false; carryOn.again(); }
  async function close(): Promise<void> {
    try { await controller.close(); } catch { failed = true; }
  }
  onMount(() => {
    const owned = controller;
    let alive = true, cancel = (): void => {};
    const unwait = onSetupNetworkWaiting(value => { if (alive) waiting = value; });
    void Promise.resolve().then(() => owned.inspect()).catch(() => { if (alive) failed = true; });
    const poll = (): void => {
      // Once closed there is nothing to poll, and the facade refuses a command: that refusal is not a problem to show.
      if (!alive || owned.state.phase === 'closing' || owned.state.phase === 'closed') return;
      void Promise.resolve().then(() => owned.refreshClock()).catch(() => { if (alive) failed = true; });
      cancel = timers.schedule(1000, poll);
    };
    cancel = timers.schedule(1000, poll);
    const stop = (): void => { void owned.close().catch(() => { if (alive) failed = true; }); };
    const unwatch = watchHidden({ document, clock, timers }, { paused(hidden) { paused = hidden; }, ended() { timedOut = true; stop(); return true; } });
    const leave = stop;
    window.addEventListener('pagehide', leave);
    return () => {
      alive = false; cancel(); unwait(); unwatch.stop();
      window.removeEventListener('pagehide', leave);
      void owned.close().catch(() => {});
    };
  });
</script>

<section class="setup-page" aria-labelledby="device-setup-source-title">
  <h1 id="device-setup-source-title" tabindex="-1" use:focusOnMount>{t('setup.device.source.title')}</h1>
  {#if running && awake.unavailable}<p role="status">{t('setup.device.keepScreenOn')}</p>{/if}
  <p>{t('setup.device.source.body')}</p>
  {#if view.phase === 'idle' || view.phase === 'preparations'}
    {#if view.preparations.length > 0}
      <h2>{t('setup.device.source.existing')}</h2>
      <p>{t('setup.device.source.existingBody')}</p>
      <ul>
        {#each view.preparations as reference (reference.fact)}
          <li><button type="button" onclick={() => void resumePreparation(reference)}>{t('setup.device.source.resume', { device: reference.device.slice(-8) })}</button></li>
        {/each}
      </ul>
    {/if}
    <button type="button" class="primary" onclick={() => void start()}>{t('setup.device.source.start')}</button>
  {:else if view.qr && !paused}
    <p id="device-setup-qr-help">{t('setup.device.source.scan')}</p>
    <svg class="qr" width={view.qr.size * SETUP_CODE_PX_PER_MODULE} height={view.qr.size * SETUP_CODE_PX_PER_MODULE} viewBox="0 0 {view.qr.size} {view.qr.size}" role="img" aria-label={t('setup.device.source.qrLabel')} aria-describedby="device-setup-qr-help" shape-rendering="crispEdges">
      <rect width={view.qr.size} height={view.qr.size} fill="#ffffff" />
      <path d={view.qr.path} fill="#000000" />
    </svg>
  {/if}
  {#if waiting && (view.qr || view.words)}<p role="status">{t('setup.device.network.waiting')}</p>{/if}
  {#if controller.relay === 'flooded' && (view.qr || view.words)}<p class="problem" role="alert">{t('setup.device.source.flooded')}</p>
  {:else if controller.relay === 'failed' && (view.qr || view.words)}<p class="problem" role="alert">{t('setup.device.source.relayFailed')}</p>{/if}
  {#if view.phase === 'confirming'}<p role="status">{t('setup.device.source.confirming')}</p>{/if}
  {#if view.words && !paused}
    <p>{t('setup.device.source.compare')}</p>
    <p id="source-words" class="words" aria-label={t('setup.device.wordsLabel')}>{view.words.join(' ')}</p>
    <button type="button" class="primary" disabled={busy} onclick={() => void confirm()}>{t('setup.device.source.confirm')}</button>
  {/if}
  {#if view.bound || view.selected}
    <p role="status">{t(view.bound ? 'setup.device.source.bound' : 'setup.device.source.selected')}</p>
    {#if view.phase === 'staging'}
      <p id="device-setup-source-preparation" role="status">{t('setup.device.source.preparing')}</p>
    {:else if view.staged && view.phase === 'bound'}
      {#if view.staged.pending > 0}
        <p id="device-setup-source-preparation" role="status">{t('setup.device.source.more')}</p>
        {#if stalled || failed}<button type="button" disabled={busy} onclick={prepareAgain}>{t('setup.device.source.prepareMore')}</button>{/if}
      {:else}
        <p id="device-setup-source-preparation" role="status">{t('setup.device.source.prepared')}</p>
      {/if}
    {/if}
  {:else if busy}
    <p role="status">{t('common.loading')}</p>
  {:else if view.phase === 'held' && view.error === 'known-device'}
    <p class="problem" role="alert">{t('setup.device.source.knownDevice')}</p>
  {:else if view.phase === 'held' && view.error === 'removal-pending'}
    <p class="problem" role="alert">{t('setup.device.source.removalPending')}</p>
  {:else if view.lapsed}
    <p id="device-setup-code-ran-out" class="problem" role="alert">{t(view.lapsed === 'checking' ? 'setup.device.source.ranOutChecking' : 'setup.device.source.ranOut')}</p>
  {:else if failed || view.phase === 'held' || view.phase === 'closed' && view.retirement === 'held'}
    <p class="problem" role="alert">{t(heldMessage(view.error))}</p>
  {:else if view.phase === 'closed' && !timedOut}
    <p role="status">{t('setup.device.source.closed')}</p>
  {/if}
  {#if timedOut}<p id="device-setup-hidden-ended" role="alert">{t('setup.device.hiddenEnded')}</p>{/if}
  {#if (view.bound || view.selected) && (failed || view.phase === 'held')}<p class="problem" role="alert">{t(heldMessage(view.error, true))}</p>{/if}
  {#if view.phase !== 'idle' && view.phase !== 'closed'}
    <div class="actions"><button type="button" disabled={view.phase === 'closing'} onclick={() => void close()}>{t('common.close')}</button></div>
  {/if}
</section>

<style>
  .qr { display: block; max-width: 100%; height: auto; margin: 1rem auto; outline: 1px solid var(--border); }
  .words { font-size: 1.4rem; font-weight: 600; overflow-wrap: anywhere; }
</style>
