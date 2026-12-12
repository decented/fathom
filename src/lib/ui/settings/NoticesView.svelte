<script lang="ts">
  import { focusOnMount } from '../setup/focus';
  import { t } from '../t';
  import { NOTICES_URL, readPackageFile } from './notices';

  // The full third-party notices and licence text that come with this package (spec 14 §10; 16 §27 "Notices"): Fathom's own licence, then every package it ships. It is its own page and is loaded only when opened,
  // so About's list does not carry the text. The file is read from the app's own files; it is absent from a development server, and then the page says so.
  let text = $state<string | null | undefined>(undefined);
  $effect(() => {
    let alive = true;
    void readPackageFile(NOTICES_URL).then((value) => { if (alive) text = value; });
    return () => { alive = false; };
  });
</script>

<svelte:head>
  <title>{t('about.notices.title')}</title>
</svelte:head>

<a class="back" href="/settings/about">{t('about.notices.back')}</a>
<h1 tabindex="-1" use:focusOnMount>{t('about.notices.title')}</h1>
{#if text === undefined}
  <p role="status">{t('about.notices.loading')}</p>
{:else if text === null}
  <p role="alert">{t('about.notices.unavailable')}</p>
{:else}
  <pre dir="ltr">{text}</pre>
{/if}

<style>
  pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: .85rem; }
</style>
