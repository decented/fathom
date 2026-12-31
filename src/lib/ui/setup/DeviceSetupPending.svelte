<script lang="ts">
  import { onMount } from 'svelte';
  import type { Clock } from '../../core/ports';
  import type { Timers } from '../../app/runtime-ports';
  import type { createDeviceSetupPendingTarget } from './device-setup-pending.svelte';
  import { t } from '../t';
  import { signerWords } from '../signer-words';
  import { focusOnMount } from './focus';
  import { createCodeClock } from './code-clock';
  import { watchHidden } from './hidden-pause';
  import { screenAwake } from './screen-awake.svelte';
  import { holdSecureScreen } from './secure-screen';
  import { helloFailureMessage, latchedMessage, pendingHeldMessage, pendingHold, setupHeldMessage } from './device-setup-held';
  import { moreToComeShown, removalPane, removeFailedShown } from './device-setup-pending-pane';
  import { createHelloSend } from './device-setup-hello.svelte';
  import OpenWithSignet from './OpenWithSignet.svelte';
  import QrCode from './QrCode.svelte';
  import { onSetupNetworkWaiting, setupNetworkWaiting } from '../../platform/browser/setup-network-status';
  let { controller, profile, reservation, remove = false, removing = false, carryOn = false, onPhone = false, clock, timers, onfinished }: {
    controller: ReturnType<typeof createDeviceSetupPendingTarget>; profile: string; reservation?: string; remove?: boolean;
    /** The picker's row is marked for removal (`rm1:`): the removal is committed, so this screen offers Remove only, whether or not a Remove has run here (02 §3). */
    removing?: boolean;
    /** The person has already pressed Continue with the setup data stored: finish, rather than wait passively for that press here. */
    carryOn?: boolean;
    /** The person's signer is My Signet on this phone (NIP-55): the waits say so and never send them to Bunker. */
    onPhone?: boolean;
    clock: Clock; timers: Timers; onfinished(): void | Promise<void>;
  } = $props();
  const SLOW_AFTER_MS = 10_000;
  const view = $derived(controller.state), initial = $derived(controller.initialState);
  // Spec 14 §4: the recents picture must not hold the code or words, so the window is secure from the moment they exist (also while the page is hidden) until they or this screen are gone.
  $effect(() => { if (!(initial?.uri || initial?.dialogue)) return; return holdSecureScreen(); });
  let busy = $state(false), failed = $state(false), confirming = $state(false), erasing = $state(false);
  // Spec 02 §3: while the page is hidden no words or code are drawn and the set-up goes on, since finishing may be waiting on a signer on this same phone; past the limit it ends.
  let paused = $state(false), timedOut = $state(false), ranOut = $state(false), hiddenWatch: ReturnType<typeof watchHidden> | null = null;
  const ENDS_WHEN_TOO_LONG = ['checking', 'preparing', 'installing', 'completing', 'finishing', 'receiving', 'incoming'];
  // The sign-in step is not limited (02 §3): the 2 minutes start when the words, the input or a limited phase first exist while hidden.
  $effect(() => { if (initial?.dialogue || view.input || ENDS_WHEN_TOO_LONG.includes(view.phase)) hiddenWatch?.arm(); });
  const reference = () => ({ profile, ...(reservation ? { reservation } : {}) });
  async function resume(): Promise<void> {
    if (busy) return; busy = true; failed = false; erasing = false;
    let more = false;
    try { const result = await controller.resume(reference()); if (result.kind === 'ready') await onfinished(); else more = carryOn && controller.state.route === 'incoming'; }
    catch { failed = true; }
    finally { busy = false; }
    if (more) await prepare();
  }
  async function prepare(): Promise<void> {
    if (busy) return; busy = true; failed = false; erasing = false;
    try { const result = await controller.prepare(reference()); if (result.kind === 'ready') await onfinished(); }
    catch { failed = true; }
    finally { busy = false; }
  }
  async function receive(): Promise<void> {
    if (busy) return; busy = true; failed = false; erasing = false;
    try { await controller.receive(reference()); } catch { failed = true; } finally { busy = false; }
  }
  // Spec 06 §5 (a), M4 task 6: once the check words show here too, the hello goes to the relays the QR names, once per screen. A failed send shows with a
  // button to send it again; a busy refusal while another command settles is tried again shortly, until the screen closes.
  let helloSent = false;
  const hello = createHelloSend(() => ({ controller, profile, reservation, timers }));
  const helloSays = $derived(helloFailureMessage(hello.keychain, 'paused'));
  $effect(() => {
    if (!initial?.dialogue || !reservation || helloSent) return;
    helloSent = true;
    void hello.send(20);
  });
  // Spec 05 §6 busy (M4 task 6): the hello's send waits while another tab or window is syncing.
  let waiting = $state(setupNetworkWaiting());
  // Finishing asks Signet, which may be asleep, and a request can wait for minutes. After a short wait the screen says so rather than looking stuck.
  let slow = $state(false);
  // Spec 02 §3: a code's expiry only matters before the words are confirmed, and this device learns of a confirmation only when the data arrives, so no set-up held for expiry is
  // called expired and every one keeps Receive first. One with no hello on record (`lapsed: 'unsent'`, read by the controller) says only that: stored rows can be lost after the
  // hello went out, so it proves nothing. It also has Remove without the reservation, which no words direct anyone to. Any other has Remove as it always was. Continue looks again,
  // which a corrected clock needs.
  // A keychain that did not answer is told as that wherever the failure shows: the route's own refusal (no continuation exists to hold it), a Receive, prepare, install, complete or retire that
  // failed, a Remove, the hello's send. Not while the person is leaving (their Cancel is theirs), and the reason a continuation held for comes first.
  const hold = $derived(pendingHold({ failed, phase: view.phase, error: view.error, initialError: initial?.error, initialPending: initial?.pending }));
  const keychainAway = $derived(hold.keychainAway), heldReason = $derived(hold.reason);
  const unsent = $derived(!failed && view.lapsed === 'unsent');
  // A removal past its registry step has finished, whatever came after it (the reminder, a keychain that locked): the row has gone, so the screen says removed and offers no Remove. One
  // marked for removal is committed, so it can't be kept and there is no Continue; the way on is Remove again. A Remove that stopped says so, never "Nothing is lost" (02 §3).
  const gone = $derived(view.phase === 'removed' || !!view.knownRemoval?.registry);
  // Also a row the picker marked for removal, which a cold open knows and `knownRemoval` does not until a Remove has run here; and one the route itself refused as marked, which a picker drawn before another tab's Remove did not know.
  const pane = $derived(removalPane({ gone, removing: removing || !!view.routeMarked, intent: !!view.knownRemoval?.intent, confirming }));
  const committed = $derived(pane.committed);
  const removeFailed = $derived(removeFailedShown({ gone, removalFailed: !!view.removalFailed, failed, erasing, committed }));
  const removeKeychain = $derived(removeFailed && keychainAway);
  // These say that pressing again won't help, so Continue isn't drawn beside them.
  const noAgain = $derived(heldReason === 'namespace-collision' || heldReason === 'invalid-local-state' || heldReason === 'scope-too-large');
  // A controller that latched (a cleanup it could not finish) refuses every command and its close rejects, so Continue, Receive, Remove and Back all fail until the page is loaded again. The screen then says
  // Reload (the frame draws it in place of Back) and draws nothing that cannot work. `view` is read so a change of state re-reads it.
  const stuck = $derived.by(() => { void view; return controller.stuck; });
  const offersContinue = $derived(!busy && !confirming && !committed && !gone && !noAgain && !stuck && view.phase !== 'removed' && view.phase !== 'closed' && (!initial?.dialogue || view.input?.result?.kind === 'stored'));
  // The words for a keychain that failed a Remove name the Remove the confirmation draws; with that confirmation put away, the Continue or the Back that is there.
  const keychainKey = $derived(setupHeldMessage('keychain', pane.confirmation ? 'remove' : offersContinue ? 'continue' : 'back'));
  const heldKey = $derived(pendingHeldMessage({ unsent, reason: heldReason, offersContinue }));
  // Whether the screen is holding, or a removal is at hand, or it is going: the places a person is told setup data is saved and to Continue add nothing about what is still to come then (02 §3).
  const holding = $derived(!gone && (failed || view.phase === 'held' || initial?.phase === 'held' || !!initial?.pending?.held));
  const moreToCome = $derived(moreToComeShown({ holding, removeFailed, unsent, confirmation: pane.confirmation, phase: view.phase, busy }));
  // Spec 02 §3: while a step runs the display stays on, so a wait longer than the phone's screen time-out does not hide the page and end it. Where it can't be kept on, the person is asked to.
  const awake = screenAwake(), running = $derived((busy || !!initial?.dialogue) && !gone && view.phase !== 'closed');
  $effect(() => { if (!running) return; return awake.hold(); });
  const finishing = $derived(busy && view.phase !== 'receiving' && !initial?.dialogue);
  $effect(() => {
    if (!finishing) { slow = false; return; }
    return timers.schedule(SLOW_AFTER_MS, () => { slow = true; });
  });
  async function erase(): Promise<void> {
    if (busy) return; busy = true; failed = false; erasing = true;
    try { await controller.remove(reference()); }
    catch { failed = true; }
    finally { busy = false; }
  }
  onMount(() => {
    confirming = remove;
    const owned = controller; let alive = true, cancel = (): void => {}; const codeClock = createCodeClock(clock);
    const unwait = onSetupNetworkWaiting(value => { if (alive) waiting = value; });
    const close = (): void => { void owned.close().catch(() => { if (alive) failed = true; }); };
    const poll = (): void => {
      if (!alive) return; const dialogue = owned.initialState?.dialogue;
      if (dialogue) { const time = codeClock.read(dialogue.expiresAt); if (time !== 'live') { ranOut = time === 'ran-out'; close(); } }
      cancel = timers.schedule(1000, poll);
    };
    const limited = (): boolean => !!(owned.initialState?.dialogue || owned.state.input || ENDS_WHEN_TOO_LONG.includes(owned.state.phase));
    hiddenWatch = watchHidden({ document, clock, timers }, { limited, paused(hidden) { paused = hidden; }, ended() { if (!limited()) return false; timedOut = true; close(); return true; } });
    window.addEventListener('pagehide', close); cancel = timers.schedule(1000, poll);
    if (!remove && !removing) void resume();
    return () => { alive = false; cancel(); hello.stop(); unwait(); hiddenWatch?.stop(); window.removeEventListener('pagehide', close); void owned.close().catch(() => {}); };
  });
</script>

<section aria-labelledby="pending-target-title">
  <h1 id="pending-target-title" tabindex="-1" use:focusOnMount>{t('setup.device.pending.title')}</h1>
  {#if running && awake.unavailable}<p role="status">{t('setup.device.keepScreenOn')}</p>{/if}
  {#if gone}
    <p role="status">{t('setup.device.pending.removed')}</p>
    <p>{t('setup.device.pending.disconnect')}</p>
  {:else if stuck}
    <p role="alert">{t(latchedMessage(view.error, 'target'))}</p>
  {:else if pane.confirmation}
    <h2>{t('setup.remove.title')}</h2><p>{t('setup.remove.body')}</p>
    <div class="actions"><button type="button" disabled={busy} onclick={() => void erase()}>{t('setup.remove.confirm')}</button>{#if pane.offersKeep}<button type="button" disabled={busy} onclick={() => (confirming = false)}>{t('setup.remove.keep')}</button>{/if}</div>
  {:else}
    {#if initial?.uri && !paused}
      <p>{t('setup.signin.scan')}</p><QrCode value={initial.uri} />
      <OpenWithSignet uri={initial.uri} />
    {/if}
    {#if initial?.dialogue && !paused}
      <p>{t('setup.device.target.compare')}</p><p class="words" aria-label={t('setup.device.wordsLabel')}>{initial.dialogue.words.join(' ')}</p><p role="status">{t('setup.device.target.pending')}</p>
      {#if waiting && hello.busy}<p role="status">{t('setup.device.network.waiting')}</p>{/if}
    {:else if view.phase === 'incoming' && view.input?.result?.kind !== 'stored'}<p id="device-setup-pending-incoming" role="status">{t('setup.device.pending.incoming')}</p>{#if moreToCome}<p id="device-setup-more-on-the-way">{t('setup.device.moreOnTheWay')}</p>{/if}
    {:else if busy}<p role="status">{t(view.phase === 'receiving' ? 'setup.device.input.receiving' : 'setup.device.pending.finishing')}</p>
    {/if}
    {#if timedOut}<p id="device-setup-hidden-ended" role="alert">{t('setup.device.hiddenEnded')}</p>{:else if view.phase === 'closed'}<p role="status">{t(ranOut ? 'setup.device.target.ranOut' : 'setup.device.target.closed')}</p>{/if}
    {#if slow}<p id="device-setup-pending-slow" role="status">{t(signerWords('setup.wait.asleep', onPhone))}</p>{/if}
    {#if view.input?.result?.kind === 'stored'}<p id="device-setup-target-input" role="status">{t('setup.device.input.saved')}</p>{#if moreToCome}<p id="device-setup-more-on-the-way">{t('setup.device.moreOnTheWay')}</p>{/if}
    {:else if view.input?.result?.kind === 'waiting'}<p id="device-setup-target-input" role="status">{t(view.lapsed ? 'setup.device.pending.lapsedWaiting' : 'setup.device.input.waiting')}</p>{/if}
    {#if controller.inputAvailable && !busy && !view.knownCleared && !view.knownRemoval?.registry && (view.phase === 'initial' || view.phase === 'incoming') && (view.route === 'initial' || view.route === 'incoming')}
      <button type="button" disabled={hello.pending} onclick={() => void receive()}>{t('setup.device.input.receive')}</button>
    {/if}
    {#if offersContinue}<button type="button" onclick={() => view.route === 'incoming' ? void prepare() : void resume()}>{t('common.continue')}</button>{/if}
    {#if (reservation || view.lapsed === 'unsent') && !busy && !view.knownCleared && view.phase !== 'closed'}<button type="button" onclick={() => (confirming = true)}>{t('setup.remove.confirm')}</button>{/if}
  {/if}
  <!-- Nothing below is drawn once the controller has latched: a hello retry, a Remove again and the hold line would all be refused, and the latched words above are the whole message. -->
  {#if !stuck}
    {#if hello.failed && !busy}
      {#if helloSays}<p class="problem" role="alert">{t(helloSays)}</p>{/if}
      <button type="button" disabled={hello.pending} onclick={() => void hello.send(20)}>{t('setup.device.target.helloRetry')}</button>
    {/if}
    {#if removeFailed}<p role="alert">{t('setup.device.pending.removeFailed')}</p>{#if removeKeychain && keychainKey}<p role="alert">{t(keychainKey)}</p>{/if}
    {:else if !committed && holding}<p role="alert">{t(signerWords(heldKey, onPhone))}</p>{/if}
  {/if}
</section>

<style>.words { font-size: 1.4rem; font-weight: 600; overflow-wrap: anywhere; }</style>
