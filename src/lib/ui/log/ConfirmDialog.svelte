<script lang="ts">
  import { t } from '../t';

  // A confirmation (spec 07 §6 delete; §2 cancel with a confirm): a modal dialog, so focus stays in it and Escape cancels.
  // The confirm button is the destructive one and is not focused first: the safe answer is.
  let { message, note, title, cancelLabel, confirmLabel, busy = false, onconfirm, oncancel }: { message: string; note?: string; title?: string; cancelLabel?: string; confirmLabel: string; busy?: boolean; onconfirm: () => void; oncancel: () => void } = $props();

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
    <button type="button" class:danger={!title} class:primary={!!title} disabled={busy} onclick={onconfirm}>{confirmLabel}</button>
  </div>
</dialog>

<style>
  dialog {
    max-width: min(28rem, calc(100vw - 2rem));
    padding: 1.25rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
  }
  dialog::backdrop {
    background: rgb(0 0 0 / 0.5);
  }
  p {
    overflow-wrap: anywhere;
    margin: 0 0 1rem;
  }
  .actions {
    display: flex;
    gap: 0.75rem;
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  /* More specific than `.settings button.danger` (outlined, red text), which reaches this dialog's button inside Settings and made its label red on red. */
  .actions button.danger {
    background: var(--danger);
    border-color: var(--danger);
    color: var(--bg);
    font-weight: 600;
  }
</style>
