<script lang="ts">
  import { t } from '../t';

  // A confirmation (spec 07 §6 delete; §2 cancel with a confirm): a modal dialog, so focus stays in it and Escape cancels.
  // The confirm button is the destructive one and is not focused first: the safe answer is. A question with a third answer gives it as `other`, which is then the destructive one.
  let { message, note, title, cancelLabel, confirmLabel, busy = false, other, onconfirm, oncancel }: { message: string; note?: string; title?: string; cancelLabel?: string; confirmLabel: string; busy?: boolean; other?: { label: string; onpress: () => void }; onconfirm: () => void; oncancel: () => void } = $props();

  let dialog = $state<HTMLDialogElement>();
  let cancelButton = $state<HTMLButtonElement>();

  $effect(() => {
    if (dialog && !dialog.open) {
      dialog.showModal();
      cancelButton?.focus();
    }
  });
</script>

<dialog bind:this={dialog} aria-labelledby={title ? 'confirm-title' : 'confirm-message'} aria-describedby={title ? 'confirm-message' : undefined} onclose={oncancel}>
  {#if title}<h2 id="confirm-title">{title}</h2>{/if}
  <p id="confirm-message">{message}{#if note}{' '}{note}{/if}</p>
  <div class="actions">
    <button type="button" bind:this={cancelButton} onclick={() => dialog?.close()}>{cancelLabel ?? t('common.cancel')}</button>
    {#if other}<button type="button" class="danger" disabled={busy} onclick={other.onpress}>{other.label}</button>{/if}
    <button type="button" class:danger={!title} class:primary={!!title} disabled={busy} onclick={onconfirm}>{confirmLabel}</button>
  </div>
</dialog>

<style>
  dialog {
    /* A modal sits above both bars. Reserve room for its focus ring, not the page navigation. */
    --bar-top: 0px;
    --bar-bottom: 0px;
    max-width: min(28rem, 100vw - 24px);
    max-height: calc(100% - 24px);
    padding: min(1.25rem, 4vmin);
    overflow-wrap: anywhere;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
  }
  dialog::backdrop {
    background: rgb(0 0 0 / 0.5);
  }
  dialog h2 {
    margin: 0 0 min(0.5em, 12px);
  }
  p {
    margin: 0 0 min(1rem, 16px);
  }
  dialog .actions {
    display: flex;
    margin: 0;
    gap: min(0.75rem, 12px);
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  .actions button {
    max-width: 100%;
    padding-inline: min(1rem, 16px);
  }
  /* More specific than `.settings button.danger` (outlined, red text), which reaches this dialog's button inside Settings and made its label red on red. */
  .actions button.danger {
    background: var(--danger);
    border-color: var(--danger);
    color: var(--bg);
    font-weight: 600;
  }
</style>
