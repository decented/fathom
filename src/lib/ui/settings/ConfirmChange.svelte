<script lang="ts">
  import type { Confirmation } from '../../app/confirm';
  import { getLocale } from '../../paraglide/runtime.js';
  import { npubShort } from '../../views';
  import { t } from '../t';
  import { COLOUR_NAMES } from './colours';
  import { monthLabel } from './format';

  // The confirmation dialog (spec 01 §2 "Confirming in Fathom"; plan Task 9 hand-off): My Signet signs Fathom's kinds without a tap, so Fathom asks the person
  // itself before every family record version after first run, every guardian link and every removal, and names the change. One modal dialog for all
  // kinds. The safe answer (Cancel) takes focus first, Escape and Cancel decline, and the action button is named for the change ("Add Sam"), never "OK".
  let { request, onanswer, solo = false }: { solo?: boolean; request: Confirmation; onanswer: (ok: boolean) => void } = $props();

  let dialog = $state<HTMLDialogElement>();
  let cancelButton = $state<HTMLButtonElement>();
  let answered = false;

  $effect(() => {
    if (dialog && !dialog.open) {
      dialog.showModal();
      cancelButton?.focus();
    }
  });

  function answer(ok: boolean): void {
    if (answered) return;
    answered = true;
    onanswer(ok);
  }

  const names = $derived(new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(request.kind === 'add-child' ? request.guardians : request.kind === 'calendar-audience' ? request.members : []));
  const danger = $derived(request.kind === 'remove-child-profile' || request.kind === 'cut-child-device' || request.kind === 'remove-device');
</script>

<dialog bind:this={dialog} class="confirm" aria-labelledby="confirm-title" aria-describedby="confirm-body" onclose={() => answer(false)}>
  {#if request.kind === 'storage-mode'}
    <h2 id="confirm-title">{request.mode === 1 ? t('storage.confirm.offTitle') : request.from === 2 ? t(solo ? 'solo.storage.confirm.changeTitle' : 'storage.confirm.changeTitle') : t('storage.confirm.onTitle')}</h2>
    <div id="confirm-body">
      {#if request.mode === 1}
        <p>{t(solo ? 'solo.storage.confirm.offBody' : 'storage.confirm.offBody')}</p>
        <p>{t(solo ? 'solo.storage.confirm.offFarewell' : 'storage.confirm.offFarewell')}</p>
      {:else}
        <p>{request.from === 2 ? t('storage.confirm.changeBody') : t(solo ? 'solo.storage.confirm.onBody' : 'storage.confirm.onBody')}</p>
        <p>{t('storage.confirm.relays')}</p>
        <ul class="plain">{#each request.relays as relay (relay)}<li><code dir="ltr">{relay}</code></li>{/each}</ul>
        {#if request.relays.length === 1}<p class="warn">{t('storage.confirm.oneRelay')}</p>{/if}
        {#if request.media.length > 0}
          <p>{t('storage.confirm.media')}</p>
          <ul class="plain">{#each request.media as server (server)}<li><code dir="ltr">{server}</code></li>{/each}</ul>
          <p class="warn">{t(solo ? 'solo.mediaWarning' : 'storage.confirm.mediaWarning')}</p>
        {:else}
          <p>{t('storage.confirm.noMedia')}</p>
        {/if}
      {/if}
    </div>
  {:else if request.kind === 'calendar-audience'}
    <h2 id="confirm-title">{t(solo ? 'solo.calendarTitle' : 'calendar.audience.confirmTitle')}</h2>
    <div id="confirm-body"><p>{solo ? t('solo.calendarBody') : t('calendar.audience.confirmBody', { members: names })}</p></div>
  {:else if request.kind === 'add-child'}
    <h2 id="confirm-title">{t('family.confirm.addTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t('family.confirm.addWho', { name: request.name, birth: monthLabel(request.birth), colour: t(COLOUR_NAMES[request.colour] ?? 'family.colourUnknown') })}</p>
      <p>{t('family.confirm.addRecord')}</p>
      {#if request.links === 'sign'}
        <p>{t('family.confirm.addGuardians', { name: request.name, guardians: names })}</p>
      {:else}
        <p>{t('family.confirm.addSkip', { name: request.name })}</p>
      {/if}
      {#if request.profile}<p>{t('family.confirm.addProfile', { name: request.name })}</p>{/if}
    </div>
  {:else if request.kind === 'edit-member'}
    <h2 id="confirm-title">{t('family.confirm.editTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t(solo ? 'solo.editBody' : 'family.confirm.editBody', { name: request.name, colour: t(COLOUR_NAMES[request.colour] ?? 'family.colourUnknown'), nextName: request.nextName, nextColour: t(COLOUR_NAMES[request.nextColour] ?? 'family.colourUnknown') })}</p>
    </div>
  {:else if request.kind === 'child-device'}
    <h2 id="confirm-title">{t('family.confirm.deviceTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t('family.confirm.deviceBody', { name: request.name })}</p>
    </div>
  {:else if request.kind === 'add-guardian'}
    <h2 id="confirm-title">{t('family.confirm.addGuardianTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t('family.confirm.addGuardianBody', { name: request.name })}</p>
      {#if request.children.length > 0}
        <p>{t('family.confirm.addGuardianChildren', { name: request.name, children: request.children.join(', ') })}</p>
      {/if}
    </div>
  {:else if request.kind === 'guardian-vault'}
    <h2 id="confirm-title">{t('family.confirm.guardianVaultTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t('family.confirm.guardianVaultBody', { name: request.name })}</p>
    </div>
  {:else if request.kind === 'list-device'}
    <h2 id="confirm-title">{t('family.confirm.listTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t(solo ? 'solo.family.confirm.listBody' : 'family.confirm.listBody', { name: request.name, npub: npubShort(request.device) })}</p>
    </div>
  {:else if request.kind === 'cut-child-device' && request.chosen}
    <h2 id="confirm-title">{t('family.confirm.removeChildDeviceTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t('family.confirm.removeDevice', { npub: npubShort(request.device) })}</p>
      <p>{t('family.confirm.removeChildDeviceBody', { name: request.name, count: String(request.count) })}</p>
    </div>
  {:else if request.kind === 'cut-child-device'}
    <h2 id="confirm-title">{t('family.confirm.cutTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t('family.confirm.removeDevice', { npub: npubShort(request.device) })}</p>
      <p>{t('family.confirm.cutBody', { name: request.name, count: String(request.count) })}</p>
    </div>
  {:else if request.kind === 'signer-only'}
    <h2 id="confirm-title">{t('settings.signerOnly.confirmTitle')}</h2>
    <div id="confirm-body">
      <p>{t('settings.signerOnly.confirmBody')}</p>
    </div>
  {:else if request.kind === 'remove-device'}
    <h2 id="confirm-title">{t('devices.confirm.title', { name: request.name === '' ? t('devices.unnamed') : request.name })}</h2>
    <div id="confirm-body">
      <p>{t(solo ? 'solo.devices.confirm.body' : 'devices.confirm.body')}</p>
      <p>{request.npub === null ? t('devices.confirm.disconnectUnknown') : t('devices.confirm.disconnect', { npub: request.npub })}</p>
    </div>
  {:else}
    <h2 id="confirm-title">{t('family.confirm.removeTitle', { name: request.name })}</h2>
    <div id="confirm-body">
      <p>{t('family.confirm.removeDevice', { npub: npubShort(request.device) })}</p>
      <p>{t('family.confirm.removeBody', { name: request.name })}</p>
      {#if request.dropsUnconfirmedWork}<p class="warn">{t('family.confirm.removeDrop', { name: request.name })}</p>{/if}
    </div>
  {/if}

  <div class="actions">
    <button type="button" bind:this={cancelButton} onclick={() => dialog?.close()}>{t('common.cancel')}</button>
    <button
      type="button"
      class:danger
      class:primary={!danger}
      onclick={() => {
        answer(true);
        dialog?.close();
      }}
    >
      {#if request.kind === 'storage-mode'}{request.mode === 1 ? t('storage.confirm.offAction') : request.from === 2 ? t('storage.confirm.changeAction') : t('storage.confirm.onAction')}{:else if request.kind === 'calendar-audience'}{t('calendar.audience.confirmAction')}{:else if request.kind === 'add-child'}{t('family.confirm.addAction', { name: request.name })}{:else if request.kind === 'edit-member'}{t('family.confirm.editAction')}{:else if request.kind === 'child-device'}{t('family.confirm.deviceAction')}{:else if request.kind === 'list-device'}{t('family.confirm.listAction')}{:else if request.kind === 'add-guardian'}{t('family.confirm.addGuardianAction')}{:else if request.kind === 'guardian-vault'}{t('family.confirm.guardianVaultAction')}{:else if request.kind === 'cut-child-device' && request.chosen}{t('devices.confirm.action')}{:else if request.kind === 'cut-child-device'}{t('family.confirm.cutAction')}{:else if request.kind === 'remove-device'}{t('devices.confirm.action')}{:else if request.kind === 'signer-only'}{t('settings.signerOnly.confirmAction')}{:else}{t('family.confirm.removeAction')}{/if}
    </button>
  </div>
</dialog>

<style>
  .confirm {
    max-width: min(30rem, calc(100vw - 2rem));
    padding: 1.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
  }
  .confirm::backdrop {
    background: rgb(0 0 0 / 0.5);
  }
  h2 {
    margin: 0 0 0.75rem;
    font-size: 1.25rem;
  }
  p {
    margin: 0 0 0.75rem;
  }
  ul {
    margin: 0 0 0.75rem;
    padding-left: 1.25rem;
    overflow-wrap: anywhere;
  }
  .warn {
    padding: 0.5rem 0.75rem;
    border-radius: var(--radius);
    background: var(--warn-bg);
    color: var(--warn-text);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    justify-content: flex-end;
    margin-top: 1rem;
  }
  /* More specific than `.settings button.danger` (outlined, red text), which would give this button red text on its red fill. */
  .actions button.danger {
    background: var(--danger);
    border-color: var(--danger);
    color: var(--bg);
    font-weight: 600;
  }
</style>
