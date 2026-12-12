<script lang="ts">
  import { t } from '../t';
  import { openWithSignetHref } from './signet-link';

  // "Open with Signet", the same-phone link (spec 01 §2, 14 §10, 17 S16). On Android only: the link carries the pairing secret in a query string to an address My Signet registers as an
  // App Link, and when the App Link does not resolve that address is a web server of someone else's. Everywhere else the person scans the QR. Compared inline against the pinned target, so
  // the other builds fold this away, and `mysignet.app` is in no web or desktop build (`npm run test:signer-relays-build`). `lead`: the sentence before the button.
  let { uri, lead = false }: { uri: string; lead?: boolean } = $props();
</script>

{#if import.meta.env.VITE_FATHOM_TARGET === 'android'}
  {#if lead}
    <p>
      {t('setup.signin.sameDevice')}
      <a class="button primary" href={openWithSignetHref(uri)} target="_blank" rel="noopener">{t('setup.signin.open')}</a>
    </p>
  {:else}
    <a class="button primary" href={openWithSignetHref(uri)} target="_blank" rel="noopener">{t('setup.signin.open')}</a>
  {/if}
{/if}

<style>
  /* The same look the link had where each screen drew it (the setup pages' `.button` rule, and the pairing dialog's own). */
  a.button {
    display: inline-flex;
    align-items: center;
    text-decoration: none;
  }
</style>
