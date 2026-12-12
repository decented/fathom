<script lang="ts">
  import { entryDetail } from '../../../views';
  import type { Snapshot } from '../../../core';
  import { currentTier } from '../../log/requests';
  import { t } from '../../t';
  let { snap, viewer, owner, eventId }: { snap: Snapshot; viewer: string; owner: string; eventId: string } = $props();
  // Entry event links carry only the item id. Suppress ambiguous links across different vaults.
  const links = $derived.by(() => {
    const matches = [];
    for (const item of snap.model.items.values()) {
      if (
        item.type === 'cal.event' &&
        item.item === eventId &&
        item.vaultOwner !== owner &&
        !item.result.state?.tombstoned
      )
        return [];
      if (item.type !== 'entry' || item.vaultOwner !== viewer) continue;
      const ids = item.result.state?.fields.event_ids;
      if (!Array.isArray(ids) || !ids.includes(eventId) || currentTier(snap, viewer, item.item) !== 'private') continue;
      const entry = entryDetail(snap, viewer, item.item, viewer);
      if (entry) matches.push(entry);
    }
    return matches;
  });
</script>
{#if links.length}
  <section><h2>{t('capture.linked')}</h2><ul>{#each links as entry (entry.id)}<li><a href={`/log/${entry.id}?owner=${viewer}`}>{entry.title || t('capture.original')}</a></li>{/each}</ul></section>
{/if}
