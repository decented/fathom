<script lang="ts">
  import ReloadButton from '../shell/ReloadButton.svelte';
  import { t } from '../t';
  import type { BootProblem } from '../shell/boot';
  import TryList from './TryList.svelte';

  // The app could not start (M2 final review F2): the device database would not open, or another tab still holds it. Said plainly, with what to try
  // (spec 01 §4: stop with a message, never loop silently). Nothing is erased.
  let { problem }: { problem: BootProblem } = $props();
  const REASON = { blocked: 'boot.reason.blocked', version: 'boot.reason.version', storage: 'boot.reason.storage', waiting: 'boot.reason.waiting', unknown: 'boot.reason.unknown' } as const;
</script>

<main class="boot">
  <h1>{t('boot.title')}</h1>
  <p role="alert">{t(REASON[problem])}</p>
  <p>{t('boot.safe')}</p>
  <TryList {problem} />
  <ReloadButton update={problem === 'version'} />
</main>

<style>
  .boot {
    max-width: 30rem;
    margin: 0 auto;
    padding: 3rem 1rem;
  }
</style>
