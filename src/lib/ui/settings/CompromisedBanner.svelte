<script lang="ts">
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { compromisedShares } from './share-screen';

  // The banner for shared calendars that need new codes (spec 09 B.6), drawn by the signed-in frame, loaded after the first screen like the cuts banner. It points at Settings, Calendars,
  // which asks. It is driven by the snapshot, so it shows after a reload and when another device's removal marked the share.
  const live = liveSnapshot();
  const needed = $derived(live.value && shell.snap.profile ? compromisedShares(live.value, shell.snap.profile.person).length > 0 : false);
</script>

{#if needed}
  <div class="banner" role="status">{t('calendar.share.banner')} <a href="/settings/calendars">{t('calendar.share.bannerLink')}</a></div>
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
