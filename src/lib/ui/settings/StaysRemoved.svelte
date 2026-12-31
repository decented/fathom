<script lang="ts">
  import type { StaysRemovedList } from '../../app/confirm';
  import type { KidsNamed } from '../../app/restore-wait';
  import { getLocale } from '../../paraglide/runtime.js';
  import { npubShort } from '../../views';
  import { t } from '../t';

  // The devices that stay removed when the one that had removed them goes (spec 02 §4), named so that one that is still the person's can be added again; and, where the device a recovery replaces had been
  // removed itself, how much of what was written on it stays hidden. `added`: the person's devices that the family hasn't confirmed or nothing binds here, which a recovery removes too (spec 02 §2), and how many `more` there are.
  // `kids`: the children's devices that go with the old one: the profiles that lived on it, or devices the family hasn't confirmed. `kidsUnread`: what was written on those isn't asked for on any relay (05 §6). `lost`:
  // items of the devices that go that can't be kept.
  let { stay = [], hidden = 0, added = [], more = 0, kids, lost = 0, kidsUnread = false }: { stay?: StaysRemovedList; hidden?: number; added?: StaysRemovedList; more?: number; kids?: KidsNamed; lost?: number; kidsUnread?: boolean } = $props();
  const names = $derived(new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(new Set(kids?.named.map((d) => d.child ?? ''))));
</script>

{#snippet named(list: StaysRemovedList)}
  <ul class="plain">{#each list as d (d.device)}<li>{d.child === undefined ? '' : `${d.child}: `}{d.name === '' ? t('devices.unnamed') : d.name} <code dir="ltr">{npubShort(d.device)}</code></li>{/each}</ul>
{/snippet}
{#if added.length > 0}
  <p class="warn">{t('devices.confirm.added')}</p>
  {@render named(added)}
{/if}
{#if more > 0}<p class="warn">{t('devices.confirm.addedMore', { count: more })}</p>{/if}
{#if kids?.lived}
  <p class="warn">{t('devices.confirm.kidsLived', { names })}</p>
{:else if kids}
  <p class="warn">{t('devices.confirm.kids')}</p>
  {@render named(kids.named)}
  {#if kids.more.length > 0}<p class="warn">{t('devices.confirm.kidsMore', { count: kids.more.length })}</p>{/if}
  {#if kidsUnread}<p class="warn">{t('devices.confirm.kidsUnread')}</p>{/if}
{/if}
{#if lost > 0}<p class="warn">{t('devices.confirm.lost', { count: lost })}</p>{/if}
{#if stay.length > 0}
  <p class="warn">{t('devices.confirm.stay')}</p>
  {@render named(stay)}
{/if}
{#if hidden > 0}<p class="warn">{t('devices.confirm.hidden', { count: hidden })}</p>{/if}
