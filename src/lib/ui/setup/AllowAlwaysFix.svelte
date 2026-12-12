<script lang="ts">
  import { t } from '../t';
  import { focusOnMount } from './focus';

  // The "Allow always" fix (spec 01 §2: "explains how to fix it if refused"). Shown by sign-in itself and by the work screen when it resumes a
  // setup that was left before the check passed. `oncancel` is the way out (it removes the setup).
  // Over NIP-55 (`nip55`) there is no setting to go to: My Signet offers "Allow always" on its screen, and only the button here may open that screen (docs/m5-nip55.md).
  let { busy = false, nip55 = false, onretry, oncancel }: { busy?: boolean; nip55?: boolean; onretry: () => void; oncancel?: () => void } = $props();
</script>

<main class="setup-page">
  <h1 tabindex="-1" use:focusOnMount>{t(nip55 ? 'setup.allow.nip55.title' : 'setup.allow.title')}</h1>
  <p role="alert" class="problem">{t(nip55 ? 'setup.allow.nip55.why' : 'setup.allow.why')}</p>
  <ol>
    <li>{t(nip55 ? 'setup.allow.nip55.step1' : 'setup.allow.step1')}</li>
    <li>{t(nip55 ? 'setup.allow.nip55.step2' : 'setup.allow.step2')}</li>
    <li>{t(nip55 ? 'setup.allow.nip55.step3' : 'setup.allow.step3')}</li>
  </ol>
  {#if nip55}<p>{t('setup.allow.nip55.refused')}</p>{:else}<p>{t('setup.heartwood.line')}</p>{/if}
  <div class="actions">
    <button type="button" class="primary" aria-disabled={busy} onclick={() => !busy && onretry()}>{t(nip55 ? 'setup.allow.nip55.open' : 'common.retry')}</button>
    {#if oncancel}
      <button type="button" aria-disabled={busy} onclick={() => !busy && oncancel?.()}>{t('setup.allow.cancel')}</button>
    {/if}
  </div>
</main>
