<script lang="ts">
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { shell } from '../shell/shell.svelte';
  import { WEEK_DAYS, type WeekDay } from '../shell/week-start';

  // The week-start device setting (spec 05 §4, 08 §3): the day "This week" in the to-do list begins on. Saved as soon as it is chosen, with the result in a live region.
  const DAY_LABEL: Record<WeekDay, MessageId> = {
    0: 'settings.weekStart.day0',
    1: 'settings.weekStart.day1',
    2: 'settings.weekStart.day2',
    3: 'settings.weekStart.day3',
    4: 'settings.weekStart.day4',
    5: 'settings.weekStart.day5',
    6: 'settings.weekStart.day6',
  };
  let status = $state<MessageId | null>(null);

  async function onchange(event: Event & { currentTarget: HTMLSelectElement }): Promise<void> {
    status = null;
    const ok = await shell.setWeekStart(Number(event.currentTarget.value) as WeekDay);
    status = ok ? 'settings.timeout.saved' : 'settings.timeout.failed';
  }
</script>

<section aria-labelledby="weekstart-h">
  <h2 id="weekstart-h">{t('settings.weekStart.title')}</h2>
  <div class="field">
    <label for="week-start">{t('settings.weekStart.label')}</label>
    <select id="week-start" value={String(shell.weekStart)} {onchange} aria-describedby="week-start-help">
      {#each WEEK_DAYS as day (day)}
        <option value={String(day)}>{t(DAY_LABEL[day])}</option>
      {/each}
    </select>
    <p id="week-start-help" class="help">{t('settings.weekStart.help')}</p>
  </div>
  <p role="status" class="ok">{status ? t(status) : ''}</p>
</section>
