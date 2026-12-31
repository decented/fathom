<script lang="ts">
  import type { MessageId } from '../t';
  import { lockWords } from './lock-words';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { setLock } from './applock';
  import TrialNotice from '../android/TrialNotice.svelte';
  import LockForm from './LockForm.svelte';

  // Spec 15 §3 "Making a child profile": the guardian's own app lock comes first, before any child key is made or escrowed, because that profile holds every
  // child's keys. Asked for here, and then the thing that needed it carries on (`onset`).
  let { name, oncancel, onset }: { name: string; oncancel: () => void; onset: () => Promise<void> } = $props();

  async function submit(v: { current: string; next: string; kind: 'pin' | 'passphrase' }): Promise<MessageId | null> {
    return shell.ordinary(async () => {
      const profile = shell.snap.profile;
      const ks = profile ? shell.keyStore(profile.id) : null;
      const db = shell.db, across = shell.lockChange;
      if (!profile || !ks || !db || !across) return 'lock.form.error';
      const r = await setLock(ks, db, profile.id, v.next, v.kind, across);
      if (!r.ok) return r.reason === 'weak' ? (v.kind === 'pin' ? 'lock.form.weakPin' : 'lock.form.weakPassphrase') : r.reason === 'busy' ? 'lock.form.busy' : 'lock.form.error';
      await shell.refreshProfile();
      await onset();
      return null;
    });
  }
</script>

<section class="notice" aria-labelledby="lockfirst-h">
  <h3 id="lockfirst-h">{t('family.lockFirst.title')}</h3>
  <p>{t('family.lockFirst.body', { name })}</p>
  {#if import.meta.env.VITE_FATHOM_TARGET === 'android'}<TrialNotice kind="lock" />{:else}<p>{t(lockWords('lock.pinProtects'))}</p>{/if}
  <LockForm mode="set" idPrefix="lockfirst" {submit} {oncancel} label={t('family.lockFirst.action')} />
</section>
