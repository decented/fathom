<script lang="ts">
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { familyHost } from './family-host.svelte';

  // Under a child's device whose removal has stopped before anything was cut (02 §4 "Closed before it is cut"): My Signet said no to confirming what the child wrote on it, or it couldn't be saved (`stuck`). Both ways on are
  // here: once more, or without it, which is asked about once more. `count`: what no batch covers yet.
  let { device, name, count, stuck }: { device: string; name: string; count: number; stuck: boolean } = $props();
</script>

<div class="row-note">
  <p class="problem" role="alert">{t(stuck ? 'devices.remove.writingStuck' : 'devices.remove.writingRefused', { name, count: String(count) })}</p>
  <div class="row-actions">
    <button type="button" class="primary" onclick={() => shell.retryWork()}>{t('common.retry')}</button>
    <button type="button" class="danger" onclick={() => void familyHost.removeChildAnyway(device)}>{t('devices.remove.anyway')}</button>
  </div>
</div>

<style>
  .row-note {
    flex: 1 1 100%;
  }
  .row-note p {
    margin: 0 0 0.5rem;
  }
</style>
