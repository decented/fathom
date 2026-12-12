<script lang="ts">
  import { t } from '../t';

  // The named calendars of the Calendar screen (spec 09 §14): one switch each, shown by default. Hiding is a view only, kept on this device; reminders and export still
  // see every event. The family calendar is not a layer: it is every event that is in no named calendar, and stays.
  let { calendars, hidden, manage, ontoggle }: { calendars: readonly { id: string; name: string }[]; hidden: ReadonlySet<string>; manage: boolean; ontoggle: (id: string, shown: boolean) => void } = $props();
</script>

<section class="layers" aria-labelledby="named-layers">
  <h2 id="named-layers">{t('calendar.named.layers')}</h2>
  {#each calendars as calendar (calendar.id)}
    <div class="layer"><label><input type="checkbox" checked={!hidden.has(calendar.id)} onchange={(e) => ontoggle(calendar.id, e.currentTarget.checked)} />{t('calendar.named.show', { name: calendar.name })}</label></div>
  {/each}
  {#if manage}<div class="actions"><a class="button" href="/settings/calendars">{t('calendar.named.manage')}</a></div>{/if}
</section>

<style>
  .layers { border:1px solid var(--border); border-radius:var(--radius); padding:.75rem; margin-block:1rem; }
  .layers h2 { margin:0 0 .5rem; font-size:1rem; }
  .layer label { display:flex; align-items:center; gap:.4rem; min-height:var(--target); overflow-wrap:anywhere; }
  .actions { margin-top:.5rem; }
  .button { display:inline-flex; align-items:center; justify-content:center; min-height:var(--target); padding:.5rem .8rem; border:1px solid var(--border); border-radius:var(--radius); text-decoration:none; color:var(--text); }
</style>
