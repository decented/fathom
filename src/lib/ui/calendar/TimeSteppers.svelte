<script lang="ts">
  import { instantToWall, wallToInstant } from '../../core/calendar';
  import { clockLabel } from '../log/format';
  import { t } from '../t';

  let { field, date, time, zone, original, occurrence, onchange }: {
    field: 'start' | 'end'; date: string; time: string; zone: string; original: string; occurrence: boolean;
    onchange: (date: string, time: string) => void;
  } = $props();
  function step(delta: number): void {
    try {
      const instant = wallToInstant({ date, time, tz: zone });
      if (instant === null) return;
      const next = instantToWall(instant + delta * 60_000, zone);
      onchange(next.date, next.time);
    } catch { /* An incomplete native input is still editable. */ }
  }
</script>

<div class="steppers">
  <button type="button" aria-label={field === 'start' ? t('calendar.startEarlier') : t('calendar.endEarlier')}
    onclick={() => step(-15)}>{t('calendar.minusQuarter')}</button>
  <button type="button" aria-label={field === 'start' ? t('calendar.startLater') : t('calendar.endLater')}
    onclick={() => step(15)}>{t('calendar.plusQuarter')}</button>
  {#if original && time !== original}<span class:change-sticker={occurrence} aria-live="polite">{t('calendar.wasTime', { time: clockLabel(original) })}</span>{/if}
</div>

<style>
  .steppers { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem; }
  button { min-height: max(44px, var(--target)); padding: .3rem .75rem; border: 2px solid currentColor; border-radius: 99rem; color: var(--paper-ink); background: var(--paper); font-weight: 700; }
</style>
