<script lang="ts">
  import ReloadButton from '../shell/ReloadButton.svelte';
  import { t } from '../t';

  // A newer tab upgraded Fathom's databases under this one (spec 14 §7; M2 final review F1). This tab has saved its drafts and closed its connections,
  // so it can do nothing more: it asks to be reloaded instead of failing on the person's next save.
</script>

<main class="boot">
  <h1>{t('boot.updated.title')}</h1>
  <p role="alert">{t('boot.updated.body')}</p>
  <ReloadButton update={true} />
</main>

<style>
  .boot {
    max-width: 30rem;
    margin: 0 auto;
    padding: 3rem 1rem;
  }
</style>
