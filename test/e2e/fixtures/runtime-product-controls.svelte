<script lang="ts">
  import type { ProfileSession } from '../../../src/lib/app/runtime';
  import type { SyncStatusState } from '../../../src/lib/app/sync-status';
  import SyncNetwork from '../../../src/lib/ui/settings/SyncNetwork.svelte';
  let { session }: { session: ProfileSession } = $props();
  let snapshot = $state.raw(session.snapshot());
  let status = $state.raw<SyncStatusState>(session.syncStatus());
  $effect(() => {
    const offSnapshot = session.subscribeSnapshot(value => { snapshot = value; });
    const offStatus = session.subscribeSyncStatus(value => { status = value; });
    return () => { offSnapshot(); offStatus(); };
  });
</script>

<h1>Runtime network sync</h1>
<SyncNetwork {session} mode={snapshot?.ledger.record.storage.mode ?? 1} {status} />
