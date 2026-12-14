<script lang="ts">
  import { deviceClock } from '../plan/browser';
  import { dayDone } from '../../views/day-plan';
  import { t } from '../t';
  import type { EntryEditor } from './editor.svelte';
  import { liveSnapshot } from './live.svelte';

  // What the day held, beside a new piece of writing about today (spec 07 §3, 08 §8). Only the person puts it into the text; what was not done is
  // "also planned", never missed.
  let { editor }: { editor: EntryEditor } = $props();
  const live = liveSnapshot();
  const day = $derived(live.value ? dayDone(live.value, editor.owner, deviceClock(), editor.owner) : { done: [], planned: [] });
  let used = $state(false);

  function use(): void {
    const part = (title: string, items: string[]): string[] => (items.length === 0 ? [] : [[title, ...items.map((x) => `- ${x}`)].join('\n')]);
    editor.text = [editor.text.trimEnd(), ...part(t('day.recapDone'), day.done), ...part(t('day.recapPlanned'), day.planned)].filter((x) => x !== '').join('\n\n') + '\n\n';
    used = true;
    const text = document.getElementById('entry-text') as HTMLTextAreaElement | null;
    queueMicrotask(() => {
      text?.focus();
      text?.setSelectionRange(text.value.length, text.value.length);
    });
  }
</script>

{#if !used && (day.done.length > 0 || day.planned.length > 0)}
  <aside class="recap" aria-labelledby="recap-h">
    <h2 id="recap-h">{t('day.recapTitle')}</h2>
    {#if day.done.length > 0}<h3>{t('day.recapDone')}</h3><ul>{#each day.done as x (x)}<li>{x}</li>{/each}</ul>{/if}
    {#if day.planned.length > 0}<h3>{t('day.recapPlanned')}</h3><ul>{#each day.planned as x (x)}<li>{x}</li>{/each}</ul>{/if}
    <button type="button" onclick={use}>{t('day.recapUse')}</button>
  </aside>
{/if}

<style>
  .recap { margin-bottom: var(--gap); padding: .75rem 1rem; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); color: var(--text); overflow-wrap: anywhere; }
  h2 { margin: 0; font-size: 1.1rem; }
  h3 { margin: .5rem 0 0; font-size: 1rem; }
  ul { margin: 0 0 .5rem; padding-inline-start: 1.25rem; }
</style>
