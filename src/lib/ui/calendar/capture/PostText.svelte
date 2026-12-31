<script lang="ts">
  import { t } from '../../t';
  /** The text a repeat was read from, to check it against (spec 09 §12). */
  let { post }: { post: string } = $props();
</script>

<details><summary>{t('capture.showPost')}</summary><p>{post}</p></details>

<style>
  summary { display:flex; align-items:center; min-height:var(--target); cursor:pointer; text-decoration:underline; }
  p { margin:0; white-space:pre-wrap; overflow-wrap:anywhere; }
</style>
