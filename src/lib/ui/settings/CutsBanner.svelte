<script lang="ts">
  import { familyHost } from './family-host.svelte';
  import { t } from '../t';

  // The banner for old child devices a recovery left (spec 02 §2), and the line about a child's phone that a restore removed and that doesn't learn of it, drawn by the signed-in frame. It lives beside the family host so the host's code is loaded after the first screen.
</script>

{#each familyHost.toTell as d (d.device)}
  <div class="banner" role="status">{d.label === '' ? t('devices.tellChildUnnamed', { name: d.name }) : t('devices.tellChild', { name: d.name, device: d.label })} <button type="button" onclick={() => void familyHost.toldChild(d.device)}>{t('devices.tellChildSeen')}</button></div>
{/each}
{#if familyHost.cuts.length > 0}
  <div class="banner" role="status">{t('devices.cut.banner')} <a href="/settings/devices">{t('devices.cut.bannerLink')}</a></div>
{/if}

<style>
  /* The same rule as the frame's other banners (shell/AppFrame.svelte `.banner`); Svelte scopes each component's styles, so it is repeated here. */
  .banner {
    grid-area: banner;
    padding: 0.75rem 1rem;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-bottom: 1px solid var(--border);
  }
</style>
