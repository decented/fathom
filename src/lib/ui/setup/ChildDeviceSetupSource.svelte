<script lang="ts">
  import { SETUP_CODE_PX_PER_MODULE } from './qr';
  import { onMount } from 'svelte';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import type { Timers } from '../../app/runtime-ports';
  import type { Clock } from '../../core/ports';
  import { focusOnMount } from './focus';
  import { watchHidden } from './hidden-pause';
  import { screenAwake } from './screen-awake.svelte';
  import { holdSecureScreen } from './secure-screen';
  import type { ChildSourceWhy, createChildDeviceSetupSource } from './child-device-setup-source.svelte';
  import { onSetupNetworkWaiting, setupNetworkWaiting } from '../../platform/browser/setup-network-status';

  // A guardian sets up a child's device (spec 01 §7, 02 §3; M4 task 10): the code, the check words, then the setup data over the family's relays.
  let { controller, name, clock, timers }: { controller: ReturnType<typeof createChildDeviceSetupSource>; name: string; clock: Clock; timers: Timers } = $props();
  const view = $derived(controller.state);
  const WHY: Record<ChildSourceWhy, MessageId> = { 'other-tab': 'sync.readOnly', busy: 'setup.child.source.busy', 'not-ready': 'setup.child.source.notReady', 'not-prepared': 'setup.child.source.notPrepared',
    network: 'setup.child.source.sendFailed', removed: 'setup.device.source.ended', 'too-large': 'setup.device.source.tooLarge', 'code-too-large': 'setup.child.source.codeTooLarge' };
  // A start that failed says so by its phase.
  const start = (): void => { void controller.start().catch((error: unknown) => { console.error(error); }); };
  // Spec 14 §4: the recents picture must not hold the code or words, so the window is secure from the moment they exist (also while the page is hidden) until they or this screen are gone.
  $effect(() => { if (!(view.qr || view.words)) return; return holdSecureScreen(); });
  let waiting = $state(setupNetworkWaiting());
  // Spec 02 §3: while a step runs the display stays on, so a wait longer than the phone's screen time-out does not hide the page and end it. Where it can't be kept on, the person is asked to.
  const awake = screenAwake(), running = $derived(['issuing', 'showing', 'words', 'confirming', 'sending'].includes(view.phase));
  $effect(() => { if (!running) return; return awake.hold(); });
  // Spec 02 §3: while the page is hidden no code or words are drawn and sending goes on; past the limit it ends, unless the data has already gone.
  let paused = $state(false), timedOut = $state(false);
  onMount(() => {
    const owned = controller;
    const unwait = onSetupNetworkWaiting((value) => { waiting = value; });
    const stop = (): void => { void owned.close().catch(() => {}); };
    const refresh = (): void => {
      if (owned.state.phase !== 'showing' && owned.state.phase !== 'words') return;
      let now: number;
      try { now = clock.nowSeconds(); } catch { now = NaN; }
      owned.refreshClock(now);
    };
    let cancelTick: () => void;
    const tick = (): void => { refresh(); cancelTick = timers.schedule(1000, tick); };
    cancelTick = timers.schedule(1000, tick);
    const unwatch = watchHidden({ document, clock, timers }, { paused(hidden) { paused = hidden; if (!hidden) refresh(); }, ended() { if (owned.state.phase === 'sent') return false; timedOut = true; stop(); return true; } });
    window.addEventListener('pagehide', stop);
    return () => { cancelTick(); unwait(); unwatch.stop(); window.removeEventListener('pagehide', stop); stop(); };
  });
</script>

<section class="setup-page" aria-labelledby="child-device-setup-title">
  <h1 id="child-device-setup-title" tabindex="-1" use:focusOnMount>{t('setup.child.source.title', { name })}</h1>
  {#if running && awake.unavailable}<p role="status">{t('setup.device.keepScreenOn')}</p>{/if}
  <p>{t('setup.child.source.body', { name })}</p>
  {#if view.phase === 'idle'}
    <button type="button" class="primary" onclick={start}>{t('setup.child.source.start')}</button>
  {:else if view.phase === 'not-started' || view.phase === 'not-confirmed'}
    <p class="problem" role="alert">{t(WHY[view.why ?? 'not-ready'])}</p>
    <button type="button" class="primary" onclick={view.phase === 'not-started' ? start : () => void controller.confirm()}>{t('common.retry')}</button>
  {:else if view.phase === 'issuing' || view.phase === 'confirming'}
    <p role="status">{t('common.loading')}</p>
  {:else if view.phase === 'showing' && view.qr && !paused}
    <p id="child-device-setup-qr-help">{t('setup.child.source.scan', { name })}</p>
    <svg class="qr" width={view.qr.size * SETUP_CODE_PX_PER_MODULE} height={view.qr.size * SETUP_CODE_PX_PER_MODULE} viewBox="0 0 {view.qr.size} {view.qr.size}" role="img" aria-label={t('setup.child.source.qrLabel')} aria-describedby="child-device-setup-qr-help" shape-rendering="crispEdges">
      <rect width={view.qr.size} height={view.qr.size} fill="#ffffff" />
      <path d={view.qr.path} fill="#000000" />
    </svg>
  {:else if view.phase === 'words' && view.words && !paused}
    <p>{t('setup.device.source.compare')}</p>
    <p id="source-words" class="words" aria-label={t('setup.device.wordsLabel')}>{view.words.join(' ')}</p>
    <button type="button" class="primary" onclick={() => void controller.confirm()}>{t('setup.child.source.confirm')}</button>
  {:else if view.phase === 'sending'}
    <p id="child-device-setup-delivery" role="status">{t('setup.child.source.sending', { name })}</p>
  {:else if view.phase === 'sent'}
    <p id="child-device-setup-delivery" role="status">{t('setup.child.source.sent', { name })}</p>
    <button type="button" onclick={() => void controller.send()}>{t('setup.child.source.sendAgain')}</button>
  {:else if view.phase === 'send-failed'}
    <p id="child-device-setup-delivery" class="problem" role="alert">{t(WHY[view.why ?? 'network'])}</p>
    <button type="button" class="primary" onclick={() => void controller.send()}>{t('setup.child.source.sendAgain')}</button>
  {:else if view.phase === 'held'}
    <p class="problem" role="alert">{t(view.held === 'competing-hello' ? 'setup.child.source.competing' : view.held === 'known-device' ? 'setup.device.source.knownDevice' : 'setup.child.source.expired')}</p>
  {:else if view.phase === 'refused'}
    <p class="problem" role="alert">{view.why === null ? t('setup.child.source.refused', { name }) : t(WHY[view.why])}</p>
  {:else if timedOut}
    <p id="device-setup-hidden-ended" role="alert">{t('setup.device.hiddenEnded')}</p>
  {:else if view.phase === 'closed'}
    <p role="status">{t('setup.device.source.closed')}</p>
  {/if}
  {#if waiting && (view.phase === 'showing' || view.phase === 'words' || view.phase === 'sending')}<p role="status">{t('setup.device.network.waiting')}</p>{/if}
  {#if view.relay === 'flooded' && (view.phase === 'showing' || view.phase === 'words')}<p class="problem" role="alert">{t('setup.device.source.flooded')}</p>
  {:else if view.relay === 'failed' && (view.phase === 'showing' || view.phase === 'words')}<p class="problem" role="alert">{t('setup.device.source.relayFailed')}</p>{/if}
</section>

<style>
  .qr { display: block; max-width: 100%; height: auto; margin: 1rem auto; outline: 1px solid var(--border); }
  .words { font-size: 1.4rem; font-weight: 600; overflow-wrap: anywhere; }
</style>
