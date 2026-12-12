<script lang="ts">
  import { reshareCompromised } from '../../app/calendar-shares';
  import { cryptoRng } from '../../core';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { compromisedShares, refusalMessage, type CompromisedShare } from './share-screen';

  // Spec 09 B.6, M-11: "Your shared calendars need new codes". A device that could read a share was removed, so the old code can no longer be trusted. This is the prompt (on Settings,
  // Calendars, and the frame's banner points here): on confirm each compromised share is re-shared under a new calendar key, and the person is told that followers must follow again.
  // Which shares are compromised comes from the snapshot, so the prompt survives a reload and a removal made on another device.
  const live = liveSnapshot();
  const person = $derived(shell.snap.profile?.person ?? '');
  const pending = $derived(live.value ? compromisedShares(live.value, person) : []);
  let asking = $state(false);
  let busy = $state(false);
  let problem = $state<MessageId | null>(null);
  let done = $state(false);

  async function confirm(): Promise<void> {
    const session = shell.snap.session, profile = shell.snap.profile;
    asking = false;
    if (!session || !profile || busy || shell.editsHeld) return;
    busy = true; problem = null; done = false;
    try {
      const f = session.fathom();
      let ok = true;
      for (const share of pending as readonly CompromisedShare[]) {
        const result = await reshareCompromised({ f, device: profile.device, rng: cryptoRng }, share.item);
        if (!result.ok) { problem = refusalMessage(result.reason); ok = false; break; }
      }
      done = ok;
    } catch { problem = 'calendar.share.refused.saveFailed'; } finally { busy = false; }
  }
</script>

{#if pending.length > 0}
  <section class="warn" role="alert" aria-labelledby="compromised-title">
    <h2 id="compromised-title">{t('calendar.share.compromisedTitle')}</h2>
    <p>{t('calendar.share.compromisedBody')}</p>
    <ul class="plain">{#each pending as share (share.item)}<li>{#if share.name !== ''}{t('calendar.share.compromisedFor', { name: share.name })}{/if}</li>{/each}</ul>
    {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
    <div class="actions"><button type="button" class="primary" disabled={busy || shell.editsHeld} onclick={() => (asking = true)}>{t('calendar.share.compromisedAction')}</button></div>
  </section>
{:else if done}
  <p role="status">{t('calendar.share.compromisedDone')}</p>
{/if}
{#if asking}<ConfirmDialog title={t('calendar.share.compromisedTitle')} message={t('calendar.share.compromisedBody')} confirmLabel={t('calendar.share.compromisedAction')} onconfirm={() => void confirm()} oncancel={() => (asking = false)} />{/if}

<style>
  .warn { padding: .75rem 1rem; background: var(--warn-bg); color: var(--warn-text); border: 1px solid var(--border); border-radius: var(--radius); margin-block: 1rem; }
</style>
