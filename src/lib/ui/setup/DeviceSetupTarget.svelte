<script lang="ts">
  import { onMount } from 'svelte';
  import type { DeviceSetupTargetInitResult } from '../../app/device-setup-target';
  import type { Timers } from '../../app/runtime-ports';
  import type { Clock } from '../../core/ports';
  import { t } from '../t';
  import { focusOnMount } from './focus';
  import { createCodeClock } from './code-clock';
  import { watchHidden } from './hidden-pause';
  import { screenAwake } from './screen-awake.svelte';
  import { holdSecureScreen } from './secure-screen';
  import type { createDeviceSetupCameraTarget, createDeviceSetupTargetContinuation } from './device-setup-target.svelte';
  import { helloFailureMessage, helloThrew, latchedMessage, targetHeldMessage } from './device-setup-held';
  import { createScanHint, type ScanHint, type ScanHintStage } from './scan-hint';
  import { createScanNotice, type ScanNotice } from './scan-notice';
  import { cancelLeaves, classifyScanEnd, noCameraMessage, pauseShown, scanPreviewShown } from './scan-end';
  import OpenWithSignet from './OpenWithSignet.svelte';
  import QrCode from './QrCode.svelte';
  import { onSetupNetworkWaiting, setupNetworkWaiting } from '../../platform/browser/setup-network-status';

  type Entry = { kind: 'camera'; controller: ReturnType<typeof createDeviceSetupCameraTarget> }
    | { kind: 'continue'; controller: ReturnType<typeof createDeviceSetupTargetContinuation>; profile: string; reservation: string };
  let { entry, clock, timers, onresult, onerror, oncontinue, oncancel }: {
    entry: Entry; clock: Clock; timers: Timers;
    /** The setup data is stored: carry on to finishing this saved setup (02 §3). */
    oncontinue?: (saved: { profile: string; reservation: string }) => void | Promise<void>;
    /** Cancel was pressed before the setup data was stored: leave the step, as Back does (the scan, or sign-in, was the person's to end). */
    oncancel?: () => void | Promise<void>;
    onresult?: (result: DeviceSetupTargetInitResult) => void | Promise<void>;
    onerror?: (error: unknown) => void | Promise<void>;
  } = $props();
  const controller = $derived(entry.controller), view = $derived(controller.state);
  // Spec 14 §4: the recents picture must not hold the code or words, so the window is secure from the moment they exist (also while the page is hidden) until they or this screen are gone.
  $effect(() => { if (!(view.uri || view.dialogue)) return; return holdSecureScreen(); });
  let video: HTMLVideoElement | undefined = $state();
  let failed = $state(false);
  // The camera ended the scan by itself (the page was hidden or left, or the device took the camera back): said as that, not as a pause. A person's own Cancel is neither.
  let cameraStopped = $state(false);
  // The scan could not start: this computer has no camera Fathom can use, or (in the desktop app) the camera was refused. A refusal is not remembered, so the same button asks again.
  let noCamera = $state(false), cameraRefused = $state(false);
  // From the press of Scan, Continue or Try again until the controller has left `held` (or the command ends): the `<video>` handed to the scan must stay in the page, though the controller
  // leaves `held` a tick after the press. Once the scan runs its own phase keeps the preview, and the sign-in and words screens must not show it.
  let starting = $state(false);
  $effect(() => { if (starting && view.phase !== 'idle' && view.phase !== 'held') starting = false; });
  // The preview is shown from the moment the camera plays, and only while it scans.
  let playing = $state(false);
  let hint = $state<ScanHintStage>('none'), scanHint: ScanHint | null = null;
  // A QR the scan cannot use (someone else's, the other kind's) is said once, plainly, and the scan carries on; it clears by itself and when the scan ends.
  let unusable = $state(false), scanNotice: ScanNotice | null = null;
  $effect(() => { if (view.phase !== 'camera') { playing = false; scanHint?.reset(); scanNotice?.clear(); } });
  // A code that read but is dead (past its ten minutes) ends the scan and says so, not that setup has paused.
  const expired = $derived(view.error === 'expired' || view.pending?.held === 'expired');
  // Any other reason the core held for says its own cause and whether starting again can help; a failure with no reason says the general pause.
  // A keychain that did not answer is told as that whichever step it failed (the scan's first save, Continue, Receive), also when the step threw instead of returning a reason; not while the person leaves.
  const heldKey = $derived(targetHeldMessage({ failed, phase: view.phase, error: view.error, pending: view.pending }));
  // A controller that latched (a cleanup it could not finish, such as a Receive whose key read was refused after data had come in) refuses every command and its close rejects: nothing on this screen
  // works, Back included, until the page is loaded again. The frame draws Reload in place of Back; this screen says so and draws nothing that cannot work. `view` is read so a change of state re-reads it.
  const stuck = $derived.by(() => { void view; return controller.stuck; });
  // Spec 02 §3: while the page is hidden no words or code are drawn and the set-up goes on; past the limit it ends. The camera stops by itself (its frame owner).
  let paused = $state(false), timedOut = $state(false), ranOut = $state(false), hiddenWatch: ReturnType<typeof watchHidden> | null = null;
  // The sign-in step is not limited (02 §3): the 2 minutes start when the words or the input first exist while hidden.
  $effect(() => { if (view.dialogue || view.input) hiddenWatch?.arm(); });
  // Spec 05 §6 busy (M4 task 6): the hello's send waits while another tab or window is syncing.
  let waiting = $state(setupNetworkWaiting());
  const busy = $derived(['camera', 'sign-in', 'receiving', 'closing'].includes(view.phase));
  // Spec 02 §3: while a step runs the display stays on, so a wait longer than the phone's screen time-out does not hide the page and end it. Where it can't be kept on, the person is asked to.
  const awake = screenAwake(), running = $derived(starting || !!view.dialogue || ['camera', 'sign-in', 'receiving'].includes(view.phase));
  $effect(() => { if (!running) return; return awake.hold(); });
  async function run(): Promise<void> {
    starting = true; cameraRefused = false;
    try {
      const result = entry.kind === 'camera'
        ? await entry.controller.start({ video: video!, onUnusableCode: () => scanNotice?.notify() })
        : await entry.controller.resume({ profile: entry.profile, reservation: entry.reservation });
      await onresult?.(result);
    } catch (error) {
      // A person's own exit (Cancel, the frame's Back, leaving the page) closes the controller first: it still reaches `onerror` (as the cancelled run it is) but is not shown as a problem.
      const end = classifyScanEnd(error, entry.controller.state.phase);
      if (end === 'camera-stopped') cameraStopped = true; else if (end === 'no-camera') noCamera = true; else if (end === 'camera-refused') cameraRefused = true; else if (end === 'problem') failed = true;
      try { await onerror?.(error); } catch { /* keep a translated failure on this screen */ }
    } finally { starting = false; }
  }
  // Spec 06 §5 (a), M4 task 6: once the check words show, the hello goes to the relays the QR names, once per screen. A failed send shows with a button to
  // send it again; a busy refusal (the words publish just before the scan's own command settles) is tried again shortly, until the screen closes.
  let helloSent = false, helloFailed = $state(false), helloKeychain = $state(false), helloBusy = $state(false), retry = (): void => {};
  const sendHello = async (tries: number): Promise<void> => {
    helloBusy = true; helloFailed = false; helloKeychain = false;
    try {
      const result = await controller.transferHello();
      if (result.kind === 'refused' && result.reason === 'busy' && tries > 1 && controller.state.dialogue) { retry = timers.schedule(250, () => void sendHello(tries - 1)); return; }
      if (result.kind === 'refused') helloFailed = result.reason !== 'cancelled';
    } catch (error) { const threw = helloThrew(error, controller.state.phase); helloFailed = threw.failed; helloKeychain = threw.keychain; }
    finally { helloBusy = false; }
  };
  $effect(() => {
    if (!view.dialogue || helloSent) return;
    helloSent = true;
    void sendHello(20);
  });
  async function receive(): Promise<void> { failed = false; try { await controller.receive(); } catch { failed = true; } }
  async function close(): Promise<void> {
    // Before the words exist the person is ending the scan or the sign-in itself, or has nothing stored after the scan ended: no "paused", and out of the step as Back goes.
    const leaving = cancelLeaves(view.phase, view.pending);
    try { await controller.close(); } catch { failed = true; return; }
    if (leaving) await oncancel?.();
  }
  async function carryOn(): Promise<void> {
    const saved = controller.state.pending; if (!saved) return;
    try { await oncontinue?.({ profile: saved.profile, reservation: saved.reservation }); } catch { failed = true; }
  }
  onMount(() => {
    // Capture this screen's controller for cleanup, even when a parent replaces
    // its props. Camera visibility cancellation belongs to the frame owner; a
    // Signet App Link may temporarily hide this page during the sign-in step.
    const owned = controller;
    scanHint = createScanHint(timers, stage => { hint = stage; });
    scanNotice = createScanNotice(timers, visible => { unusable = visible; });
    let alive = true, cancel = (): void => {}; const codeClock = createCodeClock(clock);
    const unwait = onSetupNetworkWaiting(value => { if (alive) waiting = value; });
    const stop = (): void => { void owned.close().catch(() => { if (alive) failed = true; }); };
    const poll = (): void => {
      if (!alive) return;
      const dialogue = owned.state.dialogue;
      if (dialogue) {
        const time = codeClock.read(dialogue.expiresAt);
        if (time !== 'live') { ranOut = time === 'ran-out'; stop(); }
      }
      cancel = timers.schedule(1000, poll);
    };
    const limited = (): boolean => !!(owned.state.dialogue || owned.state.input);
    hiddenWatch = watchHidden({ document, clock, timers }, { limited, paused(hidden) { paused = hidden; }, ended() { if (!limited()) return false; timedOut = true; stop(); return true; } });
    const leave = stop;
    window.addEventListener('pagehide', leave);
    cancel = timers.schedule(1000, poll);
    return () => {
      alive = false; scanHint?.reset(); scanHint = null; scanNotice?.clear(); scanNotice = null; cancel(); retry(); unwait(); hiddenWatch?.stop();
      window.removeEventListener('pagehide', leave);
      void owned.close().catch(() => {});
    };
  });
</script>

<section class="setup-page" aria-labelledby="device-setup-target-title">
  <h1 id="device-setup-target-title" tabindex="-1" use:focusOnMount>{t('setup.device.target.title')}</h1>
  {#if running && awake.unavailable}<p role="status">{t('setup.device.keepScreenOn')}</p>{/if}
  {#if stuck}
    <p class="problem" role="alert">{t(latchedMessage(view.error, 'target'))}</p>
  {:else}
  {#if scanPreviewShown(view.phase, cameraRefused, starting)}
    <p>{t(entry.kind === 'camera' ? 'setup.device.target.scanBody' : 'setup.device.target.continueBody')}</p>
    {#if entry.kind === 'camera'}
      <!-- svelte-ignore a11y_media_has_caption (silent live camera preview has no audio) -->
      <video class="camera-preview" class:waiting={!playing} bind:this={video} muted playsinline aria-label={t('setup.device.target.cameraLabel')} onplaying={() => { if (view.phase === 'camera') { playing = true; scanHint?.playing(); } }}></video>
    {/if}
    {#if !busy && !starting}
      <div class="actions"><button type="button" class="primary" onclick={() => void run()}>{t(cameraRefused ? 'common.retry' : entry.kind === 'camera' ? 'setup.device.target.scan' : 'common.continue')}</button></div>
    {/if}
  {/if}
  {#if view.uri && !paused}
    <p>{t('setup.signin.scan')}</p>
    <QrCode value={view.uri} />
    <OpenWithSignet uri={view.uri} />
  {/if}
  {#if view.dialogue && !paused}
    <p>{t('setup.device.target.compare')}</p>
    <p id="target-words" class="words" aria-label={t('setup.device.wordsLabel')}>{view.dialogue.words.join(' ')}</p>
    <p role="status">{t('setup.device.target.pending')}</p>
    {#if waiting && helloBusy}<p role="status">{t('setup.device.network.waiting')}</p>{/if}
    {#if helloFailed}
      <p class="problem" role="alert">{t(helloFailureMessage(helloKeychain, 'target') ?? 'setup.device.target.helloFailed')}</p>
      <button type="button" disabled={helloBusy} onclick={() => void sendHello(20)}>{t('setup.device.target.helloRetry')}</button>
    {/if}
  {:else if busy}
    <p role="status">{t(view.phase === 'receiving' ? 'setup.device.input.receiving' : view.phase === 'camera' && hint !== 'none' ? 'setup.device.scan.hold' : 'common.loading')}</p>
    {#if view.phase === 'camera' && hint === 'still'}<p role="status">{t('setup.device.scan.still')}</p>{/if}
    {#if view.phase === 'camera' && unusable}<p role="status">{t('setup.device.scan.unusable')}</p>{/if}
  {:else if timedOut}
    <p id="device-setup-hidden-ended" role="alert">{t('setup.device.hiddenEnded')}</p>
  {:else if cameraStopped}
    <p class="problem" role="alert">{t('setup.device.cameraStopped')}</p>
  {:else if noCamera}
    <p class="problem" role="alert">{t(noCameraMessage(import.meta.env.VITE_FATHOM_TARGET))}</p>
  {:else if cameraRefused}
    <p class="problem" role="alert">{t('setup.device.cameraRefused')}</p>
  {:else if expired && !failed}
    <p class="problem" role="alert">{t('setup.device.target.expired')}</p>
  {:else if pauseShown(view.phase, !!view.pending?.held, failed, starting)}
    <p class="problem" role="alert">{t(heldKey ?? 'setup.device.held')}</p>
  {:else if view.phase === 'closed'}
    <p role="status">{t(ranOut ? 'setup.device.target.ranOut' : 'setup.device.target.closed')}</p>
  {/if}
  {#if view.input?.result?.kind === 'stored'}<p id="device-setup-target-input" role="status">{t('setup.device.input.saved')}</p>
    <!-- Where setup data is saved, before Continue, and nowhere later (02 §3): nothing on this device sees when the other one has finished, so it is said once, here. Not once the step has held or is closing. -->
    {#if view.phase !== 'held' && view.phase !== 'closing' && view.phase !== 'closed' && !view.pending?.held}<p id="device-setup-more-on-the-way">{t('setup.device.moreOnTheWay')}</p>{/if}
  {:else if view.input?.result?.kind === 'waiting'}<p id="device-setup-target-input" role="status">{t('setup.device.input.waiting')}</p>{/if}
  <!-- Before anything has begun there is nothing to cancel: the frame's Back is the one way to leave. -->
  {#if view.phase !== 'idle' && view.phase !== 'closed'}
    <div class="actions">
      {#if view.input?.result?.kind === 'stored' && view.phase === 'pending' && view.pending && oncontinue}
        <button type="button" class="primary" onclick={() => void carryOn()}>{t('common.continue')}</button>
      {/if}
      {#if controller.inputAvailable && view.phase === 'pending' && view.pending?.hello === 'staged' && view.pending.held === null}
        <button type="button" disabled={busy || helloBusy} onclick={() => void receive()}>{t('setup.device.input.receive')}</button>
      {/if}
      <button type="button" disabled={view.phase === 'closing'} onclick={() => void close()}>{t('common.cancel')}</button>
    </div>
  {/if}
  {/if}
</section>

<style>
  .words { font-size: 1.4rem; font-weight: 600; overflow-wrap: anywhere; }
</style>
