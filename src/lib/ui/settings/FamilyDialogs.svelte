<script lang="ts">
  import { untrack } from 'svelte';
  import { part } from '../shell/lazy-part.svelte';
  import { shell } from '../shell/shell.svelte';
  import { familyHost, type PendingConfirm } from './family-host.svelte';
  import { t } from '../t';

  // Mounted once in the signed-in frame (behind the app lock, spec 01 §2 / plan Task 9): the family flows ask the person through it wherever they are in the
  // app, and it picks the flows up again whenever a profile is opened (`resume`).
  const session = $derived(shell.snap.session);
  const head = $derived(familyHost.queue[0]);
  // Adding a child (its persona's session), or adding a guardian to a family with children (each child's persona in turn, 01 §6 step 2).
  const linkingFor = $derived(familyHost.adding === null ? familyHost.guardianAdding?.linking ?? null : null);
  const showCode = $derived(familyHost.childUri !== null && (familyHost.adding?.state === 'keyed' || linkingFor !== null) && !familyHost.codeHidden);

  $effect(() => {
    const s = session;
    if (s !== null) untrack(() => void familyHost.resume(s));
  });
  // The scheduler's state moves as a flow waits, stops or ends: read what is under way again, so the screens follow at once (a timer covers the rest).
  // Only a new session state counts, never a replaced snapshot (every Fathom snapshot replaces it): the derived keeps the same state object (R8-03, as in the join screen).
  const sessionState = $derived(shell.snap.sessionState);
  $effect(() => {
    void sessionState;
    untrack(() => void familyHost.refresh());
  });
  $effect(() => () => familyHost.stop());

  // A screen that cannot load must not leave its flow waiting for an answer nobody can give (the frame shows its one reload line, shell/lazy-part.svelte.ts).
  // A confirmation is declined, so the flow ends as cancelled and changes nothing; the person starts it again after the reload. The pairing code that cannot be shown
  // is given up the way the dialog's own Cancel gives it up.
  function confirmFailed(item: PendingConfirm): void { item.settle(false); }
  function pairFailed(): void {
    void (linkingFor !== null ? familyHost.cancelAddGuardian() : familyHost.cancelAddChild()).catch(() => undefined);
  }
</script>

{#key head}
  {#if head}
    {#await part(import('./ConfirmChange.svelte'), () => confirmFailed(head)) then confirm}
      {#if confirm}<confirm.default request={head.request} solo={shell.snap.profile?.role === 'adult'} onanswer={(ok: boolean) => head.settle(ok)} />{/if}
    {/await}
  {/if}
{/key}

{#if showCode && familyHost.childUri !== null}
  {#await part(import('./PairChild.svelte'), pairFailed) then pair}
    {#if pair}<pair.default
      uri={familyHost.childUri}
      name={familyHost.adding?.name ?? linkingFor ?? ''}
      cancelLabel={linkingFor !== null ? t('family.guardian.cancelAdding', { name: familyHost.guardianAdding?.name ?? '' }) : undefined}
      onhide={() => (familyHost.codeHidden = true)}
      oncancel={() => void (linkingFor !== null ? familyHost.cancelAddGuardian() : familyHost.cancelAddChild()).catch(() => undefined)}
    />{/if}
  {/await}
{/if}
