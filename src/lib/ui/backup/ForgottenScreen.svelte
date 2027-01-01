<script lang="ts">
  import OpenWithSignet from '../setup/OpenWithSignet.svelte';
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import '../setup/setup.css';
  import '../settings/settings.css';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import AllowAlwaysFix from '../setup/AllowAlwaysFix.svelte';
  import { focusOnMount } from '../setup/focus';
  import QrCode from '../setup/QrCode.svelte';
  import LockForm from '../settings/LockForm.svelte';
  import StaysRemoved from '../settings/StaysRemoved.svelte';
  import ChildDeviceAsk from './ChildDeviceAsk.svelte';
  import OwnDeviceAsk from './OwnDeviceAsk.svelte';
  import { shell } from '../shell/shell.svelte';
  import { signerWords } from '../signer-words';
  import { rekeyProblem } from './outcomes';
  import { rekeyFlow as flow } from './rekey-flow.svelte';

  // The forgotten-lock route (spec 15 §4; plan Task 10 hand-offs, Task 20). "Forgotten your PIN?" lands here with the profile's id. An adult or a guardian signs in again with Signet and
  // Fathom moves everything to a new profile; a child's forgotten lock is reset by a guardian. The re-key runs from saved progress, so a reload or a closed tab shows "Carry on",
  // and a profile whose re-key is under way is shown that way in the picker. All the words are messages; the re-key itself (rekey.ts) is loaded when the person begins.
  const id = $derived(page.url.searchParams.get('profile') ?? '');
  const phase = $derived(flow.phase);
  const nip55 = $derived(shell.snap.sessionState?.signerLink === 'nip55');

  let childPin = $state('');
  let newPin = $state('');
  let confirmingAnyway = $state(false);
  let confirmingUnread = $state(false);
  let confirmingKeys = $state.raw<readonly object[] | null>(null);
  let confirmingUnseen = $state(false);
  let confirmingApart = $state(false);

  onMount(() => {
    return () => flow.destroy();
  });
  // Start once the shell has opened the device (until then there is no database to read).
  let loadedFor = '';
  $effect(() => {
    if (shell.snap.screen !== 'booting' && id !== '' && loadedFor !== id) {
      loadedFor = id;
      void flow.load(id);
    }
  });

  const STEPS = ['pairing', 'importing', 'recovering', 'exchanging', 'escrowing', 'cleaning'] as const;
  const stepLabel: Record<(typeof STEPS)[number], MessageId> = {
    pairing: 'lock.rekey.step.pairing',
    importing: 'lock.rekey.step.importing',
    recovering: 'lock.rekey.step.recovering',
    exchanging: 'lock.rekey.step.exchanging',
    escrowing: 'lock.rekey.step.escrowing',
    cleaning: 'lock.rekey.step.cleaning',
  };

  async function leave(): Promise<void> {
    await shell.reload();
    shell.navigate('/', { replaceState: true });
  }

  function useChildPin(event: SubmitEvent): void {
    event.preventDefault();
    const a = flow.ask;
    if (a?.kind !== 'child-pin') return;
    const pin = childPin;
    childPin = '';
    a.resolve(pin.length > 0 ? pin : null);
  }

  function useNewPin(event: SubmitEvent): void {
    event.preventDefault();
    const pin = newPin;
    newPin = '';
    if (pin.length > 0) void flow.enterPin(pin);
  }
</script>

<svelte:head>
  <title>{t('lock.forgotTitle')}</title>
</svelte:head>

{#if phase.kind === 'stopped' && phase.failure.reason === 'allow-always-off'}
  <AllowAlwaysFix busy={flow.busy} onretry={() => void flow.begin()} />
{:else}
  <main class="setup-page">
    <h1 tabindex="-1" use:focusOnMount>{t('lock.forgotTitle')}</h1>

    {#if flow.ask?.kind === 'child-pin'}
      {@const req = flow.ask.request}
      <section aria-labelledby="child-pin-title">
        <h2 id="child-pin-title">{t('lock.rekey.childPinTitle', { name: req.child.name })}</h2>
        <p>{t('lock.rekey.childPinBody', { name: req.child.name })}</p>
        {#if req.wrong}<p class="problem" role="alert">{t('lock.rekey.childPinWrong', { name: req.child.name })}</p>{/if}
        <form onsubmit={useChildPin}>
          <div class="field">
            <label for="child-pin">{req.child.lock === 'passphrase' ? t('lock.passphrase') : t('lock.pin')}</label>
            <input id="child-pin" type="password" bind:value={childPin} autocomplete="off" inputmode={req.child.lock === 'passphrase' ? 'text' : 'numeric'} />
          </div>
          <div class="actions">
            <button type="submit" class="primary">{t('lock.rekey.childPinUse')}</button>
            <button type="button" onclick={() => flow.ask?.resolve(null)}>{t('lock.rekey.childPinSkip')}</button>
          </div>
        </form>
      </section>
    {:else if flow.ask?.kind === 'lock'}
      {@const ask = flow.ask}
      <section aria-labelledby="lock-title" class="settings">
        <h2 id="lock-title">{t('lock.rekey.lockTitle')}</h2>
        <p>{t('lock.rekey.needsLock')}</p>
        {#if ask.weak}<p class="problem" role="alert">{t('lock.rekey.lockWeak')}</p>{/if}
        <LockForm
          mode="reset"
          idPrefix="rekey"
          label={t('lock.rekey.lockSet')}
          submit={async (v) => {
            ask.resolve({ secret: v.next, kind: v.kind });
            return null;
          }}
        />
      </section>
    {:else if phase.kind === 'loading'}
      <p class="status" role="status">{t('common.loading')}</p>
    {:else if phase.kind === 'missing'}
      <p role="alert">{t('lock.rekey.missing')}</p>
      <div class="actions"><a class="button" href="/">{t('common.back')}</a></div>
    {:else if phase.kind === 'child'}
      <p>{t('lock.rekey.childBody')}</p>
      <div class="actions"><a class="button" href="/">{t('common.back')}</a></div>
    {:else if phase.kind === 'ready'}
      <p class="lede">{t('lock.rekey.intro')}</p>
      {#if shell.snap.profiles.find((p) => p.id === id)?.role === 'guardian'}<p class="warn">{t('lock.rekey.childPhones')}</p>{/if}
      <p class="warn">{t('lock.rekey.drafts')}</p>
      {#if phase.step !== null}
        <p class="notice">{t('lock.rekey.underWay')}</p>
      {/if}
      <div class="actions">
        <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => void flow.begin()}>{phase.step !== null ? t('common.continue') : t('lock.rekey.begin')}</button>
        {#if flow.canCancel}
          <button type="button" aria-disabled={flow.busy} onclick={() => void flow.cancel()}>{t('lock.rekey.cancel')}</button>
        {/if}
        <a class="button" href="/">{t('common.back')}</a>
      </div>
    {:else if phase.kind === 'working'}
      {#if flow.uri !== null}
        <QrCode value={flow.uri} describedby="rekey-scan" />
        <p id="rekey-scan">{t('setup.signin.scan')}</p>
        <OpenWithSignet uri={flow.uri} lead />
      {/if}
      <p class="status" role="status">{flow.step !== null ? t(stepLabel[flow.step]) : t('lock.rekey.working')}</p>
      {#if flow.step !== null}
        <ol class="plain" aria-label={t('lock.rekey.working')}>
          {#each STEPS as s (s)}
            <li aria-current={s === flow.step ? 'step' : undefined}>{t(stepLabel[s])}</li>
          {/each}
        </ol>
      {/if}
      <!-- Every step is saved: leaving stops the wait (`destroy`), and the list of people has Continue. -->
      <div class="actions"><a class="button" href="/">{t('setup.later')}</a></div>
    {:else if phase.kind === 'new-pin'}
      <h2>{t('lock.rekey.newPinTitle')}</h2>
      <p>{t('lock.rekey.needsPin')}</p>
      {#if phase.wrong}<p class="problem" role="alert">{t('lock.wrongPin')}</p>{/if}
      <form onsubmit={useNewPin}>
        <div class="field">
          <label for="new-pin">{t('lock.pin')}</label>
          <input id="new-pin" type="password" bind:value={newPin} autocomplete="off" />
        </div>
        <div class="actions"><button type="submit" class="primary">{t('common.continue')}</button></div>
      </form>
    {:else if phase.kind === 'stopped'}
      {@const view = rekeyProblem(phase.failure)}
      {#if phase.failure.reason === 'different-identity'}
        <p class="problem" role="alert">{t(signerWords(view.id, nip55))}</p>
        <p>{phase.failure.disconnect.shortNpub}</p>
      {:else if phase.failure.reason === 'stay-removed'}
        <p role="status">{t('lock.rekey.stay')}</p>
        <StaysRemoved stay={phase.failure.stay} hidden={phase.failure.hidden} added={phase.failure.added} more={phase.failure.more?.length} kids={phase.failure.kids} kidsUnread lost={phase.failure.lost} />
        {#if phase.failure.removedHere}
          {@const only = phase.failure.added?.length === 1 && !phase.failure.more?.length ? phase.failure.added[0]!.name : ''}
          <p class="warn">{only === '' ? t('lock.rekey.removedUseAny') : t('lock.rekey.removedUse', { device: only })}</p>
        {/if}
      {:else if phase.failure.reason === 'child-device'}
        {@const { device, label, name, here, hidden, unread } = phase.failure}
        <p role="status">{t('lock.rekey.stay')}</p>
        {#key device}<ChildDeviceAsk {label} {name} {here} {hidden} {unread} busy={flow.busy} answer={(remove) => void flow.answerChild(device, remove, hidden)} />{/key}
      {:else if phase.failure.reason === 'own-device'}
        {@const { device, label, children, hidden, unread } = phase.failure}
        <p role="status">{t('lock.rekey.stay')}</p>
        {#key device}<OwnDeviceAsk {label} {children} {hidden} {unread} busy={flow.busy} gone={() => void flow.goneDevice(device, hidden, unread !== undefined)} />{/key}
      {:else if phase.failure.reason === 'relays'}
        {@const { relays, part } = phase.failure}
        <p role="status">{t(relays.every((r) => r === 'inbox') ? 'lock.rekey.relaysInbox' : part ? 'lock.rekey.relaysPart' : 'lock.rekey.relays', { relays: relays.join(', ') })}</p>
        {#if confirmingUnread}<p class="warn">{t('lock.rekey.relaysWarning')}</p>{/if}
      {:else if phase.failure.reason === 'keys'}
        {@const { roots, noSync } = phase.failure}
        {@const names = [...new Set(roots.flatMap((r) => r.child ?? []))].join(', ')}
        {#if roots.some((r) => r.child === undefined)}<p role="status">{t(noSync ? 'lock.rekey.keysNoSync' : 'lock.rekey.keys')}</p>{/if}
        {#if names !== ''}<p role="status">{t(noSync ? 'lock.rekey.childKeysNoSync' : 'lock.rekey.childKeys', { names })}</p>{/if}
        {#if confirmingKeys === roots}<p class="warn">{t('lock.rekey.keysWarning')}</p>{/if}
      {:else if phase.failure.reason === 'unseen'}
        <p role="status">{t('lock.rekey.unseen', { names: phase.failure.names.join(', ') })}</p>
        {#if confirmingUnseen}<p class="warn">{t('lock.rekey.unseenWarning')}</p>{/if}
      {:else if phase.failure.reason === 'apart'}
        {@const names = phase.failure.names.join(', ')}
        <p role="status">{t('lock.rekey.stay')}</p>
        <p>{t(phase.failure.managing ? 'restore.apart.managing' : 'restore.apart.other', { names })}</p>
        <p class="warn">{t('restore.apart.back', { names })}</p>
      {:else if phase.failure.reason === 'many-damaged'}
        <p class="problem" role="alert">{t('lock.rekey.manyDamaged', { count: phase.failure.count })}</p>
      {:else if phase.failure.reason === 'too-many-damaged'}
        <p class="problem" role="alert">{t('lock.rekey.tooManyDamaged', { count: phase.failure.count })}</p>
        <p class="warn">{t('lock.rekey.tooManyDamagedChoice')}</p>
      {:else}
        <p class="problem" role="alert">{t(signerWords(view.id === 'lock.rekey.stopped' && flow.pastCancel ? 'lock.rekey.stoppedForward' : view.id, nip55))}</p>
      {/if}
      {#if view.anyway && confirmingAnyway}
        <p class="warn">{t('lock.rekey.changed')}</p>
        <div class="actions">
          <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => void flow.finishAnyway()}>{t('lock.rekey.finishAnyway')}</button>
          <button type="button" onclick={() => (confirmingAnyway = false)}>{t('lock.rekey.finishNot')}</button>
        </div>
      {:else}
        <div class="actions">
          {#if view.anyway}
            <button type="button" class="primary" onclick={() => (confirmingAnyway = true)}>{t('lock.rekey.finishAnyway')}</button>
          {:else if phase.failure.reason === 'stay-removed'}
            {@const { stay, hidden, added = [], more = [], kids, lost, removedHere } = phase.failure}
            {#if removedHere}
              <!-- What removes nothing comes first. Once My Signet was asked for something, the attempt can't be given up any more, but it can be left. -->
              {#if flow.canCancel}<button type="button" class="primary" aria-disabled={flow.busy} onclick={() => void flow.cancel()}>{t('lock.rekey.cancel')}</button>{:else}<a class="button primary" href="/">{t('common.back')}</a>{/if}
            {/if}
            <button type="button" class={removedHere ? undefined : 'primary'} aria-disabled={flow.busy} onclick={() => void flow.goOnRemoved([...stay, ...added, ...(kids?.named ?? []), ...[...more, ...(kids?.more ?? [])].map((device) => ({ device }))], hidden, lost, removedHere)}>{t(removedHere ? 'lock.rekey.removedYes' : 'lock.rekey.stayGoOn')}</button>
          {:else if phase.failure.reason === 'relays'}
            {@const { relays } = phase.failure}
            <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => { confirmingUnread = false; void flow.begin(); }}>{t('common.retry')}</button>
            {#if confirmingUnread}
              <button type="button" aria-disabled={flow.busy} onclick={() => { confirmingUnread = false; void flow.goOnUnread(relays); }}>{t('restore.finishing.goOnConfirm')}</button>
            {:else}
              <button type="button" onclick={() => (confirmingUnread = true)}>{t('restore.finishing.goOn')}</button>
            {/if}
          {:else if phase.failure.reason === 'keys'}
            {@const { roots } = phase.failure}
            <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => { confirmingKeys = null; void flow.begin(); }}>{t('common.retry')}</button>
            {#if confirmingKeys === roots}
              <button type="button" aria-disabled={flow.busy} onclick={() => { confirmingKeys = null; void flow.goOnWithoutKeys(roots); }}>{t('restore.finishing.goOnConfirm')}</button>
            {:else}
              <button type="button" onclick={() => (confirmingKeys = roots)}>{t('restore.finishing.goOn')}</button>
            {/if}
          {:else if phase.failure.reason === 'unseen'}
            {@const { children } = phase.failure}
            <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => { confirmingUnseen = false; void flow.begin(); }}>{t('common.retry')}</button>
            {#if confirmingUnseen}
              <button type="button" aria-disabled={flow.busy} onclick={() => { confirmingUnseen = false; void flow.goOnUnseen(children); }}>{t('restore.finishing.goOnConfirm')}</button>
            {:else}
              <button type="button" onclick={() => (confirmingUnseen = true)}>{t('restore.finishing.goOn')}</button>
            {/if}
          {:else if phase.failure.reason === 'apart'}
            {#if confirmingApart}
              <button type="button" aria-disabled={flow.busy} onclick={() => { confirmingApart = false; void flow.goOnApart(); }}>{t('restore.apart.yes')}</button>
            {:else}
              <button type="button" onclick={() => (confirmingApart = true)}>{t('restore.finishing.stayGoOn')}</button>
            {/if}
          {:else if phase.failure.reason === 'many-damaged'}
            {@const count = phase.failure.count}
            <button type="button" aria-disabled={flow.busy} onclick={() => void flow.carryOnWithout(count)}>{t('lock.rekey.manyDamagedGoOn')}</button>
          {:else if phase.failure.reason === 'too-many-damaged'}
            {@const count = phase.failure.count}
            <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => void flow.begin()}>{t('common.retry')}</button>
            <button type="button" aria-disabled={flow.busy} onclick={() => void flow.carryOnWithout(count)}>{t('lock.rekey.manyDamagedGoOn')}</button>
          {:else if phase.failure.reason === 'family-unreadable'}
            <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => void flow.beginSettingAside()}>{t('lock.rekey.familyGoOn')}</button>
          {:else if phase.failure.reason !== 'child-device' && phase.failure.reason !== 'own-device' && !(phase.failure.reason === 'refused' && phase.failure.detail === 'removed-here') && phase.failure.reason !== 'different-identity' && phase.failure.reason !== 'child-profile' && phase.failure.reason !== 'no-profile' && phase.failure.reason !== 'no-family' && phase.failure.reason !== 'setup-unfinished' && phase.failure.reason !== 'no-rekey'}
            <button type="button" class="primary" aria-disabled={flow.busy} onclick={() => void flow.begin()}>{t('common.retry')}</button>
          {/if}
          {#if flow.canCancel && !(phase.failure.reason === 'stay-removed' && phase.failure.removedHere)}
            <button type="button" aria-disabled={flow.busy} onclick={() => void flow.cancel()}>{t('lock.rekey.cancel')}</button>
          {/if}
          {#if flow.canCancel || !(phase.failure.reason === 'stay-removed' && phase.failure.removedHere)}<a class="button" href="/">{t('common.back')}</a>{/if}
        </div>
      {/if}
    {:else if phase.kind === 'done'}
      <p class="status" role="status">{t(phase.damaged > 0 ? 'lock.rekey.doneDamaged' : 'lock.rekey.done')}</p>
      {#if phase.damaged > 0}
        <p class="warn" role="alert">{t('lock.rekey.damaged', { count: phase.damaged })}</p>
      {/if}
      {#if phase.draftsLost}
        <p class="warn" role="alert">{t('lock.rekey.draftsLost')}</p>
      {/if}
      {#if phase.family.resumed > 0}<p class="notice" role="status">{t('lock.rekey.familyResumed')}</p>{/if}
      {#if phase.family.undone > 0}<p class="warn" role="status">{t('lock.rekey.familyUndone')}</p>{/if}
      {#if (phase.family.kept ?? 0) > 0}<p class="warn" role="status">{t('lock.rekey.familyKept')}</p>{/if}
      {#each phase.tell as d (d.device)}<p class="warn" role="alert">{d.name === '' ? t('devices.tellChildUnnamed', { name: d.child ?? '' }) : t('devices.tellChild', { name: d.child ?? '', device: d.name })}</p>{/each}
      {#if phase.cuts.length > 0 || phase.willCut.some((w) => w.why === 'chain-hole')}
        <section aria-labelledby="cuts-title">
          <h2 id="cuts-title">{t('lock.rekey.cutsTitle')}</h2>
          <ul class="plain">
            {#each phase.cuts as c (c.device)}
              <li>{t('lock.rekey.cutsRow', { name: c.name, count: String(c.count) })}</li>
            {/each}
            {#each phase.willCut.filter((w) => w.why === 'chain-hole') as w (w.device)}
              <li>{t('lock.rekey.cutsHole', { count: String(w.count) })}</li>
            {/each}
          </ul>
        </section>
      {/if}
      {#if phase.unescrowed.length > 0}
        <section aria-labelledby="skipped-title">
          <h2 id="skipped-title">{t('lock.rekey.skippedTitle')}</h2>
          <ul class="plain">
            {#each phase.unescrowed as c (c.id)}
              <li>{c.why === 'unknown-pin' ? t('lock.rekey.skippedUnknownPin', { name: c.name }) : t('lock.rekey.skippedKeyLost', { name: c.name })}</li>
            {/each}
          </ul>
        </section>
      {/if}
      <div class="actions"><button type="button" class="primary" onclick={() => void leave()}>{t('lock.rekey.back')}</button></div>
    {:else if phase.kind === 'cancelled'}
      <p role="status">{phase.npub === null ? t('lock.rekey.cancelledUnknown') : t('lock.rekey.cancelled', { npub: phase.npub })}</p>
      <div class="actions"><button type="button" class="primary" onclick={() => void leave()}>{t('lock.rekey.back')}</button></div>
    {/if}
  </main>
{/if}

<style>
  /* Where the work is up to, for the eye as `aria-current` says it to a screen reader: weight and a mark, not colour alone. */
  li[aria-current='step'] {
    font-weight: 700;
  }
  li[aria-current='step']::marker {
    content: '→ ';
  }
</style>
