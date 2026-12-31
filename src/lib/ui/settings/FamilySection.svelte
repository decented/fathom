<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import PersonCounter from '../PersonCounter.svelte';
  import { inviteChainBlocked } from '../../app/guardian-invite-link';
  import { isChildsProfile, unlistedChildProfile } from '../../app/child-profile';
  import { childLinkStates } from '../../app/family';
  import { devices, members, npubShort } from '../../views';
  import { liveSnapshot } from '../log/live.svelte';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import EditMember from './EditMember.svelte';
  import AddChildForm from './AddChildForm.svelte';
  import AddChildStatus from './AddChildStatus.svelte';
  import { familyHost } from './family-host.svelte';
  import InviteAgain from './InviteAgain.svelte';
  import { monthLabel } from './format';
  import { isManaging } from './managing';
  import RemoveChildProfile from './RemoveChildProfile.svelte';

  // Family (spec 15 §5): the members of the family record, adding a child (spec 01 §5; family.ts) and removing a child's profile from this device (spec 02 §4).
  // The managing guardian confirms every name/colour edit before its new signed record version.
  let { adding = false }: { adding?: boolean } = $props();
  const live = liveSnapshot();
  const profile = $derived(shell.snap.profile);
  const solo = $derived(profile?.role === 'adult');
  const heading = $derived(adding ? 'solo.addSomeone' : solo ? 'solo.people' : 'settings.family');
  const people = $derived(live.value ? members(live.value) : []);
  const managing = $derived(isManaging(people, profile?.person) && live.value?.ledger.record.handoverTo === null);
  const links = $derived(live.value && profile ? new Map(childLinkStates(live.value.ledger.record, profile.person).map((c) => [c.person, c.linked])) : new Map<string, boolean>());
  // Profiles the family doesn't have (01 §5): no member's, whichever guardian's add left them and whatever else is being added.
  const left = $derived(live.value === null ? [] : shell.snap.profiles.filter((p) => unlistedChildProfile(live.value!, p)));
  // The child's own profiles here: one as a rule, two when a request made its own beside one the family came to list (15 §3). Two are told apart by their device's name.
  const here = $derived(live.value === null ? [] : shell.snap.profiles.filter((p) => isChildsProfile(live.value!, p)));
  const deviceOf = (person: string, device: string): string => `${(live.value === null ? undefined : devices(live.value, person).find((d) => d.device === device)?.label) ?? t('devices.unnamed')} (${npubShort(device)})`;
  const guardian = $derived(profile?.role === 'guardian');
  // A child the record has lost, whose profile is still here: nothing can remove it until the child is in the family again (01 §5).
  const lost = $derived(live.value === null || !guardian ? [] : shell.snap.profiles.filter((p) => p.role === 'child' && p.familyId === profile?.familyId && !left.includes(p) && !people.some((m) => m.pubkey === p.person) && !shell.snap.unfinished.some((u) => u.profileId === p.id)));
  // Adding another guardian (spec 01 §6, M4 task 11c): the managing guardian's, in a family that syncs (with children too, part 3). Loaded only when shown.
  const record = $derived(live.value?.ledger.record ?? null);
  // The invite pins the family's version 1 (01 §3), and a joining device keeps at most `JOIN_CHAIN_MAX` versions (app/guardian-invite-link.ts).
  const guardianBlocked = $derived(record === null ? null : record.storage.mode !== 2 ? 'needs-sync' as const
    : record.guardians.length >= 16 ? 'full' as const : inviteChainBlocked(live.value?.records ?? []));
  const addGuardian = $derived(managing ? import('./AddGuardian.svelte') : null);
</script>

<svelte:head>
  <title>{t(heading)}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t(heading)}</h1>

{#if solo && !adding}
  <p>{t('solo.peopleIntro')}</p>
  <a class="button" href="/settings/family/add">{t('solo.addSomeone')}</a>
{:else}
{#if !adding}
<section aria-labelledby="members-h">
  <h2 id="members-h">{t('family.members')}</h2>
  {#each familyHost.notMade as d (d.child)}<p class="notice" role="status">{t(d.said, { name: d.name })}</p>{/each}
  {#each familyHost.addedElsewhere as name (name)}<p class="notice" role="status">{t('family.addedElsewhere', { name })}</p>{/each}
  {#if live.value === null}
    <p role="status">{t('common.loading')}</p>
  {:else}
    <ul class="plain rows">
      {#each people as m (m.pubkey)}
        {@const profilesHere = here.filter((p) => p.person === m.pubkey)}
        <li>
          <span class="row-main" data-colour={m.colour}>
            <PersonCounter colour={m.colour} />
            <span class="row-name">{m.name}</span>
          </span>
          <span class="row-meta">
            {#if m.managing}{t('family.role.managing')}{:else if m.role === 'guardian'}{t('family.role.guardian')}{:else}{t('family.role.child')}{#if m.birth !== null}, {monthLabel(m.birth)}{/if}{/if}
          </span>
          {#if managing}<div class="row-actions"><EditMember member={m} /></div>{/if}
          {#if managing && m.role === 'guardian' && !m.managing && !record?.vaults.some((v) => v.pubkey === m.pubkey)}
            <div class="row-actions"><InviteAgain member={m} /></div>
          {/if}
          {#if m.role === 'child'}
            {#if links.get(m.pubkey) === false}<p class="help row-note">{t('family.noLink', { name: m.name })}</p>{/if}
            {#if profilesHere.length === 1}<p class="help row-note">{t('family.profileHere', { name: m.name })}</p>{/if}
            {#if managing && guardian && profilesHere.length === 0}
              <div class="row-actions"><a class="button" href="/settings/this-device">{t('settings.addToDevice.action', { name: m.name })}</a></div>
            {/if}
            {#if guardian && live.value?.ledger.record.storage.mode === 2 && links.get(m.pubkey) === true}
              <div class="row-actions"><a class="button" href="/settings/child-device-setup?child={m.pubkey}">{t('settings.family.childDevice', { name: m.name })}</a></div>
            {/if}
            {#each profilesHere as p (p.id)}
              {#if profilesHere.length > 1}<p class="help row-note">{t('family.profileHereOn', { name: m.name, device: deviceOf(m.pubkey, p.device) })}</p>{/if}
              {#if guardian}<div class="row-actions"><RemoveChildProfile profile={p} device={profilesHere.length > 1 ? deviceOf(m.pubkey, p.device) : null} /></div>{/if}
            {/each}
          {/if}
        </li>
      {/each}
      {#each guardian ? left.filter((p) => p.familyId === profile?.familyId) : [] as p (p.id)}
        <li>
          <span class="row-main" data-colour={p.colour}>
            <PersonCounter colour={p.colour} />
            <span class="row-name">{p.name}</span>
          </span>
          <p class="help row-note">{t('family.unlisted', { name: p.name })}</p>
          <div class="row-actions"><RemoveChildProfile profile={p} /></div>
        </li>
      {/each}
      {#each lost as p (p.id)}
        <li>
          <span class="row-main" data-colour={p.colour}>
            <PersonCounter colour={p.colour} />
            <span class="row-name">{p.name}</span>
          </span>
          <p class="help row-note">{t('family.lost', { name: p.name })}</p>
        </li>
      {/each}
    </ul>
    <p class="help">{t('family.edit.managingOnly')}</p>
  {/if}
</section>

{/if}

<section aria-labelledby="add-h">
  <h2 id="add-h">{t('family.add.title')}</h2>
  {#if familyHost.adding}
    <AddChildStatus />
  {:else if managing}
    <p class="help">{t('family.add.help')}</p>
    <AddChildForm />
  {:else}
    <p>{t('family.add.managingOnly')}</p>
  {/if}
</section>

<section aria-labelledby="guardian-h">
  <h2 id="guardian-h">{t('family.guardian.title')}</h2>
  {#if addGuardian}
    {#await addGuardian then module}<module.default blocked={guardianBlocked} />{:catch}<PartFailed />{/await}
  {:else}
    <p>{t('family.guardian.managingOnly')}</p>
  {/if}
</section>

{/if}

<style>
  .row-note {
    flex: 1 1 100%;
    margin: 0;
  }
</style>
