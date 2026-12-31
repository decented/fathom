<script lang="ts">
  import PartFailed from '$lib/ui/shell/PartFailed.svelte';
  import { page } from '$app/state';
  import TimelineScreen from '$lib/ui/timeline/TimelineScreen.svelte';
  import { t } from '$lib/ui/t';

  // The timeline (spec 10 §1, 15 §1): the viewed person's record over time. `?portfolio=` opens a portfolio screen (spec 10 §3) and `?proof` the evidence file
  // screen (10 §4; `?proof=<portfolio id>` starts it from that portfolio's selection, 10 §3): queries here rather than routes of their own, so the route table in the first-load JavaScript does not grow; each loads only when asked for.
  const proof = $derived(page.url.searchParams.has('proof'));
</script>

<svelte:head><title>{page.url.searchParams.has('portfolio') ? t('portfolio.pageTitle') : proof ? t('proof.title') : t('timeline.title')}</title></svelte:head>

{#if page.url.searchParams.has('portfolio')}
  {#await import('$lib/ui/timeline/PortfolioRoute.svelte') then route}<route.default />{:catch}<PartFailed />{/await}
{:else if proof}
  {#await import('$lib/ui/proof/ProofExport.svelte')}
    <p role="status">{t('common.loading')}</p>
  {:then screen}
    <screen.default />
  {:catch}
    <PartFailed />
  {/await}
{:else}
  <TimelineScreen />
{/if}
