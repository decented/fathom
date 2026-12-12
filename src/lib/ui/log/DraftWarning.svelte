<script lang="ts">
  import { t } from '../t';

  let { disabled, retry }: { disabled: boolean; retry: () => Promise<void> } = $props();
  let retrying = $state(false);

  async function tryAgain(): Promise<void> {
    if (retrying || disabled) return;
    retrying = true;
    try { await retry(); }
    finally { retrying = false; }
  }
</script>

<div class="draft-warning">
  <p role="alert">{t('drafts.writeFailed')}</p>
  <button type="button" disabled={disabled || retrying} onclick={() => void tryAgain()}>{t('drafts.retryWrite')}</button>
</div>

<style>
  .draft-warning {
    padding: 0.75rem 1rem;
    margin-block: 1rem;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-radius: var(--radius);
    max-width: 44rem;
  }
  p { margin: 0 0 0.75rem; }
  button { color: var(--text); max-width: 100%; overflow-wrap: anywhere; }
</style>
