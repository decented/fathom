<script lang="ts">
  import { goto } from '$app/navigation';
  import { cachedView, changeFor, communityAddress, copyLinkOf, markGone, markSeen, readCommunities, type CommunityView, type CopyLink, type Follow } from '../../../app/communities';
  import { cachedPrivateView, readHeldKeys } from '../../../app/private-calendars';
  import { sessionKeys } from './session-keys';
  import { shell } from '../../shell/shell.svelte';
  import { t } from '../../t';
  import { addressKey } from './rows';

  // On a family event that was copied from a community event (spec 09 §13): what the community did since, judged from what this device already holds, with no network.
  // Only the follow this event was copied from is looked at, and only this event's own entry in it, so an event that was not copied costs a single settings read.
  // "Review the change" opens the capture review against this event; "Keep mine" says the person has seen it. Nothing here changes the family event by itself.
  // `reviewable`: the person can edit this event and it does not repeat (the review changes the whole event).
  let { owner, eventId, reviewable }: { owner: string; eventId: string; reviewable: boolean } = $props();
  const profileId = $derived(shell.snap.profile?.id), role = $derived(shell.snap.profile?.role);
  let held = $state.raw<{ copy: CopyLink; follow: Follow; view: CommunityView | undefined } | null>(null);
  async function load(db: NonNullable<typeof shell.db>, id: string, who: string, event: string): Promise<typeof held> {
    const state = await readCommunities(db, id);
    const copy = copyLinkOf(state, who, event);
    const follow = copy && state.follows.find((f) => f.id === copy.follow);
    if (!copy || !follow) return null;
    // A private calendar's copy (spec 09 B.8) is judged by its plaintext hash, opened with the keys this profile holds.
    if (follow.type === 'private') return { copy, follow, view: await cachedPrivateView(db, id, follow, await readHeldKeys(sessionKeys(id), follow.id), copy.address) };
    return { copy, follow, view: await cachedView(db, id, follow, copy.address) };
  }
  $effect(() => {
    const db = shell.db, id = profileId, kind = role;
    held = null;
    if (!db || !id || !kind || kind === 'child') return;
    let active = true;
    void load(db, id, owner, eventId).then((found) => { if (active) held = found; }).catch(() => {});
    return () => { active = false; };
  });

  const copy = $derived(held?.copy);
  const change = $derived(held ? changeFor(held.copy, held.view) : 'unknown');
  const current = $derived(copy && held ? held.view?.events.find((e) => communityAddress(e) === copy.address) : undefined);
  let failed = $state(false);

  async function keep(): Promise<void> {
    const db = shell.db, id = profileId;
    if (!copy || !db || !id) return;
    failed = false;
    try {
      const now = Math.floor(Date.now() / 1000);
      if (change === 'gone') await markGone(db, id, owner, eventId);
      else if (current) await markSeen(db, id, owner, eventId, current.id, now, current.createdAt);
      held = await load(db, id, owner, eventId);
    } catch { failed = true; }
  }
  function review(): void {
    if (!copy) return;
    void goto('/calendar/new?capture=1', { state: { communityCopy: { follow: copy.follow, event: addressKey(copy.address), owner, item: eventId } } });
  }
</script>

{#if copy && (change === 'changed' || change === 'gone')}
  <aside class="community-change" aria-live="polite">
    {#if held?.follow.type === 'private'}{@const title = held.follow.title || t('community.private.untitled')}
      <p><bdi>{change === 'changed' ? t('community.private.changed', { title }) : t('community.private.gone', { title })}</bdi></p>
    {:else}<p>{change === 'changed' ? t('community.changed') : t('community.gone')}</p>{/if}
    <div class="actions">
      {#if change === 'changed' && reviewable && !shell.editsHeld}<button type="button" class="primary" onclick={review}>{t('community.changed.review')}</button>{/if}
      <button type="button" onclick={() => void keep()}>{t('community.changed.keep')}</button>
    </div>
    {#if failed}<p role="alert">{t('community.saveFailed')}</p>{/if}
  </aside>
{/if}

<style>
  .community-change { border:1px solid var(--border); border-radius:var(--radius); padding:.75rem 1rem; margin-block:1rem; background:var(--surface-2); }
  .community-change p { margin:.25rem 0; }
  .actions { display:flex; flex-wrap:wrap; gap:.75rem; margin-top:.5rem; }
</style>
