<script lang="ts">
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { openableProfiles } from '../profile/openable-profiles';
  import { personNames } from '../person-names';
  import { shell } from './shell.svelte';
  import { t } from '../t';
  import { keepWithin, underWay } from './under-way';

  // The question before a hand-over (spec 15 §3). A recording, or a file being made ready, is finished into the draft before the profile closes (spec 07 §7): `confirm` closes it, and
  // the editor with it, so it is called only once that is done, or once the person goes on without it. A lock meanwhile takes this dialog away with the rest of the frame.
  let { confirm, cancel }: { confirm: () => void; cancel: () => void } = $props();
  const profile = $derived(shell.snap.profile);
  const others = $derived(openableProfiles(shell.snap).filter(p => p.id !== profile?.id));
  const people = $derived(others.length > 0 && others.length <= 3 ? personNames(others) : t('profile.handNext'));
  // What the person is asked about. If it ends by itself before they answer, it is still what they are told about.
  let asked = underWay();
  const first = asked?.what;

  let keeping = $state(false);
  let problem = $state<string | null>(null);
  let gone = false;
  $effect(() => () => { gone = true; });

  async function handOver(): Promise<void> {
    if (keeping) return;
    const work = underWay() ?? asked;
    asked = null;
    if (work === null) return confirm();
    keeping = true;
    try {
      const result = await keepWithin(work, shell.after);
      if (gone) return;
      if (result.kept) confirm();
      else problem = result.why ?? t('profile.handTooSlow');
    } catch (e) {
      console.error(e);
      problem = t('drafts.writeFailed');
    } finally {
      keeping = false;
    }
  }

  function without(): void {
    underWay()?.drop();
    confirm();
  }
</script>

{#if profile && problem !== null}
  <ConfirmDialog title={t('profile.handNotKept')} message={problem} cancelLabel={t('editor.leaveStay')} other={{ label: t('profile.handWithout'), onpress: without }}
    confirmLabel={keeping ? t('media.processing') : t('common.retry')} busy={keeping} onconfirm={() => void handOver()} oncancel={cancel} />
{:else if profile}
  <ConfirmDialog title={t('profile.handTitle')}
    message={profile.lock === 'none' ? t('profile.handUnlocked') : others.length ? t('profile.handLocked', { people }) : t('profile.handNoOthers')}
    note={first === 'recording' ? t('profile.handKeepsRecording') : first === 'work' ? t('profile.handKeepsWork') : undefined}
    confirmLabel={keeping ? t('media.processing') : t('profile.switch')} busy={keeping} onconfirm={() => void handOver()} oncancel={cancel} />
{/if}
