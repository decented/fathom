<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { notInFamily, openableProfiles } from './openable-profiles';
  import PersonCounter from '../PersonCounter.svelte';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import RemovedNotice from '../setup/RemovedNotice.svelte';
  import { deviceSetupReference } from '../setup/device-setup-profile-reference';

  // The profile picker (spec 15 §3): shown at launch and after inactivity when the device has more than one profile.
  // A setup that is not finished is not someone to pick: it has Continue and Remove below (spec 01 §4).
  // A profile whose forgotten-lock re-key is under way cannot be opened meanwhile (spec 15 §4): it is shown with the re-key, to continue, not as someone to pick.
  const pending = $derived(shell.snap.profiles.filter(p => Object.hasOwn(p, 'deviceSetup')));
  const unfinished = $derived(shell.snap.unfinished);
  // One a given-up add left (spec 01 §5) is still someone's to open: it holds what the child wrote. No family is open here to ask, so its mark alone says so.
  const profiles = $derived(openableProfiles(shell.snap));
</script>

<svelte:head><title>{t('profile.pickerTitle')}</title></svelte:head>

<main class="picker">
  <RemovedNotice />
  <h1>{t('profile.pickerTitle')}</h1>
  {#if profiles.length > 0}
    <ul>
      {#each profiles as p (p.id)}
        <li>
          <button type="button" class="person" data-colour={p.colour} onclick={() => void shell.choose(p.id)}>
            <PersonCounter colour={p.colour} />
            <span class="name">{p.name}</span>
            {#if notInFamily(p)}<span class="hint">{t('profile.leftHint')}</span>{/if}
            {#if p.lock !== 'none'}
              <span class="hint">{t('profile.locked')}</span>
            {/if}
          </button>
          {#if p.role === 'child'}<p class="child-space">{t(notInFamily(p) ? 'profile.leftNote' : 'profile.childSpace', { child: p.name })}</p>{/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if pending.length > 0}
    <section aria-labelledby="pending-device-setup-title">
      <h2 id="pending-device-setup-title">{t('setup.device.pending.title')}</h2>
      <ul>
        {#each pending as p (p.id)}
          {@const reference = deviceSetupReference(p)}
          <li class="pending-setup">
            <strong>{p.name}</strong>
            {#if reference}
              <p>{t(reference.removing ? 'setup.device.pending.removing' : 'setup.device.target.pending')}</p>
              <div class="actions">
                {#if !reference.removing}<button type="button" onclick={() => void shell.continueDeviceSetup(reference.profile, reference.reservation)}>{t('common.continue')}</button>{/if}
                <button type="button" onclick={() => void shell.continueDeviceSetup(reference.profile, reference.reservation, true, reference.removing)}>{t('setup.remove.confirm')}</button>
              </div>
            {:else}<p role="alert">{t('setup.device.pending.unreadable')}</p>{/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
  {#if unfinished.length > 0}
    {#await import('../setup/UnfinishedSetups.svelte')}
      <p role="status">{t('common.loading')}</p>
    {:then panel}
      <panel.default setups={unfinished} />
    {:catch}
      <PartFailed />
    {/await}
  {/if}
</main>

<style>
  .picker {
    max-width: 30rem;
    margin: 0 auto;
    padding: 3rem 1rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75rem;
  }
  .person {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: 3.5rem;
    padding: 0.5rem 1rem;
    border: 2px solid var(--person, var(--border));
    text-align: left;
    font-size: 1.125rem;
  }
  .child-space { margin: .25rem .5rem; }
  .name {
    flex: 1;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hint {
    color: var(--text-muted);
    font-size: 0.875rem;
  }
</style>
