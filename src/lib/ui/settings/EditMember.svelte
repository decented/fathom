<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { openableProfiles } from '../profile/openable-profiles';
  import { MEMBER_EDIT_FLOW } from '../../app/family';
  import { focusOnMount, focusWhen } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { beginProblem, whileHeld } from './flow-errors';
  import { familyHost } from './family-host.svelte';
  import FlowStatus from './FlowStatus.svelte';

  let { member, label }: { member: { pubkey: string; name: string; colour: string }; label?: string } = $props();
  let open = $state(false);
  let cancelled = $state(false);
  let name = $state('');
  let colour = $state('');
  let busy = $state(false);
  let problem = $state<MessageId | null>(null);
  const shown = $derived(whileHeld(problem, shell.finishingRestore));
  const live = liveSnapshot();
  let wanted = $state<{ name: string; colour: string; version: number } | null>(null);
  const changed = $derived(wanted !== null && (live.value?.ledger.record.version ?? 0) > wanted.version
    && member.name === wanted.name && member.colour === wanted.colour);
  const otherProfiles = $derived.by(() => {
    const record = live.value?.ledger.record;
    if (!record) return [];
    const people = [...record.guardians, ...record.children];
    return openableProfiles(shell.snap).flatMap(profile => {
      if (profile.id === shell.snap.profile?.id || profile.familyId !== record.familyId) return [];
      const person = people.find(member => member.pubkey === profile.person);
      return person ? [{ id: profile.id, name: person.name }] : [];
    });
  });
  const pending = $derived(familyHost.editing?.person === member.pubkey);

  function edit(): void {
    wanted = null;
    name = member.name;
    colour = member.colour;
    problem = null;
    cancelled = false;
    open = true;
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    problem = null;
    if (name.trim().length < 1 || name.trim().length > 40) { problem = 'family.add.errorName'; return; }
    const version = live.value?.ledger.record.version;
    if (!version) return;
    busy = true;
    try {
      const r = await familyHost.editMember({ person: member.pubkey, name, colour });
      if (r.ok) {
        open = false;
        if (r.changed) wanted = { name: name.trim(), colour, version };
      }
      else problem = beginProblem(r.reason);
    } catch { problem = 'family.begin.generic'; }
    finally { busy = false; }
  }

  async function cancelPending(): Promise<void> {
    try { if (!(await familyHost.cancelMemberEdit())) problem = 'family.edit.finishFirst'; }
    catch { problem = 'family.begin.generic'; }
  }
</script>

{#if pending}
  <div class="pending" role="status">
    <p>{t('family.edit.pending', { name: member.name })}</p>
    <FlowStatus id={MEMBER_EDIT_FLOW} />
    {#if familyHost.editing?.record === null}
      <button type="button" disabled={shell.editsHeld} onclick={() => void cancelPending()}>{t('common.cancel')}</button>
    {/if}
  </div>
{:else if open}
  <form onsubmit={save} class="member-editor">
    <div class="field">
      <label for={'member-name-' + member.pubkey}>{t('family.edit.name')}</label>
      <input id={'member-name-' + member.pubkey} type="text" use:focusOnMount bind:value={name} maxlength="40" required autocomplete="off" />
    </div>
    {#await import('./ColourPicker.svelte') then picker}
      <picker.default {member} people={shell.snap.people} self={member.pubkey === shell.snap.profile?.person} bind:colour />
    {:catch}
      <PartFailed />
    {/await}
    <div class="actions">
      <button type="submit" class="primary" disabled={busy || shell.editsHeld}>{t('family.edit.save')}</button>
      <button type="button" disabled={busy} onclick={() => { cancelled = true; open = false; }}>{t('common.cancel')}</button>
    </div>
  </form>
{:else}
  <button type="button" use:focusWhen={cancelled} disabled={shell.editsHeld || familyHost.editing !== null} onclick={edit} aria-label={label ?? t('family.edit.actionFor', { name: member.name })}>{label ?? t('family.edit.action')}</button>
{/if}
<div aria-live="polite">
  {#if changed}
    <p>{t('colours.saved')}</p>
    {#each otherProfiles as profile (profile.id)}<p>{t('colours.nextOpen', { name: profile.name })}</p>{/each}
  {/if}
</div>
{#if shown}<p class="problem" role="alert">{t(shown)}</p>{/if}

<style>
  .member-editor, .pending { width: 100%; }
</style>
