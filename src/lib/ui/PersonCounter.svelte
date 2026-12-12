<script module lang="ts">
  // Eight petals, sampled around the outside of the counter.
  const flower = Array.from({ length: 96 }, (_, index) => {
    const angle = index * Math.PI / 48;
    const radius = 18.4 + 2.5 * Math.cos(8 * angle);
    const x = (24 + radius * Math.sin(angle)).toFixed(2);
    const y = (24 - radius * Math.cos(angle)).toFixed(2);
    return `${index ? 'L' : 'M'}${x} ${y}`;
  }).join('') + 'Z';
</script>

<script lang="ts">
  let { colour, name }: { colour?: string | null; name?: string } = $props();
</script>

<svg class="counter" data-colour={colour} class:named={name} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
  {#if colour === 'pink'}
    <path d="M24 3.5 41.8 13.75v20.5L24 44.5 6.2 34.25v-20.5Z" />
  {:else if colour === 'teal'}
    <path d="M4.5 39.5V23.5a19.5 19.5 0 0 1 39 0v16a4 4 0 0 1-4 4h-31a4 4 0 0 1-4-4Z" />
  {:else if colour === 'purple'}
    <rect x="9" y="9" width="30" height="30" rx="7.5" transform="rotate(45 24 24)" />
  {:else if colour === 'orange'}
    <path d={flower} />
  {:else if colour === 'green'}
    <path d="M20 7Q24 1 28 7L44 36Q47 43 39 43H9Q1 43 4 36Z" />
  {:else if colour === 'red'}
    <path d="M20 5Q24 2 28 5L42 16Q45 18 44 23L38 40Q37 44 32 44H16Q11 44 10 40L4 23Q3 18 6 16Z" />
  {:else if colour === 'yellow'}
    <rect x="4" y="4" width="40" height="40" rx="8" />
  {:else}
    <circle cx="24" cy="24" r="20.5" />
  {/if}
  {#if name}<text x="24" y="25">{Array.from(name)[0]}</text>{/if}
</svg>

<style>
  .counter {
    display: inline-block;
    flex: none;
    width: 1.25em;
    height: 1.25em;
    vertical-align: middle;
    fill: var(--table, var(--border));
    stroke: currentColor;
    stroke-width: 2;
  }
  .named { width: 2.25rem; height: 2.25rem; }
  text {
    fill: var(--table-ink, var(--text));
    stroke: none;
    font: 800 22px var(--display);
    text-anchor: middle;
    dominant-baseline: central;
  }
</style>
