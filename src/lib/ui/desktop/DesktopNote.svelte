<script lang="ts">
  import { t } from '../t';

  // The desktop app's own sentences (spec 14 §5, 15 §4). Only the desktop build loads this component (each caller imports it dynamically inside a branch
  // that compares the build target inline), so the message registry puts these messages in no other target's bundle.
  const { which }: { which: 'keychainUnavailable' | 'keychainMismatch' | 'noKeychain' | 'childDeviceSetup' | 'noCamera' } = $props();
</script>

{#if which === 'keychainUnavailable'}<p>{t('profile.keychainUnavailable')}</p>
{:else if which === 'keychainMismatch'}<p>{t('profile.keychainMismatch')}</p>
{:else if which === 'noKeychain'}<p class="help">{t('lock.desktopNoKeychain')}</p>
{:else if which === 'noCamera'}<p class="help">{t('setup.device.desktopNoCamera')}</p>
{:else}<p class="help">{t('setup.child.desktopUnavailable')}</p>{/if}
