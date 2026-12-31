<script lang="ts">
  import { tick as drawn } from 'svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { projectReaders, wasShared } from '../log/writing-audience';
  import { personNames } from '../person-names';
  import { createPlanActions } from '../plan/actions.svelte';
  import { settleFocus } from '../plan/refocus';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { keptPrivate, shareKept } from './kept';
  import { type Shown, shownItem } from './widening';

  // A person's private entry or to-do in a project that is shared (spec 08 §4 "Private things in a shared project"): no edit gives it to the others, and this is the press that does. `line`: say here that only the person can
  // read it, where the page doesn't say so already; not of one that was shared before, which others may still have.
  // `offered`: not while a form above it says something else than what is saved. `shown`: what that form showed when it was opened; `ongiven`: what it shows from now on.
  let { item, type, line = false, offered = true, shown, ongiven }: { item: string; type: 'entry' | 'todo'; line?: boolean; offered?: boolean; shown?: Shown | undefined; ongiven?: (shown: Shown) => void } = $props();

  const live = liveSnapshot(), actions = createPlanActions();
  const owner = $derived(shell.snap.profile?.person ?? '');
  const names = $derived(live.value ? personNames(projectReaders(live.value, owner)) : '');
  const kept = $derived(!!live.value && keptPrivate(live.value, owner, item, type));
  let busy = $state(false), given = $state(false), why = $state<'share.unshared' | 'share.changed' | null>(null);
  let button = $state<HTMLButtonElement>(), said = $state<HTMLParagraphElement>();

  async function share(): Promise<void> {
    if (busy || shell.editsHeld || !live.value) return;
    busy = true;
    const pressed = button;
    const became = await shareKept(actions, owner, item, type, shown ?? shownItem(live.value, owner, item, type));
    busy = false;
    given = became === 'given';
    why = became === 'unshared' ? 'share.unshared' : became === 'changed' ? 'share.changed' : null;
    if (given && live.value) ongiven?.(shownItem(live.value, owner, item, type));
    await drawn();
    settleFocus(pressed, [pressed, said]);
  }
</script>

{#if kept && names}
  <div class="kept">
    {#if line && live.value && !wasShared(live.value, owner, item)}<p>{t('writing.onlyYou')}</p>{/if}
    {#if actions.error}<p class="error" role="alert">{actions.error}</p>{/if}
    {#if offered && !shell.editsHeld}<button type="button" bind:this={button} aria-disabled={busy} onclick={() => void share()}>{t('share.with', { names })}</button>{/if}
  </div>
{:else if given && names}<p bind:this={said} role="status">{t('share.readers', { names })}</p>
{:else if why}<p bind:this={said} role="status">{t(why)}</p>{/if}

<style>
  .kept {
    margin-block: 0.5rem;
  }
  p {
    margin: 0 0 0.5rem;
  }
  .error {
    color: var(--danger);
  }
  button {
    max-width: 100%;
    overflow-wrap: anywhere;
  }
</style>
