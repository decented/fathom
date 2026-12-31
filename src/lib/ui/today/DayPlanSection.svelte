<script lang="ts">
  import { tick as rendered } from 'svelte';
  import { dayPlan, minuteOf, type PlanBlock, timeOf } from '../../views/day-plan';
  import type { CalendarEventRow } from '../../views/calendar';
  import type { Clock } from '../../views/time';
  import { cryptoRng, newId, type SaveRequest, type Snapshot } from '../../core';
  import { clockLabel } from '../log/format';
  import { createPlanActions, type PlanActions } from '../plan/actions.svelte';
  import { addBlockRequest, type BlockValues, editBlockRequest, moveBlockRequests, type NewBlock, removeBlockRequests, splitBlockRequests } from '../plan/day-plan-requests';
  import { habitCheckRequests } from '../plan/habit-requests';
  import { lengthText } from '../plan/length-format';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import { DayDrag } from './day-drag.svelte';
  import DayBlockEdit from './DayBlockEdit.svelte';
  import DayBlocks from './DayBlocks.svelte';
  import DayTray from './DayTray.svelte';

  // "Your day" on Today (spec 08 §8): what the person means to do today, as a list in their order or as blocks of time; one plan, two ways to see it.
  // Planning a thing never says it was done. A guardian sees a child's plan and changes nothing in it.
  let { snap, owner, viewer, clock, readOnly, events, actions }: {
    snap: Snapshot; owner: string; viewer: string; clock: Clock; readOnly: boolean; events: readonly CalendarEventRow[]; actions: PlanActions;
  } = $props();

  /** The device setting that keeps which way the day is shown (spec 05 §4). */
  const MODE_KEY = 'day-plan-mode';

  const own = $derived(owner === viewer);
  const childName = $derived(own ? null : (shell.snap.people.find((m) => m.pubkey === owner)?.name ?? null));
  const canEdit = $derived(own && !readOnly);
  const plan = $derived(dayPlan(snap, owner, clock, viewer, shell.weekStart));
  const blocks = $derived([...plan.untimed, ...plan.timed]);

  let mode = $state<'list' | 'blocks'>('list');
  let adding = $state(false);
  let openId = $state<string | null>(null);
  let said = $state('');
  let heading = $state<HTMLElement>();
  let trayHeading = $state<HTMLElement>();
  const drag = new DayDrag();
  // Its own saves and its own message, so a problem here is said here and once. `actions` is the page's: it ticks to-dos, with their undo.
  const mine = createPlanActions();

  const opened = $derived(blocks.find((b) => b.id === openId) ?? null);
  const started = $derived(blocks.length > 0 || adding);

  let chosen = false;
  void shell.setting(MODE_KEY).then((v) => { if (!chosen && v === 'blocks') mode = 'blocks'; }, () => undefined);
  function show(next: 'list' | 'blocks'): void {
    chosen = true;
    mode = next;
    void shell.putSetting(MODE_KEY, next).catch(() => undefined);
  }

  // One save after another, each built from the newest snapshot: quick presses lose nothing.
  let last: Promise<unknown> = Promise.resolve();
  function save(build: (s: Snapshot) => (SaveRequest | null)[]): Promise<boolean> {
    const next = last.then(() => mine.run(build));
    last = next;
    return next;
  }
  /** The control that was pressed can go with its row; the place is then kept by `to`. */
  async function keepPlace(to: () => HTMLElement | null | undefined): Promise<void> {
    await rendered();
    if (document.activeElement === null || document.activeElement === document.body) to()?.focus();
  }

  async function openTray(): Promise<void> {
    adding = true;
    await rendered();
    trayHeading?.focus();
  }

  async function add(b: NewBlock, title: string): Promise<boolean> {
    const { date } = plan;
    const id = newId(cryptoRng);
    const ok = await save((s) => [addBlockRequest(s, owner, date, id, b)]);
    if (ok) {
      said = t('day.added', { title });
      await keepPlace(() => trayHeading ?? heading);
    }
    return ok;
  }

  async function setDone(b: PlanBlock, box: HTMLInputElement): Promise<void> {
    const on = box.checked;
    const { date } = plan;
    let ok: boolean;
    if (b.kind === 'todo') {
      ok = await actions.tick({ owner, id: b.refId!, title: b.title }, on);
      if (!ok) [mine.error, actions.error] = [actions.error, null];
    } else if (b.kind === 'habit') ok = await save((s) => habitCheckRequests(s, owner, b.refId!, date, on, cryptoRng));
    else ok = await save((s) => [editBlockRequest(s, owner, b.id, { done: on })]);
    // A refused save leaves the box as the stored state says.
    if (!ok) box.checked = b.done;
  }

  async function move(b: PlanBlock, by: -1 | 1): Promise<void> {
    await save((s) => moveBlockRequests(s, owner, dayPlan(s, owner, clock, viewer, shell.weekStart).untimed, b.id, by));
    await rendered();
    const button = (way: string) => document.getElementById(`plan-${b.id}-${way}`) as HTMLButtonElement | null;
    const same = button(by < 0 ? 'up' : 'down');
    (same?.disabled ? button(by < 0 ? 'down' : 'up') : same)?.focus();
  }

  function close(id: string): void {
    openId = null;
    void rendered().then(() => (document.getElementById(`plan-${id}-edit`) ?? heading)?.focus());
  }
  async function saveEdit(b: PlanBlock, v: { start: string | null; minutes: number; title?: string }, base: BlockValues): Promise<void> {
    // Only what was changed since the form opened is written: a length that is only the usual one stays unsaid, so changing the habit's own length still reaches this block.
    if (await save((s) => [editBlockRequest(s, owner, b.id, v, base)])) close(b.id);
  }
  async function split(b: PlanBlock): Promise<void> {
    const { date } = plan;
    if (await save((s) => splitBlockRequests(s, owner, date, b, cryptoRng))) close(b.id);
  }
  async function remove(b: PlanBlock): Promise<void> {
    if (!(await save((s) => removeBlockRequests(s, owner, b.id)))) return;
    openId = null;
    said = t('day.takenOut', { title: b.title });
    await keepPlace(() => heading);
  }

  const aboutOf = (b: PlanBlock): string =>
    b.start === null ? lengthText(b.minutes) : `${clockLabel(b.start)} – ${clockLabel(timeOf(minuteOf(b.start) + b.minutes))} · ${lengthText(b.minutes)}`;
</script>

{#snippet editor(b: PlanBlock)}
  {#key b.id}
    <DayBlockEdit block={b} error={mine.error} onsave={(v, base) => saveEdit(b, v, base)} onsplit={() => split(b)} onremove={() => remove(b)} oncancel={() => close(b.id)} />
  {/key}
{/snippet}

{#snippet writeUp(b: PlanBlock)}
  {#if canEdit && b.kind === 'project' && b.done}<a href={`/log/new?project=${b.refId}`} aria-label={t('day.writeUpLabel', { title: b.title })}>{t('day.writeUp')}</a>{/if}
{/snippet}

{#snippet row(b: PlanBlock, i: number, count: number)}
  <li class="planned">
    <div class="line">
      {#if canEdit}
        <input id={`plan-${b.id}`} data-tick={b.refId} type="checkbox" checked={b.done} onchange={(e) => void setDone(b, e.currentTarget)} />
        <label class="title" class:done={b.done} for={`plan-${b.id}`}>{b.title}</label>
        <span class="buttons">
          {#if b.start === null && count > 1}
            <button type="button" id={`plan-${b.id}-up`} disabled={i === 0} aria-label={t('day.moveUp', { title: b.title })} onclick={() => void move(b, -1)}>↑</button>
            <button type="button" id={`plan-${b.id}-down`} disabled={i === count - 1} aria-label={t('day.moveDown', { title: b.title })} onclick={() => void move(b, 1)}>↓</button>
          {/if}
          <button type="button" id={`plan-${b.id}-edit`} aria-expanded={openId === b.id} aria-label={t('day.changeLabel', { title: b.title })} onclick={() => (openId = b.id)}>{t('common.edit')}</button>
        </span>
      {:else}<span class="title" class:done={b.done}>{b.title}{#if b.done}<span class="visually-hidden">, {t('common.done')}</span>{/if}</span>{/if}
    </div>
    <p class="about"><span>{aboutOf(b)}</span>{@render writeUp(b)}</p>
    {#if openId === b.id}{@render editor(b)}{/if}
  </li>
{/snippet}

<section class="your-day" aria-labelledby="your-day-h">
  <div class="head">
    <h2 id="your-day-h" tabindex="-1" bind:this={heading}>{childName === null ? t('day.title') : t('day.titleFor', { name: childName })}</h2>
    {#if started}
      <div class="modes" role="group" aria-label={childName === null ? t('day.showAs') : t('day.showAsFor', { name: childName })}>
        <button type="button" aria-pressed={mode === 'list'} onclick={() => show('list')}>{t('day.list')}</button>
        <button type="button" aria-pressed={mode === 'blocks'} onclick={() => show('blocks')}>{t('day.blocks')}</button>
      </div>
    {/if}
  </div>
  {#if mine.error && opened === null}<p class="plan-error" role="alert">{mine.error}</p>{/if}

  {#if !started}
    <p>{own ? t('day.empty') : t('day.emptyOther')}</p>
    {#if canEdit}<button type="button" class="primary" onclick={() => void openTray()}>{t('day.planYourDay')}</button>{/if}
  {:else}
    {#if canEdit && (adding || (mode === 'blocks' && plan.ready.habits.length > 0))}
      <div class="sheet">
        <h3 tabindex="-1" bind:this={trayHeading}>{t('day.ready')}</h3>
        <DayTray ready={plan.ready} {clock} full={adding} {drag} draggable={mode === 'blocks'} onadd={add} />
      </div>
    {/if}
    {#if canEdit}
      <button type="button" class:primary={!adding} onclick={() => (adding ? (adding = false) : void openTray())}>{adding ? t('day.finishAdding') : t('day.addToDay')}</button>
    {/if}

    {#if mode === 'list'}
      {#if plan.untimed.length > 0}
        {#if plan.timed.length > 0}<h3>{t('day.anyTime')}</h3>{/if}
        <ol>{#each plan.untimed as b, i (b.id)}{@render row(b, i, plan.untimed.length)}{/each}</ol>
      {/if}
      {#if plan.timed.length > 0}
        {#if plan.untimed.length > 0}<h3>{t('day.atATime')}</h3>{/if}
        <ol>{#each plan.timed as b, i (b.id)}{@render row(b, i, plan.timed.length)}{/each}</ol>
      {/if}
    {:else}
      {#if opened}{@render editor(opened)}{/if}
      <div class="sheet">
        <DayBlocks
          {plan} {events} {clock} {canEdit} {drag}
          onplace={(b, start) => void save((s) => [editBlockRequest(s, owner, b.id, { start })])}
          onopen={(b) => (openId = b.id)}
          ontick={(b, box) => void setDone(b, box)}
        />
      </div>
      {#each blocks.filter((b) => b.kind === 'project' && b.done) as b (b.id)}<p class="about"><span>{b.title}</span>{@render writeUp(b)}</p>{/each}
    {/if}
  {/if}
  <p class="visually-hidden" role="status">{said}</p>
</section>

<style>
  .your-day { border-top: 2px solid var(--table-edge); padding-top: .75rem; margin-bottom: 1rem; display: grid; grid-template-columns: minmax(0, 1fr); gap: .6rem; min-width: 0; }
  .your-day > button { justify-self: start; }
  .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .25rem 1rem; }
  h2 { margin: 0; font-weight: 750; }
  h3 { margin: .25rem 0 0; font-size: 1rem; }
  p { margin: 0; }
  .modes { display: flex; flex-wrap: wrap; gap: .25rem; }
  /* Today's words are in the table's ink; a button has its own surface, so it needs its own ink. */
  button:not(.primary) { color: var(--text); }
  .modes button[aria-pressed='true'] { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
  .sheet { display: grid; grid-template-columns: minmax(0, 1fr); gap: .6rem; padding: .75rem; border-radius: var(--cut); background: var(--surface); color: var(--text); }
  ol { list-style: none; margin: 0; padding: 0; }
  .planned { border-bottom: 1px solid var(--table-edge); padding-block: .25rem; }
  .line { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .75rem; min-height: var(--target); }
  .line input { flex: none; width: 1.5rem; height: 1.5rem; margin: 0; }
  .title { flex: 1 1 6rem; min-width: 0; margin: 0; font-weight: 600; overflow-wrap: anywhere; }
  .done { text-decoration: line-through; }
  .buttons { display: flex; flex-wrap: wrap; gap: .25rem; }
  .about { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem 1rem; font-size: .9rem; }
  .about a { display: inline-flex; align-items: center; min-height: var(--target); color: inherit; font-weight: 700; }
</style>
