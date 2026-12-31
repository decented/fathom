<script lang="ts">
  import { untrack } from 'svelte';
  import AllowAlwaysFix from '../setup/AllowAlwaysFix.svelte';
  import BunkerLinkForm from '../setup/BunkerLinkForm.svelte';
  import { focusOnMount } from '../setup/focus';
  import OpenWithSignet from '../setup/OpenWithSignet.svelte';
  import QrCode from '../setup/QrCode.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { signerWords } from '../signer-words';
  import type { MessageId } from '../t';
  import { createSignerAgain } from './signer-again.svelte';
  import { familyHost } from './family-host.svelte';
  import SignerGone from './SignerGone.svelte';

  // Pairing again on an open profile (spec 01 §2): sign-in's QR and bunker parts, for a profile that stays open. `createSignerAgain` holds the attempts; the session's `pairAgain` does the work: a new session key, the pairing, the person, "Allow always", the link, and the session lane.
  // A removal waits for a signer (04 §6): a new link may take the place of one that doesn't answer, and the way back leads to the removal, which goes on by itself. Kept once seen: it may end before the person goes back.
  let removal = $state(familyHost.deviceRemoval !== null);
  $effect(() => { if (familyHost.deviceRemoval !== null) removal = true; });
  const back = $derived(removal ? '/settings/devices' : '/settings/this-device');
  const again = createSignerAgain({ pairAgain: (mode, hooks, signal) => shell.pairAgain(mode, hooks, signal, removal), rememberDisconnect: (saved) => shell.rememberDisconnect(saved) });
  const phase = $derived(again.phase);
  const uri = $derived(again.uri);
  const busy = $derived(again.busy);
  const mode = $derived(again.mode);
  let started = false;

  const sessionState = $derived(shell.snap.sessionState);
  const needed = $derived(sessionState?.signerCleared != null || (removal && sessionState?.signerLink !== 'nip55'));
  // A NIP-55 link out of reach, for any reason: the link stays, and SignerGone says why and what can be done.
  const gone = $derived(sessionState?.signer === 'unreachable' && sessionState?.signerLink === 'nip55');

  async function cancel(): Promise<void> {
    if (await again.cancel()) shell.navigate(back, { replaceState: true });
  }

  $effect(() => {
    if (needed && !sessionState?.readOnly && !started) {
      started = true;
      untrack(() => void again.run({ kind: 'qr' }));
    }
  });
  // Leaving the screen stops a pairing that is not finished.
  $effect(() => () => {
    again.leave();
  });

  const statusId = $derived<MessageId>(
    phase.kind === 'checking' ? 'setup.signin.checking' : phase.kind === 'qr' ? 'setup.signin.waiting' : mode.kind === 'bunker' ? 'setup.signin.bunkerWaiting' : 'setup.signin.starting',
  );
</script>

<svelte:head>
  <title>{t('signer.again.title')}</title>
</svelte:head>

{#if phase.kind === 'allow-always-off'}
  <AllowAlwaysFix {busy} onretry={() => void again.retry()} oncancel={() => void cancel()} />
{:else}
  <h1 tabindex="-1" use:focusOnMount>{t('signer.again.title')}</h1>
  {#if phase.kind === 'done'}
    <p role="status" class="ok">{t(removal ? 'signer.again.doneRemoval' : 'signer.again.done')}</p>
    <p><a href={back}>{t('common.back')}</a></p>
  {:else if sessionState?.readOnly}
    <p role="status">{t('signer.again.readOnly')}</p>
  {:else if !needed && gone}
    <SignerGone />
  {:else if !needed}
    <p role="status">{t(sessionState?.signer === 'connected' ? 'signer.again.notNeeded' : 'signer.again.nothingHere')}</p>
  {:else if phase.kind === 'unreachable'}
    <p role="alert" class="problem">{t(signerWords('setup.unreachable.body', sessionState?.signerLink === 'nip55'))}</p>
    <div class="actions">
      <button type="button" class="primary" aria-disabled={busy} onclick={() => void again.retry()}>{t('common.retry')}</button>
      <button type="button" aria-disabled={busy} onclick={() => void cancel()}>{t('common.cancel')}</button>
    </div>
  {:else if phase.kind === 'wrong-person'}
    <h2>{t('signer.again.wrongPerson.title')}</h2>
    <p role="alert" class="problem">{t('signer.again.wrongPerson.body', { npub: phase.npub })}</p>
    <div class="actions">
      <button type="button" class="primary" onclick={() => void again.run(mode)}>{t('common.retry')}</button>
      <a class="button" href={back}>{t('common.back')}</a>
    </div>
  {:else if phase.kind === 'failed'}
    <p role="alert" class="problem">{t(signerWords(phase.error, sessionState?.signerLink === 'nip55'))}</p>
    <div class="actions">
      <button type="button" class="primary" onclick={() => void again.run(mode)}>{t('common.retry')}</button>
      <a class="button" href={back}>{t('common.back')}</a>
    </div>
  {:else}
    <p class="lede">{t(removal ? 'signer.again.introRemoval' : 'signer.again.intro')}</p>
    {#if uri !== null && phase.kind === 'qr'}
      <QrCode value={uri} describedby="again-scan" />
      <p id="again-scan">{t('setup.signin.scan')}</p>
      <OpenWithSignet {uri} lead />
    {/if}
    <p class="status" role="status">{t(statusId)}</p>
    <BunkerLinkForm onlink={(link) => void again.run({ kind: 'bunker', uri: link })} />
    <div class="actions">
      <button type="button" aria-disabled={!again.canCancel} onclick={() => void cancel()}>{t('common.cancel')}</button>
    </div>
  {/if}
{/if}
