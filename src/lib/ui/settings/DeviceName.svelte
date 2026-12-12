<script lang="ts">
  import { personal } from './personal-words';
  import { devices } from '../../views';
  import { type SaveProblem, saveProblem } from '../log/errors';
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import SaveProblemText from './SaveProblemText.svelte';
  import { DEVICE_LABEL_MAX, renameDeviceRequest } from './requests';

  // Renaming this device (plan Task 8 hand-off; spec 02 §4 device list): an edit of the `device` fact's label, which every device of the family then shows.
  const live = liveSnapshot();
  const profile = $derived(shell.snap.profile);
  const readOnly = $derived(shell.editsHeld);
  const current = $derived.by(() => {
    const snap = live.value;
    if (!snap || !profile) return null;
    return devices(snap, profile.person, profile.device).find((d) => d.isThis)?.label ?? null;
  });

  let value = $state('');
  let seen = $state<string | null>(null);
  $effect(() => {
    // Follow the saved label until the person starts typing a different one.
    if (current !== seen) {
      seen = current;
      value = current ?? '';
    }
  });
  let status = $state<'saved' | SaveProblem | null>(null);
  let invalid = $state(false);

  async function onsubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    status = null;
    const name = value.trim();
    invalid = name.length < 1 || name.length > DEVICE_LABEL_MAX;
    const fathom = shell.snap.session?.fathom();
    const snap = fathom?.snapshot() ?? null;
    if (invalid || !fathom || !snap || !profile) return;
    const req = renameDeviceRequest(snap, profile.person, profile.device, name);
    if (req === null) {
      status = 'saved';
      return;
    }
    try {
      const r = await fathom.save(req);
      status = r.ok ? 'saved' : saveProblem(r);
    } catch {
      status = { id: 'errors.saveFailed' };
    }
  }
</script>

{#if profile && current !== null}
  <section aria-labelledby="devname-h">
    <h2 id="devname-h">{t('settings.deviceName.title')}</h2>
    <form {onsubmit} novalidate>
      <div class="field">
        <label for="device-name">{t('settings.deviceName.label')}</label>
        <input id="device-name" type="text" bind:value maxlength={DEVICE_LABEL_MAX} disabled={readOnly} aria-describedby="device-name-help" aria-invalid={invalid ? 'true' : undefined} />
        <p id="device-name-help" class="help">{t(personal('settings.deviceName.help', 'solo.settings.deviceName.help'))}</p>
        {#if invalid}<p class="problem" role="alert">{t('settings.deviceName.invalid')}</p>{/if}
      </div>
      <div class="actions">
        <button type="submit" disabled={readOnly}>{t('common.save')}</button>
      </div>
      <p role="status" class="ok">{#if status === 'saved'}{t('settings.deviceName.saved')}{:else if status}<SaveProblemText problem={status} />{/if}</p>
    </form>
  </section>
{/if}
