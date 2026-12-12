<script lang="ts">
  import { t } from '../t';
  import { qrPath } from './qr';

  // The sign-in code (spec 01 §2). A QR must be dark modules on a light ground whatever the theme, or phone cameras cannot read it, so these two
  // colours are fixed on purpose and are not theme tokens.
  let { value, describedby, label }: { value: string; describedby?: string; label?: string } = $props();

  const code = $derived(qrPath(value));
</script>

<svg class="qr" viewBox="0 0 {code.size} {code.size}" role="img" aria-label={label ?? t('setup.signin.qrLabel')} aria-describedby={describedby} shape-rendering="crispEdges">
  <rect width={code.size} height={code.size} fill="#ffffff" />
  <path d={code.path} fill="#000000" />
</svg>

<style>
  .qr {
    display: block;
    width: min(100%, 18rem);
    height: auto;
    margin: 1rem auto;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
</style>
