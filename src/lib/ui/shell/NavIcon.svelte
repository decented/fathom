<script lang="ts">
  let { href }: { href: string } = $props();
</script>

<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  {#if href === '/'}
    <path d="M3 18h18M7 18v3m5-3v3m5-3v3M12 15V4l6 3-6 3" />
  {:else if href === '/log'}
    <rect x="5" y="3" width="14" height="18" rx="2.5" />
    <path d="M9 8h6M9 12h6M9 16h3" />
  {:else if href === '/plan'}
    <path d="M6 21V4m0 1h12l-3 4 3 4H6" />
  {:else if href === '/calendar'}
    <rect x="4" y="5" width="16" height="15" rx="2.5" />
    <path d="M4 10h16M8 3v4m8-4v4" />
  {:else if href === '/timeline'}
    <path d="M6 4v16m4-14h8m-8 6h5m-5 6h8" />
    <circle cx="6" cy="6" r="1.4" /><circle cx="6" cy="12" r="1.4" /><circle cx="6" cy="18" r="1.4" />
  {:else}
    <path d="M3 6h4m6 0h8M3 17h10m6 0h2" />
    <circle cx="10" cy="6" r="3" /><circle cx="16" cy="17" r="3" />
  {/if}
</svg>

<style>
  svg { width: 1.4rem; height: 1.4rem; flex: none; fill: none; stroke: currentColor; stroke-width: 2.3; stroke-linecap: round; stroke-linejoin: round; }
</style>
