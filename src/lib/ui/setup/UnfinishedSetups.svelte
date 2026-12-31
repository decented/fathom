<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { untrack } from 'svelte';
  import type { UnfinishedSetup } from '../../app/first-run';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { setupFlow } from './flow.svelte';
  import RemoveSetup from './RemoveSetup.svelte';
  import { forgottenLockHref } from '../shell/nav';
  import { nameChosen, stepHref } from './steps';

  // Unfinished setups in the profile picker (spec 01 §4 "Resuming, in detail": "A setup that isn't finished shows in the profile picker with
  // Continue and Remove"). Continue goes to the screen for the saved step. Remove asks first; it is not offered once the person has said they have
  // used Fathom before and a restore has brought family data in (that answer is final and the way on is the restore), and an unreadable setup offers only Remove.
  let { setups }: { setups: readonly UnfinishedSetup[] } = $props();

  const DESCRIBE: Record<UnfinishedSetup['next'], MessageId> = {
    'allow-always': 'setup.unfinished.allowAlways',
    'used-before': 'setup.unfinished.usedBefore',
    setup: 'setup.unfinished.setup',
    work: 'setup.unfinished.work',
    restore: 'setup.unfinished.restore',
    join: 'setup.unfinished.join',
    corrupt: 'setup.unfinished.corrupt',
  };

  let confirming = $state<string | null>(null);

  // Remove is offered exactly when `removeSetup` would go ahead (`canRemoveSetup`): always before the "used before" answer, and after a "yes" or with
  // unreadable progress only while no family data has arrived. Those two are looked up in the store, so they show Remove a moment later.
  let removable = $state.raw<Record<string, boolean>>({});
  const asked = $derived(setups.map((u) => `${u.profileId}/${u.state}`).join(' '));
  $effect(() => {
    void asked;
    const ids = untrack(() => setups.map((u) => u.profileId));
    let live = true;
    for (const id of ids) {
      // A lookup that fails offers Remove (a corrupt set-up's only way out): `removeSetup` still decides (review R8-11).
      void shell.canRemoveSetup(id).then(
        (ok) => {
          if (live) removable = { ...removable, [id]: ok };
        },
        () => {
          if (live) removable = { ...removable, [id]: true };
        },
      );
    }
    return () => {
      live = false;
    };
  });

  /** The name to show: until the style step it is a placeholder, so the list says the set-up is under way instead. */
  // A re-key's new profile carries the locked profile's own name from the start (`rekey.ts` begin), so it is shown, not the placeholder.
  const shownName = (u: UnfinishedSetup): string => (nameChosen(u.state) || rekeyOf(u) ? u.name : t('setup.unfinished.nameless'));

  // plan Task 20: the new profile of a forgotten-lock re-key is a restore in progress to the registry, but to the person it is the locked profile signing in again; Continue goes to
  // the re-key screen, under the locked profile's name (its own name is the same), never to the file restore.
  const rekeyOf = (u: UnfinishedSetup) => shell.snap.rekeys.find((r) => r.profileId === u.profileId);

  function carryOn(u: UnfinishedSetup): void {
    setupFlow.focusId = u.profileId;
    setupFlow.reset();
    const rekey = rekeyOf(u);
    shell.navigate(rekey ? forgottenLockHref(rekey.oldId) : stepHref(u.next));
  }
</script>

<section aria-labelledby="unfinished-title">
  <h2 id="unfinished-title">{t('setup.unfinished.title')}</h2>
  <ul>
    {#each setups as u (u.profileId)}
      <li data-colour={u.colour}>
        <p class="who">
          <PersonCounter colour={u.colour} />
          <span class="name">{shownName(u)}</span>
        </p>
        {#if confirming === u.profileId}
          <RemoveSetup profileId={u.profileId} ondone={() => (confirming = null)} onkeep={() => (confirming = null)} />
        {:else}
          <p class="state">{t(rekeyOf(u) ? 'setup.unfinished.rekey' : DESCRIBE[u.next])}</p>
          <div class="actions">
            {#if u.next !== 'corrupt'}
              <button type="button" class="primary" aria-label={t('setup.unfinished.continueFor', { name: shownName(u) })} onclick={() => carryOn(u)}>{t('common.continue')}</button>
            {/if}
            {#if removable[u.profileId] === true}
              <button type="button" aria-label={t('setup.unfinished.removeFor', { name: shownName(u) })} onclick={() => (confirming = u.profileId)}>{t('common.remove')}</button>
            {/if}
          </div>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
  section {
    margin-top: 2rem;
  }
  h2 {
    font-size: 1.125rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75rem;
  }
  li {
    padding: 0.75rem 1rem;
    border: 2px dashed var(--person, var(--border));
    border-radius: var(--radius);
  }
  .who {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0;
    font-weight: 600;
  }
  .name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .state {
    margin: 0.25rem 0 0;
    color: var(--text-muted);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin-top: 0.75rem;
  }
</style>
