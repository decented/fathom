<script lang="ts">
  import type { Follow } from '../../app/communities';
  import type { CommunityHost } from '../calendar/community/host.svelte';
  import type { StopChoice } from '../calendar/community/share-run';
  import { t, type MessageId } from '../t';

  // Stop sharing a followed calendar with children (spec 09 §13, C.4): "Remove the copies of upcoming events" (the default: the unedited copies Fathom made that have not started) or "Keep them".
  // Unfollowing a shared calendar runs this first. Nothing stops if the copies cannot be removed, so nothing is half done unseen.
  let { host, follow, unfollow, ondone }: { host: CommunityHost; follow: Follow; unfollow: boolean; ondone: () => void } = $props();
  let choice = $state<StopChoice>('remove');
  let busy = $state(false);
  let problem = $state<MessageId | null>(null);

  async function confirm(): Promise<void> {
    if (busy) return;
    busy = true; problem = null;
    try {
      const failure = unfollow ? await host.stop(follow.id, choice) : await host.stopShare(follow.id, choice);
      if (failure) problem = 'community.share.stop.failed'; else ondone();
    } catch { problem = 'community.share.stop.failed'; }
    finally { busy = false; }
  }
</script>

<form class="stop" onsubmit={(e) => { e.preventDefault(); void confirm(); }}>
  <fieldset disabled={busy}>
    <legend>{t('community.share.stop.title', { title: follow.title })}</legend>
    <label class="choice"><input type="radio" name={`stop-${follow.id}`} value="remove" checked={choice === 'remove'} onchange={() => (choice = 'remove')} />{t('community.share.stop.remove')}</label>
    <label class="choice"><input type="radio" name={`stop-${follow.id}`} value="keep" checked={choice === 'keep'} onchange={() => (choice = 'keep')} />{t('community.share.stop.keep')}</label>
  </fieldset>
  <p class="row-meta">{t('community.share.stop.help')}</p>
  <div aria-live="polite">{#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}</div>
  <div class="row-actions">
    <button type="submit" class="danger" disabled={busy}>{unfollow ? t('community.share.stop.unfollow') : t('community.share.stop.confirm')}</button>
    <button type="button" disabled={busy} onclick={ondone}>{t('common.cancel')}</button>
  </div>
</form>

<style>
  .stop { margin-block: .5rem; padding: .75rem; border: 1px solid var(--border); border-radius: var(--radius); }
  fieldset { border: 0; padding: 0; margin: 0 0 .5rem; min-width: 0; }
  legend { font-weight: 600; padding: 0; }
  .choice { display: flex; align-items: center; gap: .4rem; min-height: var(--target); overflow-wrap: anywhere; }
</style>
