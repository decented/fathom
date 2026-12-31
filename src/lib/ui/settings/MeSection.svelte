<script lang="ts">
  import PartFailed from '../shell/PartFailed.svelte';
  import { members } from '../../views';
  import { isManaging } from './managing';
  import PersonCounter from '../PersonCounter.svelte';
  import { cryptoRng, newId } from '../../core';
  import { STYLE_IDS } from '../../app/first-run';
  import { type SaveProblem, saveProblem } from '../log/errors';
  import { liveSnapshot } from '../log/live.svelte';
  import { focusHeading, landOnTodayParts } from '../shell/today-parts-link';
  import { shell } from '../shell/shell.svelte';
  import { activeStyle } from '../style';
  import type { MessageId } from '../t';
  import { t } from '../t';
  import { flash } from './flash.svelte';
  import SaveProblemText from './SaveProblemText.svelte';
  import { styleRequest } from './requests';

  // Me (spec 15 §5, 13 §3): the person's style, saved as a field of their `settings` fact. Names and colours are family settings, kept in the family record.
  // Saving repaints the app in the new style (the shell remounts it), so the confirmation is kept across that (flash).
  const live = liveSnapshot();
  const profile = $derived(shell.snap.profile);
  const people = $derived(live.value ? members(live.value) : []);
  const member = $derived(people.find(person => person.pubkey === profile?.person));
  const manages = $derived(member && isManaging(people, profile?.person) && live.value?.ledger.record.handoverTo === null);
  const readOnly = $derived(shell.editsHeld);

  const NAMES: Record<(typeof STYLE_IDS)[number], MessageId> = { captain: 'setup.style.captain.name', journal: 'setup.style.journal.name', worklog: 'setup.style.worklog.name' };
  const SAMPLES: Record<(typeof STYLE_IDS)[number], MessageId> = { captain: 'setup.style.captain.sample', journal: 'setup.style.journal.sample', worklog: 'setup.style.worklog.sample' };

  let chosen = $state<string>(activeStyle.get());
  let problem = $state<SaveProblem | null>(null);
  // One save at a time: a second press before the repaint would build a second `create` with another id (review R8-09).
  let saving = $state(false);
  // Read as state: the repaint can remount this page before or after `flash.set` runs. Cleared when the page goes.
  const saved = $derived(flash.message);
  $effect(() => () => flash.clear());

  async function onsubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    problem = null;
    const fathom = shell.snap.session?.fathom();
    const snap = fathom?.snapshot() ?? null;
    if (!fathom || !snap || !profile) return;
    const req = styleRequest(snap, profile.person, chosen, () => newId(cryptoRng));
    if (req === null) return;
    saving = true;
    try {
      const r = await fathom.save(req);
      if (r.ok) flash.set('settings.me.saved');
      else problem = saveProblem(r);
    } catch {
      problem = { id: 'errors.saveFailed' };
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head>
  <title>{t('settings.me')}</title>
</svelte:head>

<h1 tabindex="-1" use:focusHeading>{t('settings.me')}</h1>
{#if profile}
  <div class="me-person">
  <p class="row-main" data-colour={profile.colour}>
    <PersonCounter colour={profile.colour} />
    <span class="row-name">{profile.name}</span>
  </p>
  {#if manages && member}
    {#await import('./EditMember.svelte') then editor}<editor.default {member} label={t('colours.nameAndColour')} />{:catch}<PartFailed />{/await}
  {:else if member && people.some(person => person.managing)}
    <p>{t('colours.custodian', { name: people.find(person => person.managing)!.name })}</p>
  {/if}
  </div>
  {#if manages}<p class="help">{t('solo.nameNote')}</p>{/if}
{/if}

<form {onsubmit}>
  <fieldset>
    <legend>{t('settings.style')}</legend>
    <p class="help">{t('settings.me.styleHelp')}</p>
    {#each STYLE_IDS as id (id)}
      <label class="choice">
        <input type="radio" name="style" value={id} bind:group={chosen} />
        <span><span class="choice-name">{t(NAMES[id])}</span><span class="choice-sample">{t(SAMPLES[id])}</span></span>
      </label>
    {/each}
  </fieldset>
  <div class="actions">
    <button type="submit" class="primary" disabled={saving || readOnly || live.value === null || chosen === activeStyle.get()}>{t('common.save')}</button>
  </div>
  {#if problem}<p class="problem" role="alert"><SaveProblemText {problem} /></p>{/if}
  <p role="status" class="ok">{saved ? t(saved) : ''}</p>
</form>

{#await import('./TodayParts.svelte') then parts}<div use:landOnTodayParts><parts.default /></div>{:catch}<PartFailed />{/await}

<!-- M7 finish D1: an adult's opt-in to timestamping, loaded with this page only; a child's profile has none. -->
{#if profile && profile.role !== 'child'}
  {#await import('../stamp/TimestampSetting.svelte') then setting}<setting.default />{:catch}<PartFailed />{/await}
{/if}

{#if readOnly}<p class="help">{shell.finishingRestore ? t('restore.finishing.editor') : t('sync.readOnly')}</p>{/if}
