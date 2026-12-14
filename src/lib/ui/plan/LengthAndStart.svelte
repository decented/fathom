<script lang="ts">
  import { t } from '../t';
  import { lengthChoices, lengthText } from './length-format';

  // How long a thing takes and when it starts (spec 08 §7, §8). The start may be left empty.
  let { id, minutes = $bindable(), start = $bindable(), startLabel }: { id: string; minutes: number; start: string; startLabel: string } = $props();
</script>

<div class="plan-field">
  <label for={`${id}-length`}>{t('day.howLong')}</label>
  <select id={`${id}-length`} bind:value={minutes}>
    {#each lengthChoices(minutes) as n (n)}<option value={n}>{lengthText(n)}</option>{/each}
  </select>
</div>
<div class="plan-field">
  <label for={`${id}-start`}>{startLabel}</label>
  <input id={`${id}-start`} type="time" bind:value={start} />
</div>
