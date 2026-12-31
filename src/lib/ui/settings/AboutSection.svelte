<script lang="ts">
  import { focusOnMount } from '../setup/focus';
  import { t } from '../t';
  import { lockWords } from './lock-words';
  import { APP_VERSION, SOURCE_COMMIT, SOURCE_REPO, shownCommit } from './about';
  import { DEPENDENCY_LICENCES, FATHOM_LICENCE, moreLicencesKey, type DependencyLicence } from './licences';
  import { loadShipped } from './notices';
  import { buildTarget } from '../../platform/target';
  import TrialNotice from '../android/TrialNotice.svelte';
  import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
  import { storageView } from '../../views';
  import { shell } from '../shell/shell.svelte';
  import { localSettingsState } from './local-state.svelte';
  import { signerHere } from './signer-here';
  import LookForSync from './LookForSync.svelte';
  import WhereDataGoes from './WhereDataGoes.svelte';

  // About (spec 15 §5): the version, the licences, the source repository and a privacy summary in plain words. Everyone has it, a child included.
  // What leaves the device is said per storage mode, naming the signer relays and the family's servers (spec 14 §10).
  const live = localSettingsState();
  const profile = $derived(shell.snap.profile);
  // Spec 14 §10: the Signet line is true only where something signs on this device (not where every profile is a child's).
  const signs = $derived(signerHere(profile, shell.snap.profiles));
  // The packages listed are the ones this build ships, read from the notices the build wrote (`loadShipped`); undefined until read, null when the record cannot be read (a development server, or a web copy opened offline for the first time).
  let shipped = $state<DependencyLicence[] | null | undefined>(undefined);
  $effect(() => {
    let alive = true;
    void loadShipped(DEPENDENCY_LICENCES).then((value) => { if (alive) shipped = value; });
    return () => { alive = false; };
  });
  const storage = $derived(live.snapshot && profile ? storageView(live.snapshot, profile.person, browserEndpointCodec) : null);
</script>

<svelte:head>
  <title>{t('settings.about')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t('settings.about')}</h1>

<section aria-labelledby="ab-version">
  <h2 id="ab-version">{t('about.version')}</h2>
  <p>{t('app.name')} {APP_VERSION}</p>
  {#if shownCommit(SOURCE_COMMIT)}<p class="help">{t('about.build', { commit: shownCommit(SOURCE_COMMIT) ?? '' })}</p>{/if}
</section>

<section aria-labelledby="ab-privacy">
  <h2 id="ab-privacy">{t('about.privacy')}</h2>
  <ul class="plain">
    <li>{t('about.privacy.device')}</li>
    <li>{t('about.privacy.noServer')}<WhereDataGoes {storage} leftRelays={live.leftRelays} /></li>
    {#if signs}<li>{t('about.privacy.signet')}</li>{/if}
    <li>{t('about.privacy.export')}</li>
    <li>{#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice kind="privacy" />{:else}{t(lockWords('about.privacy.lock'))}{/if}</li>
  </ul>
</section>

<!-- A child has no Sync page (spec 15 §5): what an adult finds there to bring sync back (spec 05 §1) stands here, beside the relays it names. -->
{#if shell.snap.profile?.role === 'child'}<LookForSync />{/if}

<section aria-labelledby="ab-licences">
  <h2 id="ab-licences">{t('about.licences')}</h2>
  <p>{t('about.licences.own', { licence: FATHOM_LICENCE })}</p>
  {#if shipped === null}
    <p>{t('about.licences.unavailable')}</p>
  {:else if shipped !== undefined}
    <p>{t('about.licences.others')}</p>
    <ul class="plain rows">
      {#each shipped as d (d.name)}
        <li><span class="row-name">{d.name}</span> <span class="row-meta">{d.licence}</span></li>
      {/each}
    </ul>
  {/if}
  <p class="help">{t(moreLicencesKey(buildTarget))}</p>
  <p><a href="/settings/about/notices">{t('about.licences.read')}</a></p>
  <p>{t('about.licences.fonts')}</p>
</section>

<section aria-labelledby="ab-source">
  <h2 id="ab-source">{t('about.source')}</h2>
  {#if SOURCE_REPO}
    <p><a href={SOURCE_REPO} target="_blank" rel="noopener noreferrer">{SOURCE_REPO}</a></p>
  {:else}
    <p>{t('about.source.none')}</p>
  {/if}
</section>
