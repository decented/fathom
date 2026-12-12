<script lang="ts">
  import { inputTransport } from './input-transport';
  import { sourceTransport } from './source-transport';
  import { helloTransport } from './hello-transport';
  import Layout from '../../src/routes/+layout.svelte';
  import Children from './Children.svelte';
</script>
<Layout composition={{ deviceSetupHelloTransport: helloTransport, deviceSetupSourceTransport: sourceTransport, deviceSetupInputTransport: inputTransport }}><Children /></Layout>
