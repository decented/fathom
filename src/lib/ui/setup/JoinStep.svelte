<script lang="ts">
  import { onDestroy } from 'svelte';
  import { createJoinTraceCapture, JOIN_TRACE_EVENT, noteJoinStage } from '../../app/join-trace';
  import SignerAskLine from '../settings/SignerAskLine.svelte';
  import { STYLE_IDS, type StyleId } from '../../app/first-run';
  import { decodeGuardianInvite, type GuardianInvite } from '../../app/guardian-invite-link';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { signerWords } from '../signer-words';
  import { shell } from '../shell/shell.svelte';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';
  import RemoveSetup from './RemoveSetup.svelte';
  import SignIn from './SignIn.svelte';
  import { stepHref } from './steps';
  import { cantReachWords, joinCheckAgain, setupLinkOutOfReach } from './work-view';

  // Joining a family as another guardian (spec 01 §6 steps 5–6, the two-step join; M4 task 11c). Before sign-in: the invitation (from the link's fragment, or
  // pasted) and Sign in with Signet. After: the join's own steps (app/guardian-join.ts), run as the open profile's first-run work: finding the invitation,
  // "{managing guardian} added you to their family. Join?" with the style, then making the space, replying, and waiting for the managing guardian to let the
  // person in (this page checks again on its own). When the work is done the setup leaves the unfinished list and the layout moves on to Today.
  const NAMES: Record<StyleId, MessageId> = { captain: 'setup.style.captain.name', journal: 'setup.style.journal.name', worklog: 'setup.style.worklog.name' };
  const SAMPLES: Record<StyleId, MessageId> = { captain: 'setup.style.captain.sample', journal: 'setup.style.journal.sample', worklog: 'setup.style.worklog.sample' };
  const CHECK_AGAIN_MS = 15_000;
  // Explicit diagnostic build only. The opaque owner is compared in memory, never serialized.
  const traceOwner = Object.freeze({});
  const traceCapture = import.meta.env.VITE_FATHOM_JOIN_TRACE === '1' ? createJoinTraceCapture((message) => {
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(JOIN_TRACE_EVENT, { detail: Object.freeze({ owner: traceOwner, message }) }));
  }) : null;
  onDestroy(() => traceCapture?.retire());

  const focus = $derived(setupFlow.focused(shell.snap));
  const joining = $derived(focus !== null && focus.next === 'join' ? focus : null);
  const open = $derived(joining !== null && shell.snap.screen === 'open' && shell.snap.profile?.id === joining.profileId);
  // A fragment a messenger has mangled (a stray `%`) is no invite: the paste form shows, never a crash (spec 01 §6).
  const fragment = (): string => { if (typeof location === 'undefined') return ''; try { return decodeURIComponent(location.hash); } catch { return ''; } };
  let invite = $state.raw<GuardianInvite | null>(decodeGuardianInvite(fragment()));
  let pasted = $state('');
  let pasteInvalid = $state(false);
  let signingIn = $state(false);
  let style = $state<StyleId | null>(null);
  let busy = $state(false);
  let problem = $state<MessageId | null>(null);
  let removing = $state(false);
  let managing = $state<string | null>(null);
  /** A message to the Signet ID was settled as junk (Ruling 1): "Have you used Fathom before?" comes before "Join?" (04 §3), and only a no (`notBefore`) leads on. */
  let askBefore = $state(false);
  let notBefore = $state(false);
  let asked: string | null = null;
  /** A join this screen has shown: when it leaves the unfinished list (done, or removed) the person goes on to the app, never back to sign-in. */
  let shown = $state(false);
  // Sign-in has a title of its own; this screen's is set again when it is done.
  const signInShown = $derived(joining === null && signingIn && invite !== null && !shown);
  /** "Used Fathom before?" was answered yes: the join is over and the screen goes on to restoring itself, not home. */
  let leaving = false;
  $effect(() => {
    if (joining !== null) { shown = true; signingIn = false; return; }
    if (shown && !leaving && shell.snap.screen !== 'booting') shell.navigate('/', { replaceState: true });
  });

  // Open the joining profile once (the controller registers the join's work when it opens).
  $effect(() => {
    const id = joining?.profileId;
    if (shell.snap.screen === 'booting' || shell.snap.screen === 'failed' || !id || open || asked === id) return;
    asked = id;
    void shell.choose(id);
  });

  /** What the join's work last said (the scheduler's entry for first run): a refusal's detail, or null while it works. */
  const waiting = $derived(open ? shell.snap.sessionState?.scheduler.waiting.find((w) => w.what === 'first-run') ?? null : null);
  const detail = $derived(waiting && waiting.reason === 'signer-refused' ? waiting.detail ?? null : null);
  const STATUS: Partial<Record<string, MessageId>> = {
    'invite-not-found': 'setup.join.notFound', 'relays-unreachable': 'setup.join.unreachable', 'used-before': 'setup.join.usedBefore', 'has-vault': 'setup.join.hasVault',
    'waiting-for-managing': 'setup.join.waiting', 'reply-not-sent': 'setup.join.notSent', 'family-exists': 'setup.join.hasVault',
    'unopened-message': 'setup.join.unopened', 'too-many-messages': 'setup.join.tooMany',
  };
  const STAGE: Partial<Record<string, MessageId>> = {
    joinFinding: 'setup.join.finding', joinStyled: 'setup.work.vault', joinVault: 'setup.work.vault', joinLocked: 'setup.join.replying', joinHello: 'setup.join.replying',
    joinWaiting: 'setup.join.waiting', joinAnchored: 'setup.work.device', joinBound: 'setup.work.device',
  };
  const WAIT: Partial<Record<string, MessageId>> = { offline: 'setup.wait.offline', 'cant-reach-signer': 'setup.wait.cantReach', 'needs-signer': 'setup.wait.needsSigner', 'signer-asleep': 'setup.wait.asleep', 'needs-answer': 'setup.wait.needsAnswer' };
  /** The joining profile could not be opened (a key store, database or keychain failure): as on the work screen, a message with Try again and Remove (spec 01 §4). */
  const failed = $derived(shell.snap.screen === 'failed');
  const statusId = $derived<MessageId | null>(failed ? null : !open ? (joining ? 'setup.work.opening' : null) : detail && STATUS[detail] ? STATUS[detail]! : waiting && detail === null && waiting.reason === 'cant-reach-signer' ? cantReachWords(shell.snap.sessionState) : waiting && detail === null && WAIT[waiting.reason] ? WAIT[waiting.reason]!
    : joining ? STAGE[joining.state ?? ''] ?? null : null);
  /** A refusal this screen has no plain words for: the generic setup problem, with Try again and Remove. */
  const unknownProblem = $derived(detail !== null && detail !== 'needs-answers' && STATUS[detail] === undefined);

  // The managing guardian's name, from the record the join found: read once per joined profile at the question (again only for a new session), never once per
  // snapshot. `joining` is a new object on every refresh, so the effect follows only these two values (phone finding, 9 November 2026: docs/join-diagnostics.md).
  const summaryFor = $derived(open && joining?.state === 'joinFound' ? joining.profileId : null);
  const openSession = $derived(shell.snap.session);
  $effect(() => {
    const id = summaryFor, session = openSession;
    if (id === null || !session) return;
    let alive = true;
    void session.withHost(async (host) => (await import('../../app/guardian-join')).joinSummary(host.keyStore)).then((summary) => {
      if (alive) { managing = summary.managing; askBefore = summary.askUsedBefore; }
    }, () => undefined);
    return () => { alive = false; };
  });

  // Waiting for the invitation or for the managing guardian: check again on its own, and read the saved progress again (the work moves the state on).
  $effect(() => {
    if (!open) return;
    const timer = setInterval(() => joinCheckAgain(detail, shell), CHECK_AGAIN_MS);
    return () => clearInterval(timer);
  });
  // Only a new session state counts: a refresh replaces the snapshot itself, so following the whole snapshot refreshed without end and starved the phone's key store
  // (phone finding, 9 November 2026: docs/join-diagnostics.md). The derived keeps the same state object, so the refresh's own snapshot does not run this again.
  const sessionState = $derived(shell.snap.sessionState);
  $effect(() => {
    void sessionState;
    if (open) void shell.refreshSetups();
  });

  function openPasted(event: SubmitEvent): void {
    event.preventDefault();
    const found = decodeGuardianInvite(pasted);
    pasteInvalid = found === null;
    if (found) invite = found;
  }

  async function join(): Promise<void> {
    const session = shell.snap.session, db = shell.db, device = shell.device;
    if (busy || !joining || !session || !db || !device || style === null) { if (style === null) problem = 'setup.error.style'; return; }
    busy = true;
    problem = null;
    const trace = traceCapture?.begin();
    try {
      const chosen = style, answered = notBefore ? { usedBefore: false as const } : {};
      noteJoinStage(trace, 'WITH_HOST', 'ENTER');
      const r = await session.withHost(async (host) => {
        noteJoinStage(trace, 'MODULE', 'ENTER');
        const module = await import('../../app/guardian-join');
        noteJoinStage(trace, 'MODULE', 'RETURN');
        return trace ? module.chooseJoin(db, host.keyStore, joining.profileId, { style: chosen, deviceLabel: device.label, platform: device.platform, ...answered }, trace)
          : module.chooseJoin(db, host.keyStore, joining.profileId, { style: chosen, deviceLabel: device.label, platform: device.platform, ...answered });
      });
      noteJoinStage(trace, 'WITH_HOST', r.ok ? 'RETURN' : 'REFUSED');
      // The join holds a message it settled as junk, and the question had not been read yet: it is asked now (the app refuses Join without it).
      if (!r.ok && r.reason === 'used-before-unanswered') { askBefore = true; return; }
      if (!r.ok) { problem = 'errors.generic'; return; }
      noteJoinStage(trace, 'REFRESH', 'ENTER');
      await shell.refreshSetups();
      noteJoinStage(trace, 'REFRESH', 'RETURN');
      shell.retryWork();
      noteJoinStage(trace, 'RETRY', 'RETURN');
    } catch { noteJoinStage(trace, 'HANDLER', 'ERROR'); problem = 'errors.generic'; }
    finally { busy = false; noteJoinStage(trace, 'HANDLER', 'FINALLY'); }
  }

  /** "Have you used Fathom before?" answered yes (01 §4: final): the join ends before any vault, and the setup goes on to restoring. */
  async function usedBefore(): Promise<void> {
    if (busy || !joining || !shell.setup) return;
    busy = true;
    problem = null;
    try {
      leaving = true;
      const r = await shell.setup.answerUsedBefore(joining.profileId, true);
      if (r.route !== 'restore') { leaving = false; problem = 'errors.generic'; return; }
      await shell.refreshSetups();
      // As the used-before screen does (UsedBefore.svelte): on to restoring.
      const next = setupFlow.focused(shell.snap)?.next;
      shell.navigate(next ? stepHref(next) : '/setup/restore');
    } catch { leaving = false; problem = 'errors.generic'; }
    finally { busy = false; }
  }

  /** Check again, the person's press: each message settled as junk gets one more ask (Ruling 1), then the work runs again. The screen's timer never does this. */
  async function checkAgain(): Promise<void> {
    const session = shell.snap.session;
    if (session) await session.withHost(async (host) => (await import('../../app/guardian-join')).askJunkAgain(host.keyStore)).catch(() => undefined);
    shell.retryWork();
  }
</script>

<svelte:head>
  {#if !signInShown}<title>{t('setup.join.title')}</title>{/if}
</svelte:head>

{#if signInShown && invite}
  <SignIn {invite} />
{:else if removing && joining}
  <main class="setup-page">
    <RemoveSetup profileId={joining.profileId} onkeep={() => (removing = false)} />
  </main>
{:else}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.join.title')}</h1>
    {#if joining === null}
      {#if invite}
        <p class="lede">{t('setup.join.intro')}</p>
        <div class="actions">
          <button type="button" class="primary" onclick={() => (signingIn = true)}>{t('setup.join.signIn')}</button>
          <a class="button" href="/setup">{t('common.back')}</a>
        </div>
      {:else}
        <form onsubmit={openPasted} novalidate>
          <div class="field">
            <label for="invite-link">{t('setup.join.pasteLabel')}</label>
            <input id="invite-link" type="text" bind:value={pasted} autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="invite-link-help" aria-invalid={pasteInvalid ? 'true' : undefined} />
            <p id="invite-link-help" class="help">{t('setup.join.pasteHelp')}</p>
            {#if pasteInvalid}<p class="problem" role="alert">{t('setup.join.pasteInvalid')}</p>{/if}
          </div>
          <div class="actions">
            <button type="submit" class="primary">{t('setup.join.open')}</button>
            <a class="button" href="/setup">{t('common.back')}</a>
          </div>
        </form>
      {/if}
    {:else if open && joining.state === 'joinFound' && askBefore && !notBefore}
      <p class="lede">{t('setup.usedBefore')}</p>
      <p>{t('setup.join.usedBeforeWhy')}</p>
      <p>{t('setup.usedBefore.final')}</p>
      {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
      <div class="actions">
        <button type="button" class="primary" aria-disabled={busy} onclick={() => (notBefore = true)}>{t('setup.usedBefore.no')}</button>
        <button type="button" aria-disabled={busy} onclick={() => void usedBefore()}>{t('setup.usedBefore.yes')}</button>
      </div>
    {:else if open && joining.state === 'joinFound'}
      <p class="lede">{managing ? t('setup.join.question', { name: managing }) : t('setup.join.questionUnknown')}</p>
      <SignerAskLine />
      <fieldset>
        <legend>{t('setup.style.legend')}</legend>
        <div class="options">
          {#each STYLE_IDS as id (id)}
            <label class="option">
              <input type="radio" name="style" value={id} bind:group={style} />
              <span class="option-text">
                <span class="option-name">{t(NAMES[id])}</span>
                <span class="option-sample">{t(SAMPLES[id])}</span>
              </span>
            </label>
          {/each}
        </div>
      </fieldset>
      {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
      <div class="actions">
        <button type="button" class="primary" aria-disabled={busy} onclick={() => void join()}>{t('setup.join.yes')}</button>
        <button type="button" onclick={() => (removing = true)}>{t('setup.join.no')}</button>
      </div>
    {:else}
      <p class="status" role="status">{statusId ? t(signerWords(statusId, shell.snap.sessionState?.signerLink === 'nip55')) : ''}</p>
      <SignerAskLine />
      {#if unknownProblem}
        <p class="problem" role="alert">{t('setup.problem.generic')}</p>
      {/if}
      {#if failed}
        <p class="problem" role="alert">{t('profile.openFailed')}</p>
        <div class="actions">
          <button type="button" class="primary" onclick={() => { asked = null; void shell.reload(); }}>{t('common.retry')}</button>
          <button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
        </div>
      {:else if detail !== null && detail !== 'needs-answers'}
        <div class="actions">
          <button type="button" class="primary" onclick={() => void checkAgain()}>{t('setup.join.checkAgain')}</button>
          <button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
        </div>
      {:else if statusId === 'setup.wait.needsSigner' || setupLinkOutOfReach(shell.snap.sessionState)}
        <div class="actions">
          <button type="button" onclick={() => (removing = true)}>{t('setup.remove.action')}</button>
        </div>
      {/if}
    {/if}
  </main>
{/if}
