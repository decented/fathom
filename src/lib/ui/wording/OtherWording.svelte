<script lang="ts">
  import { calendarAccess } from '../../app/audience-access';
  import type { FactType } from '../../core';
  import { namedCalendars } from '../../views/calendar';
  import { liveSnapshot } from '../log/live.svelte';
  import { deviceClock } from '../plan/browser';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import EndSharing from './EndSharing.svelte';
  import PieceRows from './PieceRows.svelte';
  import { isStillShared, pieces } from './wording';
  import './wording.css';

  // "Other wording" (spec 06 §3): what was written for an item and isn't shown in it, oldest first, each piece with its date, its writer and what is known of who else had it. A modal dialog, so the
  // focus stays in it, Escape closes it and the page or the form underneath is left as it was.
  let { owner, item, type, onclose }: { owner: string; item: string; type: FactType; onclose: () => void } = $props();

  const live = liveSnapshot();
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const tz = deviceClock().tz;
  function calendarName(id: string): string | undefined {
    const session = shell.snap.session;
    return live.value && session ? namedCalendars(live.value, viewer, calendarAccess(live.value, session.fathom(), null)).find((c) => c.id === id)?.name : undefined;
  }
  const list = $derived(live.value ? pieces({ snap: live.value, owner, viewer, tz, nameOf: (p) => shell.snap.people.find((m) => m.pubkey === p)?.name, calendarName }, item, type) : []);
  const shared = $derived(!!live.value && isStillShared(live.value, owner, item, type, viewer));
  const otherGuardians = $derived(type === 'cal.event' && (live.value?.ledger.record.guardians.length ?? 0) > 1);

  let dialog = $state<HTMLDialogElement>();
  let heading = $state<HTMLHeadingElement>();
  $effect(() => {
    if (dialog && !dialog.open) {
      dialog.showModal();
      heading?.focus();
    }
  });
</script>

<dialog class="wording-dialog" bind:this={dialog} aria-labelledby="wording-h" {onclose} data-noprint>
  <h2 id="wording-h" tabindex="-1" bind:this={heading}>{t('wording.heading')}</h2>
  {#if list.length > 0}
    <p>{t('wording.intro')}{#if otherGuardians}{' '}{t('wording.guardians')}{/if}</p>
    <ol>
      {#each list as piece (piece.key)}
        <li>
          <h3>{piece.heading}</h3>
          {#if piece.only}<p class="writer">{piece.only}</p>{/if}
          {#if piece.writer}<p class="writer">{piece.writer}</p>{/if}
          <PieceRows rows={piece.rows} savable />
          <p class="others">{piece.others}</p>
        </li>
      {/each}
    </ol>
  {/if}
  {#if shared}<p>{t('wording.stillShared')}</p>{/if}
  <EndSharing items={shared ? [{ item, type }] : []} />
  <div class="close"><button type="button" onclick={() => dialog?.close()}>{t('common.close')}</button></div>
</dialog>

<style>
  ol {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  li {
    border-top: 1px solid var(--border);
    padding: 0.5rem 0;
  }
  h3 {
    margin: 0;
    font-size: 1rem;
  }
  .writer,
  .others {
    margin: 0.25rem 0;
    color: var(--text-muted);
  }
</style>
