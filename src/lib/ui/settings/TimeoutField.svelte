<script lang="ts">
  import type { MessageId } from '../t';
  import { t } from '../t';

  // A whole number of minutes for a device setting (spec 05 §4, 15 §3-§4): saved when the person presses Save, with the result said in a live region.
  let {
    id,
    label,
    help,
    minutes,
    save,
  }: {
    id: string;
    label: string;
    help: string;
    minutes: number;
    /** Saves the value; returns false when it was refused. */
    save: (minutes: number) => Promise<boolean>;
  } = $props();

  let value = $state(0);
  $effect(() => {
    value = minutes;
  });
  let status = $state<MessageId | null>(null);
  let invalid = $state(false);

  async function onsubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const n = Number(value);
    invalid = !Number.isInteger(n) || n < 1 || n > 1440;
    status = null;
    if (invalid) return;
    status = (await save(n)) ? 'settings.timeout.saved' : 'settings.timeout.failed';
  }
</script>

<form {onsubmit} novalidate>
  <div class="field">
    <label for={id}>{label}</label>
    <input {id} type="number" min="1" max="1440" step="1" bind:value aria-describedby="{id}-help" aria-invalid={invalid ? 'true' : undefined} />
    <p id="{id}-help" class="help">{help}</p>
    {#if invalid}<p class="problem" role="alert">{t('settings.timeout.invalid')}</p>{/if}
  </div>
  <div class="actions">
    <button type="submit">{t('common.save')}</button>
  </div>
  <p role="status" class="ok">{status ? t(status) : ''}</p>
</form>
