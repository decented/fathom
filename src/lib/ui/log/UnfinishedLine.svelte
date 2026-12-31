<script lang="ts">
  import type { DraftSummary } from '../../app/drafts';
  import { liveClock } from '../plan/clock.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { draftTime, entryDrafts, resumeHref } from './draft-offer';

  // One line where the person starts writing, saying that an entry was left unfinished and when, with the way back to it (spec 07 §7). Nothing resumes by itself. The log's
  // own list has every draft, with Discard; so `besideLog` hides the line where a wide window shows that list beside the editor. A list that can't be read is reported there.
  let { besideLog = false }: { besideLog?: boolean } = $props();

  const session = $derived(shell.snap.session);
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const readOnly = $derived(shell.editsHeld);
  const clock = liveClock();
  let draft = $state.raw<DraftSummary | null>(null);

  $effect(() => {
    const s = session, person = viewer;
    draft = null;
    if (s === null || readOnly) return;
    let alive = true;
    s.drafts.list().then(
      // The entry open in an editor on this page is not one left unfinished.
      (drafts) => { if (alive) draft = entryDrafts(drafts, person).find((d) => !s.drafts.tracking(d.id)) ?? null; },
      () => undefined,
    );
    return () => { alive = false; };
  });
</script>

{#if draft}
  <p class="unfinished" class:beside-log={besideLog}>
    <span>{t('log.draftFrom', { time: draftTime(draft, clock.value) })}</span>
    <a class="button" href={resumeHref(draft)}>{t('session.resume')}</a>
  </p>
{/if}

<style>
  .unfinished {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 0.75rem;
    margin: 0.5rem 0 var(--gap);
    overflow-wrap: anywhere;
  }
  .button {
    display: inline-flex;
    align-items: center;
    text-decoration: none;
  }
  /* In step with the log's two panes (routes/log/+layout.svelte). */
  @container sheet (min-width: 40rem) {
    .beside-log { display: none; }
  }
</style>
