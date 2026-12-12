<script lang="ts">
  import { t } from '../../t';
  import type { CommunityHost } from './host.svelte';
  import { timeLabel } from './labels';

  // The community layers of the Calendar screen (spec 09 §13): one switch for each followed calendar, Refresh, and plainly what is stale or left out. Switching a layer off ends
  // its read; the relays it names are asked only while it is on.
  let { host }: { host: CommunityHost } = $props();
  let problem = $state(false);
  const busy = $derived(host.reading.size > 0);
  // Refresh says how it ended when a read failed: the layer's own line only repeats "Last updated", which may be exactly what it said before. Said once the reads have ended.
  let refreshed = $state(false);
  const failing = $derived(host.follows.filter((f) => (f.on || f.share) && f.failed));
  async function refresh(): Promise<void> {
    refreshed = false;
    try { await host.refresh(); } finally { refreshed = true; }
  }
  // Check-first mode (C.4): what waits for the guardian, counted for each calendar shared with children; the list itself is in Settings, Community calendars.
  // A private follow with no key for its code (B1-M1) asks for the code again instead of saying when it was last updated: nothing it holds can be opened.
  const noKey = (id: string): boolean => host.views[id]?.private?.noKey === true;
  const waiting = $derived(host.follows.map((f) => ({ follow: f, count: host.plans[f.id]?.waiting.length ?? 0 })).filter((w) => w.count > 0));
  async function toggle(id: string, on: boolean): Promise<void> {
    problem = false;
    refreshed = false;
    try { await host.setOn(id, on); } catch { problem = true; }
  }
</script>

<section class="layers" aria-labelledby="community-layers">
  <h2 id="community-layers">{t('community.layers')}</h2>
  {#each host.follows as follow (follow.id)}
    <div class="layer">
      <label><input type="checkbox" checked={follow.on} onchange={(e) => void toggle(follow.id, e.currentTarget.checked)} />{t('community.show', { title: follow.title })}</label>
      <div aria-live="polite">
        {#if host.reading.has(follow.id)}<p class="meta">{t('community.reading', { title: follow.title })}</p>
        {:else if follow.on && noKey(follow.id)}<p class="meta">{t('community.private.noKey')}</p>
        {:else if follow.on && follow.failed}<p class="meta">{follow.readAt === null ? t('community.neverUpdated') : t('community.updated', { time: timeLabel(follow.readAt) })}</p>{/if}
        {#if follow.type === 'private' && follow.on}
          {#if follow.stopped || host.views[follow.id]?.private?.stopped}<p class="meta">{t('community.private.stopped')}</p>
          {:else if follow.seenN || host.views[follow.id]?.private?.newCode}<p class="meta">{t('community.private.newCode')}</p>{/if}
        {/if}
      </div>
    </div>
  {/each}
  {#if host.unreadable > 0}<p class="meta">{host.unreadable === 1 ? t('community.private.unreadable.one') : t('community.private.unreadable.many', { count: String(host.unreadable) })}</p>{/if}
  {#each waiting as item (item.follow.id)}
    <p class="meta"><a href="/settings/communities">{item.count === 1 ? t('community.share.count.one', { title: item.follow.title }) : t('community.share.count.many', { count: String(item.count), title: item.follow.title })}</a></p>
  {/each}
  {#if host.leftOut > 0}<p class="meta">{host.leftOut === 1 ? t('community.leftOut.one') : t('community.leftOut.many', { count: String(host.leftOut) })}</p>{/if}
  <div aria-live="polite">
    {#if refreshed && !busy}{#each failing as follow (follow.id)}<p class="meta">{t('community.readFailed', { title: follow.title })}</p>{/each}{/if}
  </div>
  {#if problem}<p role="alert">{t('community.saveFailed')}</p>{/if}
  <div class="actions">
    {#if host.follows.some((f) => f.on || f.share)}<button type="button" disabled={busy} onclick={() => void refresh()}>{t('community.refresh')}</button>{/if}
    <a class="button" href="/settings/communities">{t('community.manage')}</a>
  </div>
</section>

<style>
  .layers { border:1px solid var(--border); border-radius:var(--radius); padding:.75rem; margin-block:1rem; }
  .layers h2 { margin:0 0 .5rem; font-size:1rem; }
  .layer label { display:flex; align-items:center; gap:.4rem; min-height:var(--target); overflow-wrap:anywhere; }
  .meta { margin:.25rem 0; color:var(--text-muted); font-size:.9rem; }
  .actions { display:flex; flex-wrap:wrap; gap:.6rem; margin-top:.5rem; }
  .button { display:inline-flex; align-items:center; justify-content:center; min-height:var(--target); padding:.5rem .8rem; border:1px solid var(--border); border-radius:var(--radius); text-decoration:none; color:var(--text); }
</style>
