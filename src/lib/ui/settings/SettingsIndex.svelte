<script lang="ts">
  import { shell } from '../shell/shell.svelte';
  import { focusOnMount } from '../setup/focus';
  import { t } from '../t';
  import { isManaging } from './managing';
  import { sectionsFor } from './sections';

  // The Settings index (spec 15 §5): the sections this person has, each with one line on what it holds.
  const profile = $derived(shell.snap.profile);
  const list = $derived(profile ? sectionsFor(profile.role, isManaging(shell.snap.people, profile.person)) : []);
</script>

<svelte:head>
  <title>{t('settings.title')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusOnMount>{t('settings.title')}</h1>
<nav aria-label={t('settings.sections')}>
  <ul class="index">
    {#if profile && profile.role !== 'child'}
      <li><a href="/settings/device-setup"><span class="index-name">{t('setup.device.source.title')}</span><span class="index-summary">{t('setup.device.source.body')}</span></a></li>
    {/if}
    {#each list as s (s.id)}
      <li>
        <a href={s.href}>
          <span class="index-name">{t(s.label)}</span>
          <span class="index-summary">{t(s.summary)}</span>
        </a>
      </li>
    {/each}
  </ul>
</nav>
