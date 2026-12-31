<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../t';
  import type { Timers } from '../../app/runtime-ports';
  import type { Clock } from '../../core/ports';
  import { focusOnMount } from './focus';
  import { watchHidden } from './hidden-pause';
  import { screenAwake } from './screen-awake.svelte';
  import { latchedMessage } from './device-setup-held';
  import { heldMessage, removalPending, unreadWrap, type createDeviceSetupSourceDelivery } from './device-setup-source-delivery.svelte';
  let { controller, clock, timers }: { controller: ReturnType<typeof createDeviceSetupSourceDelivery>; clock: Clock; timers: Timers } = $props();
  let timedOut = $state(false);
  const view = $derived(controller.state);
  // Spec 02 §3: while a step runs the display stays on, so a wait longer than the phone's screen time-out does not hide the page and end it. Where it can't be kept on, the person is asked to.
  const awake = screenAwake(), running = $derived(!view.latched && (view.phase === 'idle' || view.phase === 'sending'));
  $effect(() => { if (!running) return; return awake.hold(); });
  async function send(): Promise<void> { try { await controller.send(); } catch { /* controller retains the exact held outcome */ } }
  onMount(() => {
    const owned = controller;
    const stop = (): void => { void owned.close().catch(() => {}); };
    // Spec 02 §3: sending does not need the screen. A hidden page carries on, and past the limit the set-up ends; a send that already finished has nothing left to stop.
    const unwatch = watchHidden({ document, clock, timers }, { paused() {}, ended() { if (owned.state.phase === 'finished') return false; timedOut = true; stop(); return true; } });
    window.addEventListener('pagehide', stop);
    // Spec 02 §3: the person has already said the words match, so this owner sends as soon as it is here. The button below is only for trying a failed send again.
    void send();
    return () => { unwatch.stop(); window.removeEventListener('pagehide', stop); stop(); };
  });
</script>
<section class="setup-page" aria-labelledby="device-setup-source-delivery-title">
  <h1 id="device-setup-source-delivery-title" tabindex="-1" use:focusOnMount>{t('setup.device.source.title')}</h1>
  {#if running && awake.unavailable}<p role="status">{t('setup.device.keepScreenOn')}</p>{/if}
  {#if view.latched}
    <!-- The transfer has latched (a refused key read): Send would only be refused and Back could only return the same rejection. The frame draws Reload in place of Back; whether anything was dispatched stays said.
         Tested ahead of the phase, as the new-device and paused screens test `stuck`: a latched delivery that was then closed (hidden past the limit, or closed some other way) is still latched, and "Press Back" or "closed" would be untrue. -->
    <p role="alert">{t(latchedMessage(view.error))}</p>
    {#if view.known.dispatched}<p>{t('setup.device.source.mayHaveSent')}</p>{/if}
  {:else if view.phase === 'idle'}
    <p role="status">{t('setup.device.source.sending')}</p>
  {:else if view.phase === 'sending'}
    <p role="status">{t('setup.device.source.sending')}</p>
  {:else if view.phase === 'finished' && view.result?.kind === 'finished'}
    <p id="device-setup-source-delivery" role="status">{t('setup.device.source.unverified')}</p>
    <!-- Its own paragraph: set-up is relay delivery only (mode 2, 02 §3), and this device's ordinary sync stays stopped on this screen, so what it had not sent goes when the person leaves. -->
    <p id="device-setup-source-send-the-rest">{t('setup.device.source.sendTheRest')}</p>
  {:else if view.phase === 'held' && removalPending(view.error)}
    <p role="alert">{t('setup.device.source.removalPending')}</p>
  {:else if view.phase === 'held' && unreadWrap(view.error)}
    <p role="alert">{t('setup.device.source.unreadWrap')}</p>
  {:else if view.phase === 'held' && view.known.dispatched}
    <p role="alert">{t('setup.device.source.sendFailed')}</p>
    <p>{t('setup.device.source.mayHaveSent')}</p>
    <button class="primary" type="button" onclick={() => void send()}>{t('setup.device.source.send')}</button>
  {:else if view.phase === 'held'}
    <!-- Nothing went out: this device refused its own packet, and pressing Send would get the same answer. -->
    <p role="alert">{t(heldMessage(view.error, true))}</p>
  {:else if timedOut}
    <p id="device-setup-hidden-ended" role="alert">{t('setup.device.hiddenEnded')}</p>
  {:else}
    <p role="status">{t('setup.device.source.deliveryClosed')}</p>
  {/if}
</section>
