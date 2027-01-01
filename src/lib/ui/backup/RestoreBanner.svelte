<script lang="ts">
  import { RESTORE_RECOVER_ID } from '../../app/device-db';
  import type { familyHost } from '../settings/family-host.svelte';
  import { getLocale } from '../../paraglide/runtime.js';
  import { shell } from '../shell/shell.svelte';
  import { type MessageId, t } from '../t';
  import { liveSnapshot } from '../log/live.svelte';
  import StaysRemoved from '../settings/StaysRemoved.svelte';
  import { askedAboutDevice, finishingView } from './finishing';
  import ChildDeviceAsk from './ChildDeviceAsk.svelte';

  // The banner while a restore is finishing, drawn by the signed-in frame. Few openings need it, so it and its words are loaded only then.
  // Spec 01 §4 "Resuming, in detail": until a restored profile's recovery has finished the app says so and holds new saves; what it waits for is named.
  const finishing = $derived(shell.finishingRestore ? finishingView(shell.snap.sessionState?.scheduler.waiting.find((w) => w.what === RESTORE_RECOVER_ID)) : null);
  const live = liveSnapshot();
  const asked = $derived(askedAboutDevice(live.value, shell.snap.profile?.person, shell.snap.profile?.device));
  // The unreadable recovery note's way out (spec 01 §4 "Resuming, in detail"): Stop finishing warns first, then clears the note.
  let confirmingStop = $state(false);
  let stopFailed = $state(false);
  async function stopFinishing(): Promise<void> {
    try {
      const { familyHost } = await import('../settings/family-host.svelte');
      stopFailed = !(await familyHost.stopFinishingRestore());
    } catch (e) {
      console.error(e); // the code could not load
      stopFailed = true;
    }
    confirmingStop = false;
  }
  const list = (names: readonly string[]): string => new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(names);
  // Going on without a relay, with items missing or with another device removed too (spec 02 §2): the yes is for exactly what the banner names now, so a changed banner asks again.
  let confirmingGoOn = $state<string | null>(null);
  let goOnFailed = $state(false);
  async function goOn(shown = confirmingGoOn, remove = false): Promise<void> {
    confirmingGoOn = null;
    const wait = finishing === null ? null : 'wait' in finishing ? finishing.wait : 'gone' in finishing ? finishing.gone : 'staying' in finishing ? finishing.staying : 'child' in finishing ? finishing.child : null;
    if (shown === null || wait === null || JSON.stringify(wait) !== shown) return;
    try {
      const { familyHost } = await import('../settings/family-host.svelte');
      goOnFailed = !(await familyHost.goOnWithRestore(wait.kind === 'child' && remove ? { ...wait, remove } : wait));
    } catch (e) {
      console.error(e); // the code could not load
      goOnFailed = true;
    }
  }
  // The refused-for-good restore's way out (spec 01 §4 "A refusal there offers giving up"): Give this restore up asks first, then `abandonRestore`.
  let confirmingGiveUp = $state(false);
  let giveUpFailed = $state<MessageId | null>(null);
  async function giveUp(): Promise<void> {
    let r: Awaited<ReturnType<typeof familyHost.giveUpFinishingRestore>> | null = null;
    try { const { familyHost } = await import('../settings/family-host.svelte'); r = await familyHost.giveUpFinishingRestore(); } catch { /* shown as the failure below */ }
    confirmingGiveUp = false;
    giveUpFailed = r === null ? 'restore.finishing.giveUpFailed' : r === 'gone' ? null : r === 'too-late' ? 'setup.restore.giveUpRefused' : r === 'open-elsewhere' ? 'setup.restore.problem.openElsewhere' : 'restore.finishing.giveUpFailed';
  }
</script>

{#if finishing}
  <div class="banner" role="status">
    {#if 'child' in finishing}
      {@const shown = JSON.stringify(finishing.child)}
      {#key shown}<ChildDeviceAsk label={finishing.child.label} name={finishing.child.name} held answer={(remove) => void goOn(shown, remove)} />{/key}
      {#if goOnFailed}<p role="alert">{t('restore.finishing.goOnFailed')}</p>{/if}
    {:else}
    {#if finishing.id === 'restore.finishing.waiting' || finishing.id === 'restore.finishing.final'}{t(finishing.id, { reason: t(finishing.reason) })}{:else if 'gone' in finishing}{t(finishing.id, finishing.params)}{:else if 'wait' in finishing}{t(finishing.id, finishing.params)}{#if finishing.others} {t('restore.finishing.others')}{/if}{:else}{t(finishing.id)}{/if}{#if asked !== null} {t('restore.finishing.stillReads', { name: asked })}{/if}
    {/if}
    {#if finishing.retry}<button type="button" onclick={() => shell.retryWork()}>{t('restore.finishing.retry')}</button>{/if}
    {#if 'staying' in finishing}
      {@const shown = JSON.stringify(finishing.staying)}
      <StaysRemoved stay={finishing.staying.names} hidden={finishing.staying.hidden} more={finishing.staying.more?.length} kids={finishing.staying.kids} />
      <button type="button" onclick={() => void goOn(shown)}>{t('restore.finishing.stayGoOn')}</button>
      {#if goOnFailed}<p role="alert">{t('restore.finishing.goOnFailed')}</p>{/if}
    {/if}
    {#if 'wait' in finishing}
      {@const apart = finishing.wait.kind === 'apart'}
      {#if confirmingGoOn === JSON.stringify(finishing.wait)}
        <p>{t(finishing.warning, finishing.params)}</p>
        <button type="button" onclick={() => void goOn()}>{t(apart ? 'restore.apart.yes' : 'restore.finishing.goOnConfirm')}</button>
        <button type="button" onclick={() => (confirmingGoOn = null)}>{t('restore.finishing.stopKeep')}</button>
      {:else}
        <button type="button" onclick={() => { if ('wait' in finishing) confirmingGoOn = JSON.stringify(finishing.wait); }}>{t(apart ? 'restore.finishing.stayGoOn' : 'restore.finishing.goOn')}</button>
      {/if}
      {#if goOnFailed}<p role="alert">{t('restore.finishing.goOnFailed')}</p>{/if}
    {/if}
    {#if 'gone' in finishing}
      {@const again = 'again' in finishing}
      {#if confirmingGoOn === JSON.stringify(finishing.gone)}
        <p>{t(finishing.params.device === '' ? (again ? 'restore.finishing.removeWarningUnnamed' : 'restore.finishing.goneWarningUnnamed') : again ? 'restore.finishing.removeWarning' : 'restore.finishing.goneWarning', finishing.params)}{#if finishing.children.length > 0} {t('restore.finishing.goneChildren', { names: list(finishing.children) })}{/if}</p>
        <button type="button" onclick={() => void goOn()}>{t('restore.finishing.goneConfirm')}</button>
        <button type="button" onclick={() => (confirmingGoOn = null)}>{t(again ? 'restore.finishing.stopKeep' : 'restore.finishing.goneKeep')}</button>
      {:else}
        <button type="button" onclick={() => { if ('gone' in finishing) confirmingGoOn = JSON.stringify(finishing.gone); }}>{t(again ? 'restore.finishing.remove' : 'restore.finishing.gone')}</button>
      {/if}
      {#if goOnFailed}<p role="alert">{t('restore.finishing.goOnFailed')}</p>{/if}
    {/if}
    {#if 'giveUp' in finishing}
      {#if confirmingGiveUp}
        <p>{t('setup.restore.giveUpBody')}</p>
        <button type="button" onclick={() => void giveUp()}>{t('setup.restore.giveUpConfirm')}</button>
        <button type="button" onclick={() => (confirmingGiveUp = false)}>{t('setup.remove.keep')}</button>
      {:else}
        <button type="button" onclick={() => (confirmingGiveUp = true)}>{t('setup.restore.giveUp')}</button>
      {/if}
      {#if giveUpFailed}<p role="alert">{t(giveUpFailed)}</p>{/if}
    {/if}
    {#if 'stop' in finishing}
      {#if confirmingStop}
        <p>{t('restore.finishing.stopWarning')}</p>
        <button type="button" onclick={() => void stopFinishing()}>{t('restore.finishing.stopConfirm')}</button>
        <button type="button" onclick={() => (confirmingStop = false)}>{t('restore.finishing.stopKeep')}</button>
      {:else}
        <button type="button" onclick={() => (confirmingStop = true)}>{t('restore.finishing.stop')}</button>
      {/if}
      {#if stopFailed}<p role="alert">{t('restore.finishing.stopFailed')}</p>{/if}
    {/if}
  </div>
{/if}

<style>
  /* The same rule as the frame's other banners (shell/AppFrame.svelte `.banner`); Svelte scopes each component's styles, so it is repeated here. */
  .banner {
    grid-area: banner;
    padding: 0.75rem 1rem;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-bottom: 1px solid var(--border);
  }
  /* Kept apart, also where they wrap: one of them can't be undone. */
  .banner button {
    margin: 0.5rem 0.5rem 0 0;
  }
</style>
