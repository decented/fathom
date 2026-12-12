<script lang="ts">
  import { usesServiceWorker } from '../../platform/target';
  import { t } from '../t';
  import { rearmInFrame, reloadToUpdate, type ReloadStatus } from './reload';

  // The Reload button of the boot screens. With `update`, it takes the waiting new version over first and says so while that goes on, re-arming a takeover the browser
  // dropped (reload.ts); without, it is a plain reload.
  // With `to`, a plain Reload loads that path as a new document in place of this page (`location.replace`, which is not parked in the back/forward cache as `assign` is, and leaves no entry for Back to return to).
  let { update, to }: { update: boolean; to?: string } = $props();
  let status = $state<ReloadStatus | null>(null);

  function press(): void {
    if (!update) return to === undefined ? location.reload() : location.replace(to);
    status = null;
    void reloadToUpdate({ serviceWorker: usesServiceWorker ? navigator.serviceWorker : undefined, reload: () => location.reload(), rearm: () => rearmInFrame(), onStatus: (s) => (status = s) });
  }
</script>

<div class="actions">
  <button type="button" class="primary" disabled={status === 'updating'} onclick={press}>{t('boot.reload')}</button>
</div>
<p role="status">{status === 'updating' ? t('boot.updating') : status === 'stuck' ? t('boot.updating.stuck') : ''}</p>

<style>
  .actions {
    display: flex;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
</style>
