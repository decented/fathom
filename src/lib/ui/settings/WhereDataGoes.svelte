<script lang="ts">
  import { personal } from './personal-words';
  import proofEndpoints from '../../app/proof-endpoints.json';
  import type { LeftRelay } from '../../app/runtime';
  import { SIGNER_RELAYS } from '../../app/signer-relays';
  import { getLocale } from '../../paraglide/runtime.js';
  import { relaysToLookAt, type StorageView } from '../../views/storage';
  import TrialNotice from '../android/TrialNotice.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { aiConfigured } from './ai-configured';
  import { communityFollows, loadCommunityFollows } from './community-follows.svelte';
  import { liveSnapshot } from '../log/live.svelte';
  import { localSettingsState } from './local-state.svelte';
  import { sharedNow } from './share-screen';
  import { signerHere } from './signer-here';
  import { serverText } from './sync-status';

  // Spec 14 §10: what the app says about where data goes must be true in each mode, and name the signer relays and the family's servers. One component says it
  // for About, Settings, Storage and the Sync panel, so the screens cannot disagree. The signer relays are the build's own list (`SIGNER_RELAYS`, from
  // `VITE_FATHOM_SIGNER_RELAYS` or the shipped file); the family's servers are what the signed family record names (`storage`). `storage` is null while
  // the record is not known, and then nothing is claimed about the family's data. `listed`: the screen lists the family's servers itself, just below.
  // A child's profile opens no signer connection (spec 15 §3; `runtime.ts` gives the child role no signer lane), but an adult's or guardian's on the same device
  // does, so signing information is left out only where every profile on the device is a child's. Roles do not tell us which transport those other profiles
  // use: the wording names relay traffic conditionally and distinguishes the direct Android connection, which does not use signer relays.
  const signs = $derived(signerHere(shell.snap.profile, shell.snap.profiles));
  // `leftRelays`: the relays a switch back to this-device-only left that this device may still contact, with the second their 30 days end (spec 05 §1; Core `farewellRelays`).
  // Only the device and profile that made the switch hold them, so it is empty everywhere else, and mode 1 then keeps the sentence that names none.
  let { storage, listed = false, leftRelays = [] }: { storage: StorageView | null; listed?: boolean; leftRelays?: readonly LeftRelay[] } = $props();
  // Spec 09 §13, 14 §10: a profile that follows community calendars says which relays those links name, and that they are asked only while a calendar's switch is on or it is shared with children (a guardian's wording; a solo adult has no children to share with). Children's devices never ask them. A child's profile follows none.
  // The follows are read from this device's own storage (no network); until they are known nothing is said about them.
  const follows = $derived(shell.snap.profile && shell.snap.profile.role !== 'child' ? communityFollows.of(shell.snap.profile.id) : []);
  // Spec 09 B.9, 14 §10: an adult who shares a calendar by code (mode 2, a share that is on) says where its events go. Read from the snapshot, as the Share screen does; a child's profile holds none.
  const sharing = liveSnapshot();
  const shared = $derived(storage?.mode === 2 && shell.snap.profile && shell.snap.profile.role !== 'child' && sharing.value ? sharedNow(sharing.value, shell.snap.profile.person) : []);
  $effect(() => {
    const db = shell.db, profile = shell.snap.profile;
    if (db && profile && profile.role !== 'child') void loadCommunityFollows(db, profile.id, () => shell.snap.profile?.id).catch(() => undefined);
  });
  // Spec 14 §10: the mode-1 sentence says what you write stays on the device, which is true only while no AI connection can be used. When this profile can use one (its own, or for a child one a guardian assigned),
  // the sentence carries the exception and points to the AI paragraph below. `where.ai` itself stays shown for everyone: it is worded as a condition ("if a guardian sets up..."), so it is true in either state.
  const live = localSettingsState();
  const ai = $derived(!!shell.snap.profile && aiConfigured(live.snapshot, shell.snap.profile.person));
  const child = $derived(shell.snap.profile?.role === 'child');
  const lookAt = $derived(live.snapshot && shell.snap.profile ? relaysToLookAt(live.snapshot, shell.snap.profile.person, shell.snap.profile.device) : []);
  // Spec 14 §10: the block explorers the Check evidence page may ask when the person presses "Check online", and the timestamp calendars a person who turns timestamping on may contact. Both lists are the shipped
  // file `proof-endpoints.json` (no host is written into the code or the messages); a calendar's submit pool and the upgrade hosts it names are all contacts.
  const explorers = proofEndpoints.explorers.map((e) => e.host);
  const calendars = [...new Set(proofEndpoints.calendars.flatMap((c) => [c.submit, ...c.upgrade]).map((u) => new URL(u).host))];
  const day = (sec: number): string => new Date(sec * 1000).toLocaleDateString(getLocale(), { dateStyle: 'medium' });
</script>

<div class="where">
  {#if signs}
    <p>{t(personal('where.signers', 'solo.where.signers'))}</p>
    <ul class="plain">{#each SIGNER_RELAYS as relay (relay)}<li><code dir="ltr">{relay}</code></li>{/each}</ul>
    <!-- Position gap 2: the Android-only same-phone link (`OpenWithSignet.svelte`). Its words are in the Android catalogue and the pinned target folds this away elsewhere, so the same-phone link's host is in no web or desktop build. -->
    {#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice kind="signetLink" role={shell.snap.profile?.role} />{/if}
  {/if}
  {#if storage?.mode === 1}
    {#if ai && child}
      <p>{t(signs ? 'where.mode1.signedChild.ai' : 'where.mode1.child.ai')}</p>
    {:else if ai}
      <p>{t(follows.length > 0 ? personal('where.mode1.communities.ai', 'solo.where.mode1.communities.ai') : personal('where.mode1.ai', 'solo.where.mode1.ai'))}</p>
    {:else}
      <p>{t(signs ? (follows.length > 0 ? personal('where.mode1.communities', 'solo.where.mode1.communities') : personal('where.mode1', 'solo.where.mode1')) : 'where.mode1.child')}</p>
    {/if}
    <p>{t(personal('where.mode1.sent', 'solo.where.mode1.sent'))}</p>
    {#if leftRelays.length > 0}
      <p>{t(personal('where.mode1.farewell.named', 'solo.where.mode1.farewell.named'))}</p>
      <ul class="plain">{#each leftRelays as left (left.address)}<li><code dir="ltr">{serverText(left.address)}</code> {t('where.mode1.farewell.until', { date: day(left.until) })}</li>{/each}</ul>
    {:else}
      <p>{t(personal('where.mode1.farewell', 'solo.where.mode1.farewell'))}</p>
    {/if}
    {#if lookAt.length > 0}
      <!-- Spec 05 §1: with sync off, "Look for it now" is the one other thing that reaches those relays, and only when it is pressed. -->
      <p>{t('where.mode1.look')}</p>
      <ul class="plain">{#each lookAt as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul>
    {/if}
  {:else if storage?.mode === 2}
    <!-- Spec 05 §10: what relays and media servers see. With no media server named, no photo or recording is sent, so none is said to be. -->
    <p>{t(storage.media.length > 0 ? personal('where.mode2', 'solo.where.mode2') : personal('where.mode2.relaysOnly', 'solo.where.mode2.relaysOnly'))}</p>
    <p>{t(shell.snap.profile?.role === 'child' ? 'where.modeTwoChildReaders' : personal('where.mode2.see', 'solo.where.mode2.see'))}{#if storage.media.length > 0}{' '}{t('where.mode2.seeMedia')}{/if}</p>
    {#if listed}
      <p>{t(storage.media.length > 0 ? 'where.mode2.listed' : 'where.mode2.listedRelays')}</p>
    {:else}
      <p>{t(personal('where.mode2.relays', 'solo.where.mode2.relays'))}</p>
      <ul class="plain">{#each storage.relays as target, index (index)}<li><code dir="ltr">{serverText(target.address)}</code></li>{/each}</ul>
      {#if storage.media.length > 0}
        <p>{t(personal('where.mode2.media', 'solo.where.mode2.media'))}</p>
        <ul class="plain">{#each storage.media as target, index (index)}<li><code dir="ltr">{serverText(target.address)}</code></li>{/each}</ul>
      {/if}
    {/if}
    {#if storage.media.length === 0 && !listed}<p>{t('where.mode2.noMedia')}</p>{/if}
  {/if}
  {#if follows.some((f) => f.type !== 'private')}
    <p>{t(personal('community.where', 'solo.community.where'))}</p>
    <ul class="plain">{#each follows.filter((f) => f.type !== 'private') as follow (follow.id)}<li><bdi>{follow.title}</bdi><ul class="plain">{#each follow.relays as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul></li>{/each}</ul>
  {/if}
  {#if follows.some((f) => f.type === 'private')}
    <!-- Spec 09 B.9, 14 §10, C.3: the reader of a shared calendar contacts the relays its code names, only while that calendar is shown or it is shared with children (a solo adult has no children to share with). -->
    <p>{t(personal('community.private.where', 'solo.community.private.where'))}</p>
    <ul class="plain">{#each follows.filter((f) => f.type === 'private') as follow (follow.id)}<li><bdi>{follow.title || t('community.private.untitled')}</bdi><ul class="plain">{#each follow.relays as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul></li>{/each}</ul>
  {/if}
  {#if shared.length > 0}
    <p>{t(personal('where.shared', 'solo.where.shared'))}</p>
    <ul class="plain">{#each shared as share (share.item)}<li><bdi>{share.name || t('community.private.untitled')}</bdi><ul class="plain">{#each share.relays as relay (relay)}<li><code dir="ltr">{serverText(relay)}</code></li>{/each}</ul></li>{/each}</ul>
  {/if}
  <p>{t('where.proof.check')}</p>
  <ul class="plain">{#each explorers as host (host)}<li><code dir="ltr">{host}</code></li>{/each}</ul>
  {#if shell.snap.profile?.role !== 'child'}
    <p>{t(personal('where.proof.stamp', 'solo.where.proof.stamp'))}</p>
    <ul class="plain">{#each calendars as host (host)}<li><code dir="ltr">{host}</code></li>{/each}</ul>
  {/if}
  <!-- Spec 14 §10: the AI service a person or guardian chose is contacted for guided questions, summaries, transcription, calendar capture and its model list, in every mode. -->
  <p>{t(child ? 'where.ai.child' : personal('where.ai', 'solo.where.ai'))}</p>
  {#if shell.snap.profile?.role !== 'child'}<p>{t(personal('capture.pagePrivacy', 'solo.capture.pagePrivacy'))}</p>{/if}
</div>

<style>
  .where p, .where ul { margin-block: .5rem; }
  code { overflow-wrap: anywhere; }
</style>
