<script lang="ts">
  import { t } from '../t';
  import ConfirmDialog from './ConfirmDialog.svelte';

  // Cancel in the editor (spec 07 §2, §7): go on writing (focused first), finish later with the draft kept, or throw the entry away.
  let { ticked, busy, onstay, onlater, onscrap }: { ticked: boolean; busy: boolean; onstay: () => void; onlater: () => void; onscrap: () => void } = $props();
</script>

<ConfirmDialog title={t('entry.stopTitle')} message={t('entry.stopBody')} note={ticked ? t('editor.ticksStay') : undefined}
  cancelLabel={t('editor.keepWriting')} other={{ label: t('session.discard'), onpress: onscrap }} confirmLabel={t('editor.finishLater')} {busy}
  onconfirm={onlater} oncancel={onstay} />
