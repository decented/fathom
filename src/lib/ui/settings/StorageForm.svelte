<script lang="ts">
  import { personal } from './personal-words';
  import { STORAGE_MODE_FLOW } from '../../app/storage-mode';
  import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
  import type { StorageView } from '../../views/storage';
  import { focusOnMount, focusWhen } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { familyHost } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';
  import { whileHeld } from './flow-errors';
  import { checkForm, type FormProblem, linesOf, problemText, storageProblem, SUGGESTED_MEDIA, SUGGESTED_RELAYS, textOf } from './storage-form';

  // The managing guardian's storage change (spec 05 §1, 01 §4 "Turning on sync"): mode 2 with the relays and media servers the family chooses, or back to this device only.
  // The form only checks the addresses; the confirmation (with the media warning) and everything after it belong to the registered flow (app/storage-mode.ts).
  let { storage }: { storage: StorageView } = $props();

  let open = $state(false);
  let cancelled = $state(false);
  let relays = $state('');
  let media = $state('');
  let busy = $state(false);
  let problem = $state<FormProblem | null>(null);
  const shown = $derived(whileHeld(problem, shell.finishingRestore));
  const pending = $derived(familyHost.storage !== null);
  const on = $derived(storage.mode === 2);

  function edit(): void {
    relays = textOf(on ? storage.relays.map((r) => r.address) : SUGGESTED_RELAYS);
    media = textOf(on ? storage.media.map((r) => r.address) : SUGGESTED_MEDIA);
    problem = null;
    cancelled = false;
    open = true;
  }

  async function begin(input: Parameters<typeof familyHost.changeStorage>[0]): Promise<void> {
    if (busy) return;
    busy = true;
    problem = null;
    try {
      const r = await familyHost.changeStorage(input);
      if (r.ok) open = false;
      else problem = storageProblem(r.reason, 'value' in r ? r.value : undefined);
    } catch { problem = storageProblem('failed'); }
    finally { busy = false; }
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    const form = checkForm(browserEndpointCodec, relays, media);
    if (form.problem) problem = form.problem;
    else void begin(form.input);
  }

  async function cancelPending(): Promise<void> {
    try { if (!(await familyHost.cancelStorageChange())) problem = { id: 'family.begin.generic' }; }
    catch { problem = storageProblem('failed'); }
  }
</script>

<section aria-labelledby="storage-form-h">
  <h2 id="storage-form-h">{t('storage.form.heading')}</h2>
  {#if pending}
    <div class="pending" role="status">
      <p>{t('storage.form.pending')}</p>
      <FlowStatus id={STORAGE_MODE_FLOW} />
      {#if familyHost.storage?.record === null}
        <button type="button" disabled={shell.editsHeld} onclick={() => void cancelPending()}>{t('common.cancel')}</button>
      {/if}
    </div>
  {:else if open}
    <form onsubmit={save} class="storage-editor">
      <div class="field">
        <label for="storage-relays">{t('storage.form.relays')}</label>
        <p class="help" id="storage-relays-help">{t('storage.form.relaysHelp')}</p>
        <textarea id="storage-relays" use:focusOnMount bind:value={relays} rows="5" spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="storage-relays-help"></textarea>
      </div>
      <div class="field">
        <label for="storage-media">{t('storage.form.media')}</label>
        <p class="help" id="storage-media-help">{t('storage.form.mediaHelp')}</p>
        <textarea id="storage-media" bind:value={media} rows="3" spellcheck="false" autocapitalize="off" autocomplete="off" aria-describedby="storage-media-help"></textarea>
      </div>
      {#if !on && linesOf(relays).length > 0}<p class="help">{t(personal('storage.form.suggested', 'solo.storage.form.suggested'))}</p>{/if}
      <div class="actions">
        <button type="submit" class="primary" disabled={busy || shell.editsHeld}>{t('storage.form.review')}</button>
        <button type="button" disabled={busy} onclick={() => { cancelled = true; open = false; }}>{t('common.cancel')}</button>
      </div>
    </form>
  {:else if storage.mode === 3}
    <p class="help">{t(personal('storage.form.unsupported', 'solo.storage.form.unsupported'))}</p>
  {:else}
    <div class="actions">
      <button type="button" class="primary" use:focusWhen={cancelled} disabled={shell.editsHeld} onclick={edit}>{on ? t('storage.form.change') : t('storage.form.turnOn')}</button>
      {#if on}<button type="button" disabled={shell.editsHeld || busy} onclick={() => void begin({ mode: 1 })}>{t('storage.form.turnOff')}</button>{/if}
    </div>
  {/if}
  {#if shown}<p class="problem" role="alert">{problemText(shown)}</p>{/if}
</section>

<style>
  .storage-editor, .pending { width: 100%; }
  textarea { width: 100%; max-width: 100%; font-family: var(--mono, monospace); }
</style>
