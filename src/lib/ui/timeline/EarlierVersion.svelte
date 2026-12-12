<script lang="ts">
  import type { EntryForm } from '$lib/views';

  // What one earlier version of an entry said (spec 10 §1): its title, its text, and for a guided entry the questions and answers (spec 07 §4).
  let { form }: { form: EntryForm } = $props();
</script>

{#if form.title}<p class="vtitle">{form.title}</p>{/if}
{#if form.text}<p class="vtext">{form.text}</p>{/if}
{#each form.turns as turn}
  {#if turn.text !== ''}<p class="vtext turn {turn.from}">{turn.text}</p>{/if}
{/each}
{#if form.summary}<p class="vtext summary">{form.summary}</p>{/if}

<style>
  .vtitle {
    margin: 0.25rem 0 0;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .vtext {
    margin: 0.25rem 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .turn.fathom,
  .turn.ai,
  .summary {
    color: var(--text-muted);
  }
</style>
