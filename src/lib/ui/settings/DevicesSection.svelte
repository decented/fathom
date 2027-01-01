<script lang="ts">
  import PersonCounter from '../PersonCounter.svelte';
  import { cutAway, unbatchedCount, unsignedChildRemovals } from '../../app/child-devices';
  import { chosenChildDevice } from '../../app/tier-rotation';
  import { LIST_DEVICE_FLOW, waitsForListing } from '../../app/list-device';
  import { DEVICE_REMOVAL_FLOW, removableDevices, rootsToFollowOf, unsignedForGood } from '../../app/device-removal';
  import { rootsOwed, stillReading } from '../../app/roots-after-restore';
  import { getLocale } from '../../paraglide/runtime.js';
  import { devices, members, signetName } from '../../views';
  import type { MessageId } from '../t';
  import { liveSnapshot } from '../log/live.svelte';
  import { focusOnMount } from '../setup/focus';
  import { holesToShow, markHolesDone, readHolesDone, type HolesDone } from './holes';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { signerWords } from '../signer-words';
  import { cutId, familyHost } from './family-host.svelte';
  import { flowView } from './flow-errors';
  import FlowStatus from './FlowStatus.svelte';
  import RemovalSigner from './RemovalSigner.svelte';
  import RemovalWaits from './RemovalWaits.svelte';
  import ChildWritingRefused from './ChildWritingRefused.svelte';
  import RemoveChildProfile from './RemoveChildProfile.svelte';
  import AfterRemoval from './AfterRemoval.svelte';
  import StayUnconfirmed from './StayUnconfirmed.svelte';
  import { countsAgain } from '../../app/removal-signature';
  import DevicesStatus from './DevicesStatus.svelte';
  import StillReads from './StillReads.svelte';
  import { personal } from './personal-words';
  import { liveClock } from '../plan/clock.svelte';
  import { localSettingsState } from './local-state.svelte';
  import RemovedDeviceStatus from './RemovedDeviceStatus.svelte';

  // Devices (spec 15 §5, 02 §4): every device of this person and, for a guardian, of each child, with its label and platform. An adult's row names its connection in My Signet: the short npub of its signing session key, as
  // Connections shows it, from this device's KeyStore or from the device's own `device.session` fact, or a generic line when Fathom cannot say (`signetName`). A child's row keeps the short npub of its device key, for the
  // removal confirm: a child has no connection to name. A child's profile on this device can be removed here, and so can another of this person's own devices (02 §4 device removal, 04 §6 re-rooting; device-removal.ts):
  // confirmed first, then the removal ends with the reminder to disconnect it in My Signet too (02 §4 "End the signer connection too"). "Last seen" arrives with sync (M4).
  const live = liveSnapshot();
  const sync = localSettingsState(true);
  const messages = $derived(sync.status.kind === 'ready' && (sync.status.transport.messagesWaiting ?? 0) > 0);
  const profile = $derived(shell.snap.profile);
  const people = $derived(live.value ? members(live.value) : []);
  const shown = $derived(profile ? people.filter((m) => m.pubkey === profile.person || (profile.role === 'guardian' && m.role === 'child')) : []);
  // A device of this person that the family record doesn't list yet waits for the managing guardian's yes (02 §2, 04 §5): whose, or null when it is listed.
  const waitsFor = $derived(live.value && profile ? waitsForListing(live.value, profile.person, profile.device) : null);
  const byDevice = $derived(new Map(shell.snap.profiles.map((p) => [p.device, p])));
  // Old child devices a guardian's recovery left (spec 02 §2): shown with what removing them cuts; the removal is confirmed first and done by this device.
  const cutView = (device: string) => flowView(familyHost.waitingFor(cutId(device)));
  const cuts = $derived(familyHost.cuts);
  /** What a child wrote on a device being removed couldn't be confirmed, so nothing is removed yet (02 §4). */
  const writingLost = (device: string): boolean => /^child-writing-/.test(familyHost.waitingFor(cutId(device))?.detail ?? '');
  // Removed, while a vault this person writes in is still on keys it has (04 §6): the screen says that it isn't finished, and never "Removed", until the new ones count.
  const reading = $derived<ReadonlySet<string>>(live.value && profile && profile.role !== 'child' ? stillReading(live.value, profile.person) : new Set());
  const done = $derived(familyHost.cutDone.flatMap((c) => people.find((m) => m.pubkey === c) ?? []).map((m) => ({ name: m.name, reads: [...reading].some((d) => live.value?.ledger.devices.get(d)?.person === m.pubkey) })));
  // Items a recovery cut from a retired device of this person (spec 15 §4): counted from the live snapshot, so the line follows a batch that arrives later. Done is kept on this device per
  // retired device and per count (holes.ts): it shows again only if that device's count grows. Nothing shows until what was dismissed has been read.
  let holesDone = $state.raw<HolesDone | null>(null);
  $effect(() => {
    const db = shell.db, id = profile?.id;
    if (db === null || id === undefined) return;
    let stale = false;
    void readHolesDone(db, id).then((d) => { if (!stale) holesDone = d; }, () => { if (!stale) holesDone = {}; });
    return () => { stale = true; };
  });
  const holes = $derived(live.value && profile && holesDone !== null ? holesToShow(cutAway(live.value, profile.person), holesDone) : []);
  async function holesOk(): Promise<void> {
    const db = shell.db;
    if (db === null || profile === null) return;
    try { holesDone = await markHolesDone(db, profile.id, holes); } catch (e) { console.error(e); }
  }
  // Removing one of this person's own devices: why it could not start, and which one is under way.
  let removeProblem = $state<{ device: string; text: string } | null>(null);
  const removing = $derived(familyHost.deviceRemoval?.device ?? null);
  // Which of this person's devices offer Remove: bound to them and not removed for good (a device that only removed itself is still offered, 02 §4).
  const removable = $derived(live.value && profile ? removableDevices(live.value, profile.person, profile.device) : []);
  // Removed, but the identity's own removal isn't stored yet (02 §4): said on the row until it is.
  const unfinished = $derived([...(removing === null ? [] : [removing]), ...(live.value && profile && profile.role !== 'child' ? unsignedChildRemovals(live.value, profile.device, profile.person) : [])]);
  // Removed, and only the identity's own removal is missing: this person's own device, or a child's they are linked to, whichever device removed it. It is finished from the row (02 §4).
  const finishable = (device: string): boolean => {
    const bound = live.value?.ledger.devices.get(device);
    if (!live.value || !profile || profile.role === 'child' || !bound || bound.cut === null || unfinished.includes(device)) return false;
    return bound.person === profile.person ? unsignedForGood(live.value, profile.person, device)
      : profile.role === 'guardian' && live.value.ledger.identityCuts(device, bound.person).length === 0 && live.value.ledger.record.children.some((c) => c.pubkey === bound.person && c.links.some((l) => l.guardian === profile.person));
  };
  const removedHere = $derived(familyHost.devicesRemoved);
  // Removed without new keys, as after a restore or a new sign-in (04 §6): this device makes them by itself. Until it has begun, the row says that the removed device can still read.
  const stillReads = $derived(live.value && profile && profile.role !== 'child' ? rootsOwed(live.value, profile.person, profile.device)?.devices ?? [] : []);
  const clock = liveClock();
  // That removal is taken up without a press, so what the screen knows of it is read again when it shows.
  const underWay = $derived(shell.snap.sessionState?.scheduler.waiting.some((w) => w.what === DEVICE_REMOVAL_FLOW) === true);
  $effect(() => { if (underWay && removing === null) void familyHost.refresh(); });
  // A guardian removes a child's own device (mode 2, a link from the child; 02 §4, 04 §6, M4 task 10): confirmed first; the child's and this guardian's keys
  // then move on, delivered only to the devices still bound. A child's profile on this device is removed as a profile instead.
  const childRemovable = (device: string): boolean => live.value !== null && profile !== null && profile.role === 'guardian'
    && chosenChildDevice(live.value, profile.person, device, new Set(byDevice.keys())) !== null;
  // The devices the removed one had brought in can be removed from its row too, in the way each is removed from its own.
  const mayRemove = (device: string): boolean => removable.includes(device) || childRemovable(device);
  const removeAny = (device: string): void => { if (removable.includes(device)) void remove(device); else void familyHost.removeOldDevice(device); };
  // This device's own session key, from its KeyStore; read again when the connection changes.
  let ownSession = $state<string | null>(null);
  const session = $derived(shell.snap.session);
  const signer = $derived(shell.snap.sessionState?.signer);
  // Over My Signet on this phone (NIP-55) there is no connection to look for under Connections, so this device's hint says so (signerWords). Another device's own signer is not known here.
  const nip55 = $derived(shell.snap.sessionState?.signerLink === 'nip55');
  $effect(() => {
    void signer;
    const open = session;
    let alive = true;
    void (open?.signingSessionKey() ?? Promise.resolve(null)).then((key) => { if (alive) ownSession = key; }, () => { if (alive) ownSession = null; });
    return () => { alive = false; };
  });
  const ownRows = $derived(live.value && profile ? devices(live.value, profile.person, profile.device) : []);
  const nameOf = (device: string): string | null => {
    const row = ownRows.find((d) => d.device === device);
    return row ? signetName(ownRows, row, ownSession) : null;
  };
  const labelOf = (device: string): string => {
    const row = live.value && profile ? devices(live.value, profile.person, profile.device).find((d) => d.device === device) : undefined;
    return row?.label ?? t('devices.unnamed');
  };
  async function remove(device: string): Promise<void> {
    removeProblem = null;
    let r: Awaited<ReturnType<typeof familyHost.removeDevice>>;
    try {
      r = await familyHost.removeDevice(device);
    } catch {
      removeProblem = { device, text: t('devices.remove.problem.generic') };
      return;
    }
    if (r.ok) return;
    if (r.reason === 'missing-keys') {
      removeProblem = { device, text: t('devices.remove.problem.missingKeys', { names: new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(r.names) }) };
      return;
    }
    const why: MessageId =
      r.reason === 'running' ? 'devices.remove.problem.running'
      : r.reason === 'no-root' ? 'devices.remove.problem.noRoot'
      : r.reason === 'not-bound' ? 'devices.remove.problem.notBound'
      : r.reason === 'read-only' ? 'devices.remove.problem.readOnly'
      : 'devices.remove.problem.generic';
    removeProblem = { device, text: t(why) };
  }
</script>

<svelte:head>
  <title>{t('settings.devices')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t('settings.devices')}</h1>
<p class="lede">{t('devices.intro')}</p>
{#if waitsFor !== null}<p role="status">{waitsFor.pubkey === profile?.person ? t('devices.waitsForYou') : t('devices.waitsForListing', { name: waitsFor.name })}</p>{/if}
{#if familyHost.waitingFor(LIST_DEVICE_FLOW)?.detail === 'answer-not-saved'}<FlowStatus id={LIST_DEVICE_FLOW} />{/if}
{#if familyHost.waitingFor(DEVICE_REMOVAL_FLOW)?.detail === 'removal-unread'}<FlowStatus id={DEVICE_REMOVAL_FLOW} />{/if}

{#if live.value && sync.status.kind === 'ready'}<DevicesStatus snapshot={live.value} transport={sync.status.transport} />{/if}

{#if cuts.length > 0 || done.length > 0}
  <section aria-labelledby="dev-cut-h">
    <h2 id="dev-cut-h">{t('devices.cut.title')}</h2>
    {#each cuts as c (c.device)}
      <div class="cut">
        <p>{t('devices.cut.body', { name: c.name })}</p>
        <p class="help">{t('devices.cut.count', { count: String(c.count) })}</p>
        {#if familyHost.cutting.has(c.device) && cutView(c.device) !== null}<FlowStatus id={cutId(c.device)} />{/if}
        {#if cutView(c.device)?.kind !== 'waiting'}
          <div class="row-actions"><button type="button" class="danger" onclick={() => void familyHost.removeOldDevice(c.device)}>{t('devices.cut.action', { name: c.name })}</button></div>
        {/if}
      </div>
    {/each}
    {#each done as { name, reads } (name)}
      {#if reads}<p role="status">{t('devices.cut.reads', { name })}</p>{:else}<p role="status" class="ok">{t('devices.cut.done', { name })}</p>{/if}
      <p><a href="/settings/this-device">{t('devices.cut.again', { name })}</a></p>
    {/each}
  </section>
{/if}

{#each removedHere as device (device)}
  <RemovedDeviceStatus name={labelOf(device)} reads={reading.has(device)} />
  {@const npub = nameOf(device)}
  <p class="help">{npub === null ? t('devices.disconnectUnknown') : t('devices.disconnect', { npub })}</p>
{/each}

{#if holes.length > 0}
  <section aria-labelledby="dev-hole-h">
    <h2 id="dev-hole-h">{t('devices.hole.title')}</h2>
    <ul class="plain">
      {#each holes as h (h.device)}
        <li>{t('devices.hole.line', { count: String(h.count) })}</li>
      {/each}
    </ul>
    <div class="row-actions"><button type="button" onclick={() => void holesOk()}>{t('common.done')}</button></div>
  </section>
{/if}

{#if live.value === null || profile === null}
  <p role="status">{t('common.loading')}</p>
{:else}
  {#each shown as person (person.pubkey)}
    {@const rows = devices(live.value, person.pubkey, profile.device)}
    <section aria-labelledby="dev-{person.pubkey}">
      <h2 id="dev-{person.pubkey}" data-colour={person.colour}><PersonCounter colour={person.colour} /> {person.name}</h2>
      {#if rows.length === 0}
        <p>{t('devices.none')}</p>
      {:else}
        <ul class="plain rows">
          {#each rows as d (d.device)}
            {@const row = byDevice.get(d.device)}
            {@const owes = removing !== d.device ? stillReads.find((one) => one.device === d.device) : undefined}
            {@const unconfirmed = d.isThis ? null : waitsForListing(live.value, person.pubkey, d.device)}
            <li>
              <span class="row-main">
                <span class="row-name">{d.label ?? t('devices.unnamed')}</span>
                {#if d.platform}<span class="row-meta">{d.platform === 'web' ? t('devices.platformWeb') : d.platform === 'android' ? t('devices.platformAndroid') : d.platform === 'desktop' ? t('devices.platformDesktop') : d.platform}</span>{/if}
              </span>
              <span class="row-meta">
                {#if d.isThis}{t('devices.thisOne')}{:else if d.status === 'removed'}{t(unfinished.includes(d.device) || reading.has(d.device) ? 'devices.removedUnfinished' : 'devices.removed')}{/if}
              </span>
              {#if person.role === 'child'}
                <span class="row-meta npub">{d.npub}</span>
              {:else}
                {@const npub = signetName(rows, d, ownSession)}
                {#if d.status === 'removed'}
                  <p class="help row-note">{npub === null ? t('devices.disconnectUnknown') : t('devices.disconnect', { npub })}</p>
                {:else if d.status === 'active'}
                  <p class="help row-note">{npub !== null ? t('devices.signetName', { npub }) : d.isThis && shell.snap.sessionState?.signerCleared != null ? t('devices.signetNeedsConnecting') : t(signerWords('devices.signetUnknown', d.isThis && nip55))}</p>
                {/if}
              {/if}
              {#if d.status === 'removed'}
                <AfterRemoval snapshot={live.value} device={d.device} me={profile.device} busy={removing !== null} signet={person.role !== 'child'} {mayRemove} remove={removeAny}
                  unsigned={live.value.ledger.identityCuts(d.device, person.pubkey).length === 0} here={unfinished.includes(d.device)}
                  finish={finishable(d.device) ? 'here' : person.pubkey === profile.person ? 'elsewhere' : null} />
              {/if}
              {#if owes}<StillReads snapshot={live.value} person={person.pubkey} me={profile.device} device={labelOf(d.device)} since={owes.at} now={clock.value.nowSec} removable={removing === null && removable.includes(d.device)} />{:else if d.status === 'removed' && reading.has(d.device)}<p class="help row-note" role="status">{t(personal('devices.stillReads.until', 'solo.devices.stillReads.until'), { device: d.label ?? t('devices.unnamed') })}</p>{/if}
              {#if !d.isThis && countsAgain(live.value, d.device) && !familyHost.deviceRemoval?.stay.some((one) => one.device === d.device)}<p class="problem row-note">{t('devices.countsAgain')}</p>{/if}
              {#if unconfirmed !== null}<p class="help row-note">{unconfirmed.pubkey === profile.person ? t('devices.unconfirmedYou') : t('devices.unconfirmed', { name: unconfirmed.name })}</p>{/if}
              {#if removing === d.device && familyHost.deviceRemoval}
                {#if familyHost.removalWaits[d.device]}<RemovalWaits snapshot={live.value} device={d.device} {messages} />{:else if familyHost.waitingFor(DEVICE_REMOVAL_FLOW)?.detail !== 'stay-not-signed'}<div class="row-note"><FlowStatus id={DEVICE_REMOVAL_FLOW} /></div>{/if}
                <StayUnconfirmed snapshot={live.value} removal={familyHost.deviceRemoval} me={profile.device} person={profile.person} />
                <RemovalSigner snapshot={live.value} removal={familyHost.deviceRemoval} />
              {/if}
              {#if person.pubkey === profile.person && profile.role !== 'child' && !d.isThis && removable.includes(d.device)}
                {#if removeProblem?.device === d.device}<p class="problem row-note" role="alert">{removeProblem.text}</p>{/if}
                <div class="row-actions">
                  <button type="button" class="danger" disabled={removing !== null && !(familyHost.removalWaits[removing]?.kind === 'keys' && rootsToFollowOf(familyHost.deviceRemoval, live.value, d.device).length > 0)} onclick={() => void remove(d.device)}>{t('devices.remove.action')}</button>
                </div>
              {/if}
              {#if finishable(d.device) && !(familyHost.cutting.has(d.device) && cutView(d.device)?.kind === 'waiting')}
                {#if person.role !== 'child' && removeProblem?.device === d.device}<p class="problem row-note" role="alert">{removeProblem.text}</p>{/if}
                <div class="row-actions"><button type="button" disabled={removing !== null} onclick={() => { if (person.role === 'child') void familyHost.removeOldDevice(d.device); else void remove(d.device); }}>{t('devices.remove.finish')}</button></div>
              {/if}
              {#if person.role === 'child' && !row && (childRemovable(d.device) || familyHost.cutting.has(d.device) || unfinished.includes(d.device))}
                {#if familyHost.removalWaits[d.device]}<RemovalWaits snapshot={live.value} device={d.device} {messages} />{:else if writingLost(d.device)}<ChildWritingRefused device={d.device} name={person.name} count={unbatchedCount(live.value, d.device, person.pubkey)} stuck={familyHost.waitingFor(cutId(d.device))?.detail === 'child-writing-stuck'} />{:else if familyHost.cutting.has(d.device) && cutView(d.device) !== null}<div class="row-note"><FlowStatus id={cutId(d.device)} /></div>{/if}
                {#if writingLost(d.device)}<!-- both ways on are offered above -->{:else if unfinished.includes(d.device) && cutView(d.device)?.kind !== 'waiting'}
                  <div class="row-actions"><button type="button" class="quiet" onclick={() => void familyHost.removeOldDevice(d.device)}>{t('devices.remove.finish')}</button></div>
                {:else if childRemovable(d.device) && cutView(d.device)?.kind !== 'waiting'}
                  <div class="row-actions"><button type="button" class="danger" onclick={() => void familyHost.removeOldDevice(d.device)}>{t('devices.remove.action')}</button></div>
                {/if}
              {/if}
              {#if profile.role === 'guardian' && row && row.role === 'child' && d.status === 'active'}
                <div class="row-actions"><RemoveChildProfile profile={row} /></div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/each}
{/if}

<style>
  .row-note {
    flex: 1 1 100%;
    margin: 0;
  }
  .npub {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  h2 {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
</style>
