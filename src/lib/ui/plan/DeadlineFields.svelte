<script lang="ts">
  import { t } from '../t';
  import type { DeadlineKind } from './forms';

  // A deadline (spec 08 §1): a kind, a date and an optional time. The quick form asks for a date first and the kind only once there is one.
  let {
    kind = $bindable(),
    date = $bindable(),
    time = $bindable(),
    quick = false,
    prefix,
  }: { kind: DeadlineKind; date: string; time: string; quick?: boolean; prefix: string } = $props();
</script>

{#if quick}
  <div class="plan-field">
    <label for={`${prefix}-date`}>{t('plan.deadline')}</label>
    <input id={`${prefix}-date`} type="date" bind:value={date} />
  </div>
  {#if date !== ''}
    <div class="plan-field">
      <label for={`${prefix}-kind`}>{t('plan.deadlineKind')}</label>
      <select id={`${prefix}-kind`} bind:value={kind}>
        <option value="hard">{t('plan.kindHard')}</option>
        <option value="soft">{t('plan.kindSoft')}</option>
      </select>
    </div>
  {/if}
{:else}
  <div class="plan-field">
    <label for={`${prefix}-kind`}>{t('plan.deadlineKind')}</label>
    <select id={`${prefix}-kind`} bind:value={kind}>
      <option value="none">{t('plan.kindNone')}</option>
      <option value="hard">{t('plan.kindHard')}</option>
      <option value="soft">{t('plan.kindSoft')}</option>
    </select>
  </div>
  {#if kind !== 'none'}
    <div class="plan-field">
      <label for={`${prefix}-date`}>{t('plan.date')}</label>
      <input id={`${prefix}-date`} type="date" bind:value={date} required />
    </div>
    <div class="plan-field">
      <label for={`${prefix}-time`}>{t('plan.time')}</label>
      <input id={`${prefix}-time`} type="time" bind:value={time} />
    </div>
  {/if}
{/if}
