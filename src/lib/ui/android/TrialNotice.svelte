<script lang="ts">
  import type { ProfileRow } from '../../app/profiles';
  import { SIGNER_RELAYS } from '../../app/signer-relays';
  import { m } from '../../paraglide-android/messages.js';
  import { activeStyle, DEFAULT_STYLE, isStyle } from '../style';
  let { kind = 'scope', role }: { role?: ProfileRow['role']; kind?: 'scope' | 'privacy' | 'reminders' | 'unsupported' | 'lock' | 'signers' | 'signetLink' } = $props();
  // A separate platform catalogue keeps optional native copy out of the web's
  // complete initial catalogue. The same t() boundary supplies all visible text.
  const t = (id: keyof typeof m, inputs: Record<string, unknown> = {}): string => {
    const selected = activeStyle.get();
    const message = m[id] as (inputs: Record<string, unknown>) => string;
    return message({ ...inputs, style: isStyle(selected) ? selected : DEFAULT_STYLE });
  };
  const ids = { scope: 'trial.scope', privacy: 'trial.privacy', reminders: 'trial.reminders', unsupported: 'trial.unsupported', lock: 'trial.lock', signers: 'trial.signers', signetLink: 'where.signetLink' } as const;
  // The signer relays are the build's own list (`SIGNER_RELAYS`), read here and not written into the wording, so a private build names its own (position gap 3).
  const relays = $derived(SIGNER_RELAYS.join(', '));
</script>

<p class="help">{t(kind === 'signetLink' && role === 'child' ? 'where.signetChildLink' : ids[kind], kind === 'signers' ? { relays } : {})}</p>
