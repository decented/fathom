<script lang="ts">
  import VerifyScreen from '$lib/ui/proof/VerifyScreen.svelte';

  // The verify screen (spec 10 §5, 15 §7): a bare route (no sign-in, no profile), so anyone can check an evidence bundle. Nothing is fetched until the person presses "Check online".
</script>

<VerifyScreen />
