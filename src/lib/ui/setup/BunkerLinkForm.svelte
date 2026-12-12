<script lang="ts">
  import { SIGNER_RELAYS } from '../../app/signer-relays';
  import { t } from '../t';
  import { checkBunkerLink } from './bunker';

  // The pasted bunker link under Advanced (spec 01 §2): the same form for a first sign-in and for pairing again. A link on a relay Fathom may not connect to is refused here, with which ones it may use.
  let { onlink }: { onlink: (link: string) => void } = $props();

  let bunker = $state('');
  let bunkerInvalid = $state(false);
  /** Set when the pasted link names a relay Fathom may not connect to (14 §2): the message says which, and which ones it may use. */
  let bunkerProblem = $state<{ relay: string } | null>(null);

  function connectBunker(event: SubmitEvent): void {
    event.preventDefault();
    const link = bunker.trim();
    const check = checkBunkerLink(link, SIGNER_RELAYS);
    bunkerInvalid = !check.ok;
    bunkerProblem = !check.ok && check.reason === 'relay' ? { relay: check.relay } : null;
    if (check.ok) onlink(link);
  }
</script>

<details>
  <summary>{t('setup.signin.advanced')}</summary>
  <form onsubmit={connectBunker}>
    <div class="field">
      <label for="bunker-link">{t('setup.signin.bunker.label')}</label>
      <input
        id="bunker-link"
        type="text"
        bind:value={bunker}
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        aria-invalid={bunkerInvalid ? 'true' : undefined}
        aria-describedby={bunkerInvalid ? 'bunker-help bunker-error' : 'bunker-help'}
      />
      <p id="bunker-help" class="help">{t('setup.signin.bunker.help')}</p>
      {#if bunkerInvalid}
        <p id="bunker-error" class="problem" role="alert">
          {#if bunkerProblem}{t('setup.signin.bunker.relay', { relay: bunkerProblem.relay === '' ? t('setup.signin.bunker.noRelay') : bunkerProblem.relay, allowed: SIGNER_RELAYS.join(', ') })}{:else}{t('setup.signin.bunker.invalid')}{/if}
        </p>
      {/if}
    </div>
    <div class="actions">
      <button type="submit">{t('setup.signin.bunker.connect')}</button>
    </div>
  </form>
</details>
