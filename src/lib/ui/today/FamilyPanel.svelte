<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import type { FamilyRecord } from '../../core/family/record';
  import type { CalendarEventRow } from '../../views/calendar';
  import { dayPlan } from '../../views/today';
  import type { Clock } from '../../views/time';
  import { occurrenceChange } from '../calendar/occurrence-change';
  import { clockLabel } from '../log/format';
  import { personNames } from '../person-names';
  import PersonCounter from '../PersonCounter.svelte';
  import { childHere } from '../profile/openable-profiles';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { familyNext } from './family-next';

  let { record, events, clock }: { record: FamilyRecord; events: readonly CalendarEventRow[]; clock: Clock } = $props();
  const others = $derived(personNames(record.guardians.filter(g => g.pubkey !== shell.snap.profile?.person)));
  const doors = $derived(record.children.map(child => {
    const day = dayPlan(events, child.pubkey, clock.nowSec);
    const changed = day.events.map(row => ({ row, marker: occurrenceChange(row.source.event, row.occurrence, clock.tz) })).find(item => item.marker);
    const local = childHere(shell.snap, child.pubkey);
    return { child, hasProfile: local || !!record.devices[child.pubkey]?.length, next: familyNext(day.stillToCome), changed };
  }));
  function nextLine({ row, more }: NonNullable<ReturnType<typeof familyNext<CalendarEventRow>>>): string {
    const thing = `${row.summary} · ${'time' in row.start ? clockLabel(row.start.time) : t('calendar.allDay')}`;
    return more === 0 ? thing : t('family.andMore', { thing, count: String(more) });
  }
</script>

<section class="family-panel" aria-labelledby="family-h">
  <h2 id="family-h">{t('profile.family')}</h2>
  {#each doors as door (door.child.pubkey)}
    <button type="button" class="door" onclick={() => shell.setViewing(door.child.pubkey)}>
      <PersonCounter colour={door.child.colour} name={door.child.name} />
      <strong>{door.hasProfile ? t('family.dayDoor', { child: door.child.name }) : t('family.thingsDoor', { child: door.child.name })}</strong>
      {#if !door.hasProfile}
        <span>{others ? t('family.noProfileOthers', { child: door.child.name, others }) : t('family.noProfileHere', { child: door.child.name })}</span>
      {/if}
      {#if door.next}
        <span>{nextLine(door.next)}</span>
      {/if}
      {#if door.changed}<span class="change-sticker">{door.changed.row.summary} · {door.changed.marker}</span>{/if}
    </button>
    {#if record.managing === shell.snap.profile?.person && record.handoverTo === null}
      <div class="child-colour paper">
        {#await import('../settings/EditMember.svelte') then editor}
          <editor.default member={door.child} label={t('colours.forPerson', { name: door.child.name })} />
        {:catch}
          <PartFailed />
        {/await}
      </div>
    {/if}
  {/each}
</section>

<style>
  .family-panel { background: var(--table-deep); color: var(--table-ink); border: 1px solid var(--table-edge); border-radius: var(--cut); padding: 1rem; margin-block-start: 1rem; }
  .door { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; column-gap: .6rem; width: 100%; text-align: start; color: inherit; background: transparent; border: 0; border-top: 1px solid var(--table-edge); border-radius: 0; }
  .child-colour { margin: .25rem 0 .75rem; padding: .5rem; }
  .door span { grid-column: 2; justify-self: start; }
  strong { font: 750 1.3rem var(--display); }
</style>
