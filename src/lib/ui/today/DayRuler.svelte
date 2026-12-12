<script lang="ts">
  import type { CalendarEventRow } from '../../views/calendar';
  import { localParts, type Clock } from '../../views/time';
  import { clockLabel } from '../log/format';
  import { t } from '../t';

  let { events, written, clock, date, name }: {
    events: readonly CalendarEventRow[]; written: readonly number[]; clock: Clock; date: string; name?: string;
  } = $props();

  function minute(time: string) {
    const [hours = 0, minutes = 0] = time.split(':').map(Number);
    return hours * 60 + minutes;
  }
  function tickLabel(value: number) {
    return clockLabel(Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0'), true);
  }
  function position(value: number) {
    return 100 * (Math.max(start, Math.min(finish, value)) - start) / (finish - start);
  }
  // The flag points right from the line for "now", and turns to point left when it would run past the ruler's end. Its width grows with enlarged text, so the turn is decided
  // from the measured widths (a fixed share of the ruler would let a wide flag run out of the ruler or wrap its letters onto lines).
  let rulerWidth = $state(0);
  let flagWidth = $state(0);
  // The hour labels are drawn where their time falls, so a narrow ruler or large text would run neighbours into each other ("6 am10 am"). Which ones fit is
  // measured, not guessed from a width in rem: Android's text scale makes the letters larger without changing what rem means to a container query, so a width rule
  // never saw the large text. Re-measured when the ruler or any label changes size (text scale, spacing, a font arriving).
  let axis = $state<HTMLElement>();
  $effect(() => {
    const el = axis;
    if (!el) return;
    const labels = [...el.children] as HTMLElement[];
    const fit = () => {
      const kept: DOMRect[] = [];
      // Both ends first, then the 2 pm label, then the others: the most useful labels are the last to go.
      for (const i of [0, labels.length - 1, Math.floor(labels.length / 2), 1, 3]) {
        const label = labels[i];
        if (!label) continue;
        label.style.visibility = '';
        const box = label.getBoundingClientRect();
        const gap = parseFloat(getComputedStyle(label).fontSize) * 0.6;
        const clear = kept.every(k => box.right + gap <= k.left || k.right + gap <= box.left);
        label.style.visibility = clear ? '' : 'hidden';
        if (clear) kept.push(box);
      }
    };
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    for (const label of labels) watch.observe(label);
    return () => watch.disconnect();
  });
  const finish = 22 * 60;
  const start = $derived(Math.min(360, ...events.filter(row => !row.allDay).map(row =>
    row.date < date ? 0 : 'time' in row.start ? minute(row.start.time) : 360)));
  const now = $derived(localParts(clock.nowSec, clock.tz).time);
  const ticks = $derived([start, 600, 840, 1080, finish]);
  const plans = $derived(events.length === 1 ? t('today.onePlan') : t('today.plansCount', { count: events.length }));
  const slips = $derived(written.length === 1 ? t('entry.oneWritten') : t('entry.writtenCount', { count: written.length }));
  const summary = $derived(name
    ? t('today.dayRulerFor', { name, plans, slips, time: clockLabel(now) })
    : t('today.dayRuler', { plans, slips, time: clockLabel(now) }));
</script>

<div class="ruler" role="img" aria-label={summary} bind:clientWidth={rulerWidth}>
  <div class="track" aria-hidden="true">
    {#each events as row (row.key)}
      {@const left = row.allDay || row.date < date || !('time' in row.start) ? 0 : position(minute(row.start.time))}
      {@const right = row.allDay || row.end.date > date || !('time' in row.end) ? 100 : position(minute(row.end.time))}
      <span class="strip" style:left={left + '%'} style:width={Math.max(0, right - left) + '%'}>
        {#each row.participants as person (person.pubkey)}<i data-colour={person.colour}></i>{/each}
      </span>
    {/each}
  </div>
  <div class="track" aria-hidden="true">
    {#each written as sec}<i class="mark" style:left={position(minute(localParts(sec, clock.tz).time)) + '%'}></i>{/each}
  </div>
  <div class="axis" aria-hidden="true" bind:this={axis}>
    {#each ticks as tick}
      <span class="tick" style:left={position(tick) + '%'}>{tickLabel(tick)}</span>
    {/each}
  </div>
  <div class="now" class:last={rulerWidth > 0 && flagWidth > 0 && rulerWidth * position(minute(now)) / 100 + flagWidth > rulerWidth} style:left={position(minute(now)) + '%'} aria-hidden="true">
    <b bind:offsetWidth={flagWidth}>{t('today.now')}</b>
  </div>
</div>

<style>
  .ruler { position: relative; margin: 2.5rem 0 1.25rem; }
  .track { position: relative; height: 0.95rem; margin-bottom: 0.45rem; }
  .track::before { content: ''; position: absolute; inset: 45% 0 auto; border-top: 2px solid currentColor; opacity: .45; }
  .strip, .mark { position: absolute; top: 0; bottom: 0; border: 2px solid var(--table-ink); box-shadow: 0 2px 0 rgb(0 0 0 / .25); }
  .strip { display: flex; min-width: 3px; max-width: 100%; transform: translateX(-1px); border-radius: .3rem; overflow: hidden; background: var(--paper-edge); }
  .strip i { flex: 1; background: var(--table); }
  .mark { width: .55rem; transform: translateX(-50%) rotate(-4deg); background: var(--paper); border-color: var(--paper-edge); border-radius: .25rem .07rem .07rem .07rem; }
  .axis { position: relative; height: 1.6rem; border-top: 2px solid currentColor; }
  .tick { position: absolute; top: .25rem; transform: translateX(-50%); font: 650 .85rem/1.2 var(--display); white-space: nowrap; }
  .tick:first-child { transform: none; }
  .tick:last-child { transform: translateX(-100%); }
  .now { position: absolute; top: -.35rem; bottom: 1.6rem; border-left: 3px solid var(--table-ink); }
  .now b { position: absolute; bottom: 100%; left: -3px; white-space: nowrap; line-height: 1.2; color: var(--table); background: var(--table-ink); padding: .03em 1em .03em .4em; clip-path: polygon(0 0,100% 0,85% 50%,100% 100%,0 100%); }
  .now.last b { left: auto; right: 0; }
</style>
