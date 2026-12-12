<script lang="ts">
  import { untrack } from 'svelte';
  import { shell } from '../shell/shell.svelte';
  import { reminderHost } from './host.svelte';

  const current = $derived(shell.snap.screen === 'open' ? shell.snap.session : null);
  $effect(() => {
    const session = current;
    if (session === null || session.closed) { reminderHost.stop(); return; }
    untrack(() => reminderHost.start(session));
    return () => reminderHost.stop();
  });
</script>
