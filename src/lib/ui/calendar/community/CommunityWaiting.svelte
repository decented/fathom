<script lang="ts">
  import type { Follow } from '../../../app/communities';
  import { shell } from '../../shell/shell.svelte';
  import { t, type MessageId } from '../../t';
  import type { CommunityHost } from './host.svelte';
  import type { ShareFailure } from './share-run';
  import type { WaitingItem } from './share';

  // "Waiting for you" (spec 09 §13, C.4): in check-first mode, new events and changes to shared ones wait here for the guardian. Share with the children (or Update the children's copy) does it;
  // Skip keeps it from being offered again until its content changes; a change to a copy the guardian edited is reviewed on that copy's page, as for any copy.
  let { host, follow, href }: { host: CommunityHost; follow: Follow; href: (owner: string, event: string) => string } = $props();
  const items = $derived(host.plans[follow.id]?.waiting ?? []);
  let busy = $state<string | null>(null);
  let problem = $state<MessageId | null>(null);
  const label: Record<WaitingItem['kind'], MessageId> = { new: 'community.share.item.new', update: 'community.share.item.update', review: 'community.share.item.review' };
  const action: Record<Exclude<WaitingItem['kind'], 'review'>, MessageId> = { new: 'community.share.action.new', update: 'community.share.action.update' };
  const why = (reason: ShareFailure): MessageId => reason === 'held' ? 'community.share.problem.held' : reason === 'no-audience' ? 'community.share.problem.audience' : reason === 'no-room' ? 'community.share.capped' : 'community.share.problem.refused';

  async function share(item: WaitingItem): Promise<void> {
    if (busy) return;
    busy = item.address; problem = null;
    try { const failure = await host.shareItem(follow.id, item); if (failure) problem = why(failure); } finally { busy = null; }
  }
  async function skip(item: WaitingItem): Promise<void> {
    if (busy) return;
    busy = item.address; problem = null;
    try { await host.skipItem(follow.id, item); } catch { problem = 'community.saveFailed'; } finally { busy = null; }
  }
</script>

{#if items.length > 0}
  <section class="waiting" aria-labelledby={`waiting-${follow.id}`}>
    <h3 id={`waiting-${follow.id}`}>{t('community.share.waitingHeading')}</h3>
    <ul class="plain">
      {#each items as item (item.address)}
        <li>
          <span class="row-name"><bdi>{t(label[item.kind], { title: item.title })}</bdi></span>
          <div class="row-actions">
            {#if item.kind === 'review' && item.copy}<a class="button" href={href(item.copy.owner, item.copy.event)}>{t('community.changed.review')}</a>
            {:else if item.kind !== 'review'}<button type="button" class="primary" disabled={busy !== null || shell.editsHeld} onclick={() => void share(item)}>{t(action[item.kind])}</button>{/if}
            <button type="button" disabled={busy !== null} onclick={() => void skip(item)}>{t('community.share.skip')}</button>
          </div>
        </li>
      {/each}
    </ul>
    <div aria-live="polite">{#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}</div>
  </section>
{/if}

<style>
  .waiting { margin-block: .75rem; }
  .waiting h3 { margin: 0 0 .4rem; font-size: 1rem; }
  li { margin-block: .5rem; }
  .button { display:inline-flex; align-items:center; justify-content:center; min-height:var(--target); padding:.5rem .8rem; border:1px solid var(--border); border-radius:var(--radius); text-decoration:none; color:var(--text); }
</style>
