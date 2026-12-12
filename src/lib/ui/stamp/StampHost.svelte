<script lang="ts">
  import { untrack } from 'svelte';
  import { shell } from '../shell/shell.svelte';
  import { stampHost } from './host.svelte';

  // Runs the timestamp service while a profile is open (M7 finish, D6: no background work).
  const current = $derived(shell.snap.screen === 'open' ? shell.snap.session : null);
  $effect(() => {
    const session = current;
    if (session === null || session.closed) { stampHost.stop(); return; }
    untrack(() => stampHost.start(session));
    return () => stampHost.stop();
  });
</script>
