<script lang="ts">
  import type { Snapshot } from '../../core';
  import { t } from '../t';
  import { unreadEntries } from './unread-entries';

  // Spec 04 §5: what this device wrote under a key that gave way, which nobody else in the family can read. Which entries, each a way to it.
  let { snapshot }: { snapshot: Snapshot } = $props();
  const found = $derived(unreadEntries(snapshot)), count = $derived(found.entries.length);
</script>

{#if count > 0 || found.lost > 0}
  <section aria-labelledby="sp-apart">
    <h2 id="sp-apart">{t('sync.panel.apartTitle')}</h2>
    {#if count > 0}
      <p>{count === 1 ? t('sync.panel.apartOne') : t('sync.panel.apartMany', { count })}</p>
      <ul>
        {#each found.entries as entry (`${entry.type}|${entry.item}`)}
          <li>{#if entry.href}<a href={entry.href}>{entry.title || t('entry.untitled')}</a>{:else}{entry.title || t('entry.untitled')}{/if}</li>
        {/each}
      </ul>
      <p class="help">{t('sync.panel.apartHelp')}</p>
    {/if}
    {#if found.lost > 0}<p>{found.lost === 1 ? t('sync.panel.apartLostOne') : t('sync.panel.apartLostMany', { count: found.lost })}</p>{/if}
  </section>
{/if}

<style>
  a { display: inline-flex; align-items: center; min-height: var(--target); overflow-wrap: anywhere; }
</style>
