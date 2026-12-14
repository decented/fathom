<script lang="ts">
  import { cryptoRng, newId } from '../../core';
  import { type SaveProblem, saveProblem } from '../log/errors';
  import { liveSnapshot } from '../log/live.svelte';
  import { shell } from '../shell/shell.svelte';
  import { activeStyle } from '../style';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { hiddenParts, TODAY_PARTS, type TodayPart, todayPartRequest } from '../today/parts';
  import SaveProblemText from './SaveProblemText.svelte';

  // What Today shows (spec 15 §2): each part is shown or hidden as its box is pressed. Hiding a part removes nothing.
  const NAMES: Record<TodayPart, MessageId> = { plan: 'day.title', habits: 'habits.title', events: 'settings.today.events', todos: 'plan.todos', projects: 'plan.projects' };
  const live = liveSnapshot();
  const person = $derived(shell.snap.profile?.person ?? '');
  const hidden = $derived(live.value ? hiddenParts(live.value, person) : new Set<string>());
  let problem = $state<SaveProblem | null>(null);
  let saved = $state(false);

  // One after another: pressing several boxes quickly keeps every one.
  let last: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  function onchange(part: TodayPart, box: HTMLInputElement): void {
    const shown = box.checked;
    problem = null;
    saved = false;
    waiting += 1;
    last = last.then(async () => {
      const fathom = shell.snap.session?.fathom();
      const snap = fathom?.snapshot() ?? null;
      try {
        if (!fathom || !snap) throw new Error('closed');
        const req = todayPartRequest(snap, person, part, shown, activeStyle.get(), () => newId(cryptoRng));
        const r = req === null ? null : await fathom.save(req);
        if (r !== null && !r.ok) problem = saveProblem(r);
        // Said once everything pressed is kept, not after the first of several.
        else saved = waiting === 1 && problem === null;
      } catch {
        problem = { id: 'errors.saveFailed' };
      }
      if (problem !== null) box.checked = !hidden.has(part);
      waiting -= 1;
    });
  }
</script>

<section id="today-parts" aria-labelledby="today-parts-h">
  <fieldset disabled={shell.editsHeld || live.value === null}>
    <legend id="today-parts-h">{t('settings.today.title')}</legend>
    <p class="help">{t('settings.today.help')}</p>
    {#each TODAY_PARTS as part (part)}
      <label class="choice">
        <input type="checkbox" checked={!hidden.has(part)} onchange={(e) => onchange(part, e.currentTarget)} />
        <span class="choice-name">{t(NAMES[part])}</span>
      </label>
    {/each}
  </fieldset>
  {#if problem}<p class="problem" role="alert"><SaveProblemText {problem} /></p>{/if}
  <p role="status" class="ok">{saved ? t('settings.today.saved') : ''}</p>
</section>
