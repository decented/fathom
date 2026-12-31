<script lang="ts">
  import { t } from '../t';
  import { focusOnMount } from '../setup/focus';
  let { ready, choose }: { ready: boolean; choose: () => void } = $props();
</script>

<svelte:head><title>{t('profile.passDevice')}</title></svelte:head>

<main class="cover">
  <div>
    {#if ready}
      <h1 tabindex="-1" use:focusOnMount>{t('profile.passDevice')}</h1>
      <button type="button" class="primary" onclick={choose}>{t('profile.chooseAfter')}</button>
    {:else}
      <p role="status">{t('common.loading')}</p>
    {/if}
  </div>
</main>

<style>
  .cover {
    min-height: 100dvh; display: grid; place-items: center; padding: 1.25rem;
    color: var(--paper-ink); background: var(--paper); text-align: center;
  }
  h1 { font: 800 clamp(2rem, 8vw, 4rem)/1.05 var(--display); margin-bottom: 1rem; }
  h1:focus { outline: none; }
</style>
