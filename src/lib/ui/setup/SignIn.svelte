<script lang="ts">
  import { untrack } from 'svelte';
  import type { Disconnect, PairingErrorName, RemoveSetupResult, SignInResult } from '../../app/first-run';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { signerWords } from '../signer-words';
  import { shell } from '../shell/shell.svelte';
  import AllowAlwaysFix from './AllowAlwaysFix.svelte';
  import OpenWithSignet from './OpenWithSignet.svelte';
  import BunkerLinkForm from './BunkerLinkForm.svelte';
  import { focusOnMount } from './focus';
  import { setupFlow } from './flow.svelte';
  import type { FirstSignInMode } from './ports';
  import type { Nip55Status } from '../../platform/android/nip55';
  import QrCode from './QrCode.svelte';
  import { stepHref } from './steps';
  import type { GuardianInvite } from '../../app/guardian-invite-link';
  import { npubShort } from '../../views';

  // `invite`: signing in from a guardian invitation (spec 01 §6, M4 task 11c): once signed in, the setup becomes a join (`beginJoin`) and goes to its screen.
  let { invite = null, restoring = false }: { invite?: GuardianInvite | null; restoring?: boolean } = $props();

  // Sign in with Signet (spec 01 §2, 15 §2): a QR for another device, "Open with Signet" for the same phone (Android only), the Android signer on this phone (NIP-55, when the trusted My Signet is installed), a pasted bunker link under Advanced,
  // the requirements in plain words, and the "Allow always" check with its fix. The sign-in function does the work (first-run.ts `signIn`); this
  // screen starts it, shows its URI, and follows its result. Leaving the screen before it is done stops it and keeps nothing.

  type Phase =
    | { kind: 'starting' }
    | { kind: 'qr' }
    | { kind: 'checking' }
    /** Over NIP-55, My Signet has named a key and nothing is made until the person says it is theirs (review R7-02). */
    | { kind: 'confirm'; npub: string; answer: (yes: boolean) => void }
    | { kind: 'allow-always-off'; retry: () => Promise<SignInResult>; cancel: () => Promise<RemoveSetupResult> }
    | { kind: 'unreachable'; retry: () => Promise<SignInResult>; cancel: () => Promise<RemoveSetupResult> }
    | { kind: 'already'; cancel: () => Promise<RemoveSetupResult> }
    /** The person said the key My Signet named is not theirs: nothing was kept, and My Signet's grant for Fathom is theirs to forget. */
    | { kind: 'declined' }
    | { kind: 'failed'; error: PairingErrorName };

  /** What one sign-in attempt has made on Signet's side: set once pairing is done, so a connection that was made is never left unmentioned. */
  type Made = { disconnect: Disconnect | null };

  let phase = $state.raw<Phase>({ kind: 'starting' });
  // The way the person is signing in (a QR, a pasted bunker link, or the Android signer): Retry goes the same way.
  let mode = $state.raw<FirstSignInMode>({ kind: 'qr' });
  // What this phone has for the Android signer. Anything but `ok` offers NIP-46 only, which is the fallback (spec 01 §2).
  let nip55 = $state.raw<Nip55Status>('absent');
  let made: Made = { disconnect: null };
  let uri = $state<string | null>(null);
  let busy = $state(false);
  let started = false;
  let finished = false;
  let declined = false;
  let attempt = 0;
  let controller: AbortController | null = null;
  let winding: Promise<unknown> = Promise.resolve();

  const FAILED: Record<PairingErrorName, MessageId> = {
    TimeoutError: 'setup.signin.failed.timeout',
    SignerUnavailable: 'setup.signin.failed.unavailable',
    SignerRejected: 'setup.signin.failed.rejected',
    AbortError: 'setup.signin.failed.unknown',
    Unknown: 'setup.signin.failed.unknown',
  };

  /** Starts a sign-in, first winding down the one before it (which removes what it made). */
  async function run(m: FirstSignInMode): Promise<void> {
    const mine = ++attempt;
    controller?.abort();
    await winding;
    if (mine !== attempt || finished || !shell.setup) return;
    const ctl = (controller = new AbortController());
    mode = m;
    const thisMade: Made = (made = { disconnect: null });
    declined = false;
    phase = { kind: 'starting' };
    uri = null;
    const work = shell.setup
      .signIn(m, {
        onUri: (u) => {
          if (mine !== attempt) return;
          uri = u;
          phase = { kind: 'qr' };
        },
        onChecking: (disconnect) => {
          thisMade.disconnect = disconnect;
          if (mine === attempt) phase = { kind: 'checking' };
        },
        onCheckingSilently: () => {
          if (mine === attempt) phase = { kind: 'checking' };
        },
        confirmPerson: (person) =>
          new Promise<boolean>((resolve) => {
            if (mine !== attempt) return resolve(false);
            // A yes goes straight to the check's screen, so the person never sees the question again while the profile is made.
            phase = { kind: 'confirm', npub: npubShort(person), answer: (yes) => {
              if (mine !== attempt) return resolve(false);
              if (yes) phase = { kind: 'checking' }; else declined = true;
              resolve(yes);
            } };
          }),
        signal: ctl.signal,
      })
      .then((r) => settle(r, mine, thisMade));
    winding = work.catch(() => undefined);
    // A sign-in that throws (a grace-unlock, database or link-write failure) ends in a message and Try again, never the old code (spec 01 §4).
    try { await work; } catch { if (mine === attempt) { busy = false; phase = { kind: 'failed', error: 'Unknown' }; } }
  }

  async function settle(r: SignInResult, mine: number, did: Made): Promise<void> {
    if (mine !== attempt) {
      // Cancelled, or replaced by another attempt, while this one ran: whatever it made goes, and the person is told how to disconnect it.
      if (r.ok) await shell.removeSetup(r.profile.id); // saves the reminder itself
      else if ('cancel' in r) {
        const removed = await r.cancel();
        if (removed.removed) await shell.rememberDisconnect(removed.disconnect?.shortNpub ?? null);
      } else if (did.disconnect) await shell.rememberDisconnect(did.disconnect.shortNpub);
      return;
    }
    if (r.ok) {
      finished = true;
      setupFlow.reset();
      setupFlow.focusId = r.profile.id;
      if (restoring && invite === null) setupFlow.restoreId = r.profile.id;
      if (invite !== null && shell.setup) await shell.setup.beginJoin(r.profile.id, invite);
      await shell.refreshSetups();
      const next = setupFlow.focused(shell.snap)?.next;
      shell.navigate(next ? stepHref(next) : '/setup/used-before', { replaceState: true });
      return;
    }
    busy = false;
    if (r.reason === 'pairing-failed') {
      // Nothing is left of the attempt. If Signet had already been connected (the check was what stopped), the person is told to disconnect it.
      if (did.disconnect) await shell.rememberDisconnect(did.disconnect.shortNpub);
      if (r.error === 'AbortError' && declined) {
        // A No to "Is this you?": say what to do about the grant, rather than going back to the welcome without a word.
        phase = { kind: 'declined' };
        return;
      }
      if (r.error === 'AbortError') {
        // Stopped by something other than the person leaving or giving up: never leave the screen on "Checking". Back to the welcome.
        await shell.refreshSetups();
        shell.navigate('/setup', { replaceState: true });
        return;
      }
      phase = { kind: 'failed', error: r.error };
    } else if (r.reason === 'already-here') phase = { kind: 'already', cancel: r.cancel };
    else phase = { kind: r.reason === 'allow-always-off' ? 'allow-always-off' : 'unreachable', retry: r.retry, cancel: r.cancel };
  }

  async function retry(): Promise<void> {
    const p = phase;
    if (busy || (p.kind !== 'allow-always-off' && p.kind !== 'unreachable')) return;
    busy = true;
    const mine = attempt;
    const did = made;
    phase = { kind: 'checking' };
    try { await settle(await p.retry(), mine, did); }
    catch { if (mine === attempt) phase = { kind: 'failed', error: 'Unknown' }; }
    finally { busy = false; }
  }

  /**
   * Gives up. Where sign-in is waiting on Signet the attempt is stopped and cleans up after itself when it returns (`settle`); where it already
   * returned a way out (`cancel`), that is used. Either way whatever was made is removed, and the person is told to disconnect it in Signet.
   */
  async function cancel(): Promise<void> {
    if (busy) return;
    busy = true;
    const p = phase;
    attempt++;
    controller?.abort();
    try {
      if ('cancel' in p) {
        const r = await p.cancel();
        if (r.removed) await shell.rememberDisconnect(r.disconnect?.shortNpub ?? null);
      }
      await shell.refreshSetups();
      shell.navigate('/setup');
    } catch { phase = { kind: 'failed', error: 'Unknown' }; }
    finally { busy = false; }
  }

  // Start once the shell has opened the device (until then there is no port to sign in with).
  $effect(() => {
    if (shell.snap.screen !== 'booting' && !started) {
      started = true;
      untrack(() => void run({ kind: 'qr' }));
      if (import.meta.env.VITE_FATHOM_TARGET === 'android') void shell.setup?.nip55Status().then((status) => { nip55 = status; }, () => undefined);
    }
  });
  // Leaving the screen stops a sign-in that is not finished.
  $effect(() => () => {
    if (!finished) {
      attempt++;
      controller?.abort();
    }
  });

  // One status line that is always on the page, so a screen reader hears each change of it (a live region added together with its text is often missed).
  const statusId = $derived<MessageId>(
    phase.kind === 'checking'
      ? 'setup.signin.checking'
      : phase.kind === 'qr'
        ? 'setup.signin.waiting'
        : mode.kind === 'bunker'
          ? 'setup.signin.bunkerWaiting'
          : mode.kind === 'nip55'
            ? 'setup.signin.nip55.waiting'
            : 'setup.signin.starting',
  );
</script>

<svelte:head>
  <title>{t('setup.signin.title')}</title>
</svelte:head>

{#snippet signerChoice()}
  {#if nip55 === 'ok' && mode.kind !== 'nip55'}
    <p><button type="button" class="primary" onclick={() => void run({ kind: 'nip55' })}>{t('setup.signin.nip55.use')}</button></p>
  {:else if nip55 === 'ok'}
    <p><button type="button" onclick={() => void run({ kind: 'qr' })}>{t('setup.signin.nip55.useCode')}</button></p>
  {:else if nip55 === 'untrusted'}
    <p>{t('setup.signin.nip55.untrusted')}</p>
  {/if}
{/snippet}

{#if phase.kind === 'allow-always-off'}
  <AllowAlwaysFix {busy} nip55={mode.kind === 'nip55'} onretry={() => void retry()} oncancel={() => void cancel()} />
{:else if phase.kind === 'unreachable'}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.unreachable.title')}</h1>
    <p role="alert" class="problem">{t(signerWords('setup.unreachable.body', mode.kind === 'nip55'))}</p>
    <div class="actions">
      <button type="button" class="primary" aria-disabled={busy} onclick={() => void retry()}>{t('common.retry')}</button>
      <button type="button" aria-disabled={busy} onclick={() => void cancel()}>{t('setup.allow.cancel')}</button>
    </div>
  </main>
{:else if phase.kind === 'failed'}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.signin.failed.title')}</h1>
    <p role="alert" class="problem">{t(signerWords(FAILED[phase.error], mode.kind === 'nip55'))}</p>
    {@render signerChoice()}
    <div class="actions">
      <button type="button" class="primary" onclick={() => void run(mode)}>{t('common.retry')}</button>
      <a class="button" href="/setup">{t('common.back')}</a>
    </div>
  </main>
{:else if phase.kind === 'confirm'}
  {@const confirming = phase}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.signin.confirm.title')}</h1>
    <p role="alert">{t('setup.signin.confirm.body', { npub: confirming.npub })}</p>
    <div class="actions">
      <button type="button" class="primary" onclick={() => confirming.answer(true)}>{t('setup.signin.confirm.yes')}</button>
      <button type="button" onclick={() => confirming.answer(false)}>{t('setup.signin.confirm.no')}</button>
    </div>
  </main>
{:else if phase.kind === 'declined'}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.signin.declined.title')}</h1>
    <p role="alert">{t('setup.signin.declined.body')}</p>
    <div class="actions">
      <a class="button primary" href="/setup">{t('common.back')}</a>
    </div>
  </main>
{:else if phase.kind === 'already'}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.signin.already.title')}</h1>
    <p role="alert">{t('setup.signin.already.body')}</p>
    <div class="actions">
      <button type="button" class="primary" aria-disabled={busy} onclick={() => void cancel()}>{t('common.back')}</button>
    </div>
  </main>
{:else}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('setup.signin.title')}</h1>
    <p class="lede">{t('setup.signin.intro')}</p>

    {#if uri !== null && phase.kind === 'qr'}
      <QrCode value={uri} describedby="signin-scan" />
      <p id="signin-scan">{t('setup.signin.scan')}</p>
      <OpenWithSignet {uri} lead />
    {/if}
    {@render signerChoice()}
    <p class="status" role="status">{t(statusId)}</p>

    <section aria-labelledby="needs-title">
      <h2 id="needs-title">{t('setup.signin.needs.title')}</h2>
      <ul class="plain">
        <li>{t('setup.signin.needs.approve')}</li>
        <li>{t('setup.signin.needs.allowAlways')}</li>
        {#if mode.kind !== 'nip55'}
          <li>{t('setup.signin.needs.serving')}</li>
        {/if}
        <li>{t('setup.signin.needs.identity')}</li>
      </ul>
    </section>

    <BunkerLinkForm onlink={(link) => void run({ kind: 'bunker', uri: link })} />

    <div class="actions">
      <button type="button" aria-disabled={busy} onclick={() => void cancel()}>{t('common.cancel')}</button>
    </div>
  </main>
{/if}
