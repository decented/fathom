<script lang="ts">
  import OpenWithSignet from '../setup/OpenWithSignet.svelte';
  import { t } from '../t';
  import QrCode from '../setup/QrCode.svelte';

  // The child-persona pairing (spec 01 §5 step 2, 02 §3): the guardian-link session is paired the way sign-in is, with a QR for another device and "Open with
  // Signet" for the same phone, reusing sign-in's code component. Escape puts the code away (Settings offers it again); only Cancel gives up adding the child.
  let { uri, name, oncancel, onhide, cancelLabel }: { uri: string; name: string; oncancel: () => void; onhide: () => void; cancelLabel?: string } = $props();

  let dialog = $state<HTMLDialogElement>();

  $effect(() => {
    if (dialog && !dialog.open) dialog.showModal();
  });
</script>

<dialog bind:this={dialog} class="pair" aria-labelledby="pair-title" aria-describedby="pair-body" onclose={onhide}>
  <h2 id="pair-title">{t('family.pair.title', { name })}</h2>
  <div id="pair-body">
    <p>{t('family.pair.intro', { name })}</p>
    <QrCode value={uri} describedby="pair-scan" />
    <p id="pair-scan">{t('setup.signin.scan')}</p>
    <OpenWithSignet {uri} lead />
    <p role="status">{t('family.pair.waiting')}</p>
  </div>
  <div class="actions">
    <button type="button" onclick={() => dialog?.close()}>{t('family.pair.hide')}</button>
    <button type="button" onclick={oncancel}>{cancelLabel ?? t('family.pair.cancel', { name })}</button>
  </div>
</dialog>

<style>
  .pair {
    max-width: min(26rem, calc(100vw - 2rem));
    padding: 1.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
  }
  .pair::backdrop {
    background: rgb(0 0 0 / 0.5);
  }
  h2 {
    margin: 0 0 0.75rem;
    font-size: 1.25rem;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    justify-content: flex-end;
  }
</style>
