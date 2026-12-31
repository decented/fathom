<script lang="ts">
  import { untrack } from 'svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { deviceClock } from '../plan/browser';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import PieceRows from '../wording/PieceRows.svelte';
  import '../wording/wording.css';
  import type { Asking } from './asking.svelte';
  import { questionOf } from './question';

  // The one question before anything a person wrote gets new readers (spec 08 §4 "The question"). It says what is true now: when a sync changes the words or the readers while it is open, it says so and shows the new
  // state, and a press stands only for what it showed. A modal dialog, so the focus stays in it; the safe answer has the focus, and Escape changes nothing.
  let { asking }: { asking: Asking } = $props();

  const live = liveSnapshot(), session = untrack(() => shell.snap.session), tz = deviceClock().tz;
  // The live one comes only after the first draw. What is true then has to be known before, or the question would take its own first words for a change.
  const opened = untrack(() => session?.snapshot() ?? null), now = $derived(live.value ?? opened);
  // Deleted on another device meanwhile: there is nothing left to ask, and the save says why it can't go on.
  const newest = (snap: NonNullable<typeof now>): ReturnType<Asking['look']> => { try { return asking.look(snap); } catch { return null; } };
  const look = $derived(now ? newest(now) : null);
  const asked = $derived(now && look ? questionOf({
    snap: now, viewer: shell.snap.profile?.person ?? '', device: shell.snap.profile?.device ?? '', tz, shown: asking.shown, nameOf: (p) => shell.snap.people.find((m) => m.pubkey === p)?.name,
  }, look) : null);
  // By itself, so that a sync which changes nothing in the question doesn't start the second below again.
  const key = $derived(asked?.key);
  const first = untrack(() => key);
  const changed = $derived(asking.changed || key !== first);
  // What the question showed for long enough to be read. When it changes, "Share" waits a second, so that a press meant for what was there before doesn't count for what is there now.
  let settled = $state(untrack(() => (asking.changed ? undefined : key)));
  const held = $derived(key !== settled);
  $effect(() => {
    const shown = key;
    if (!held) return;
    const timer = setTimeout(() => { settled = shown; }, 1_000);
    return () => clearTimeout(timer);
  });

  // Nobody would get anything new any more: there is nothing to ask. Another person's session, or none, or nobody to name: nothing is shared.
  $effect(() => {
    if (shell.snap.session !== session) asking.answer({ kind: 'close' });
    else if (now && look === null) asking.answer({ kind: 'nobody' });
    else if (asked?.names === '') asking.answer({ kind: 'close' });
  });

  let dialog = $state<HTMLDialogElement>();
  let keep = $state<HTMLButtonElement>();
  $effect(() => {
    if (dialog && !dialog.open) {
      dialog.showModal();
      keep?.focus();
    }
  });
</script>

{#if asked?.names}
  <dialog class="wording-dialog" bind:this={dialog} aria-labelledby="share-h" onclose={() => asking.answer({ kind: 'close' })} data-noprint>
    <h2 id="share-h">{asked.heading}</h2>
    <p class="changed" role="status">{#if changed}{t('share.changed')}{/if}</p>
    {#each [...(asked.added.length > 0 ? [{ by: '', line: t('share.added'), pieces: asked.added }] : []), ...asked.written.map(({ by, name, pieces }) => ({ by: `by ${by}`, line: t('share.written', { name }), pieces }))] as group (group.by)}
      <p>{group.line}</p>
      <ol>
        {#each group.pieces as piece (piece.key)}
          <li>
            {#if piece.title}<p class="of">{piece.title}</p>{/if}
            <h3>{piece.heading}</h3>
            <PieceRows rows={piece.rows} />
          </li>
        {/each}
      </ol>
    {/each}
    {#if asked.others.length > 0}
      <details>
        <summary>{asked.others.length === 1 ? t('share.oneOther') : t('share.others', { count: asked.others.length })}</summary>
        <ul>{#each asked.others as other (other.key)}<li>{other.title}</li>{/each}</ul>
      </details>
    {/if}
    <div class="answers">
      <button type="button" bind:this={keep} onclick={() => asking.answer({ kind: asked.back ? 'close' : 'keep' })}>{t(asked.back ? 'share.back' : 'share.keep')}</button>
      <button type="button" class="primary" aria-disabled={held} onclick={() => { if (!held) asking.answer({ kind: 'share', key: asked.key }); }}>{t(asked.already ? 'common.save' : 'share.share')}</button>
    </div>
  </dialog>
{/if}

<style>
  .changed {
    margin: 0;
    font-weight: 600;
  }
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  ol li {
    border-top: 1px solid var(--border);
    padding: 0.5rem 0;
  }
  h3 {
    margin: 0;
    font-size: 1rem;
  }
  .of {
    margin: 0 0 0.25rem;
    font-weight: 600;
  }
  summary {
    min-height: var(--target);
    padding-block: 0.5rem;
    cursor: pointer;
  }
  .answers {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: min(0.75rem, 12px);
    margin-top: 1rem;
  }
  .answers button {
    max-width: 100%;
    padding-inline: min(1rem, 16px);
  }
</style>
