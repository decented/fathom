<script lang="ts">
  import { calendarAccess } from '../../app/audience-access';
  import { renameNameHits } from '../../app/calendar-name-check';
  import { canCreateCalendarEvents, readyCalendarAudiences } from '../../app/calendar-audience';
  import { setCalendarShown } from '../../app/calendar-layers';
  import { cryptoRng, newId, type Snapshot } from '../../core';
  import { personNames } from '../person-names';
  import { namedCalendars, type NamedCalendar } from '../../views/calendar';
  import { liveSnapshot } from '../log/live.svelte';
  import ConfirmDialog from '../log/ConfirmDialog.svelte';
  import { audienceEdit } from '../calendar/audience';
  import { AudiencePress, calendarLook, shownAtOpening } from '../share/audience';
  import { CALENDARS_MAX, calendarCount, changeCalendarAudience, createNamedCalendar, deleteNamedCalendar, renameNamedCalendar, type NamedRefusal, type NamedResult } from '../calendar/named';
  import { settleFocus } from '../plan/refocus';
  import { focusOnMount } from '../setup/focus';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';
  import { familyHost } from './family-host.svelte';
  import CompromisedShares from './CompromisedShares.svelte';
  import { waitsHere } from '../shell/waits-here';

  // Settings, Calendars (spec 09 §14): the viewer's own named calendars. New (a name and who sees it), rename, add children to who sees it, delete (only when empty and not
  // shared). Share is part B and shows disabled. A new audience is made the way the event form makes one (`beginAudience`), so a guardian who may not make one is told so.
  const live = liveSnapshot();
  const waits = $derived(waitsHere(live.value));
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const role = $derived(shell.snap.profile?.role);
  const solo = $derived(role === 'adult');
  const snap = $derived(live.value);
  const children = $derived(snap?.ledger.record.children ?? []);
  const mine = $derived.by((): NamedCalendar[] => {
    const session = shell.snap.session;
    return snap && session ? namedCalendars(snap, viewer, calendarAccess(snap, session.fathom(), null)).filter((c) => c.owner === viewer) : [];
  });
  const mayCreate = $derived(snap !== null && snap !== undefined && canCreateCalendarEvents(snap, viewer));
  const atLimit = $derived(snap ? calendarCount(snap, viewer) >= CALENDARS_MAX : false);

  let name = $state('');
  let chosen = $state<string[] | null>(null);
  const newChildren = $derived(chosen ?? children.map((c) => c.pubkey));
  let busy = $state(false);
  let problem = $state<MessageId | null>(null);
  let notice = $state<MessageId | null>(null);
  let renaming = $state<{ id: string; name: string } | null>(null);
  let widening = $state<{ id: string; children: string[]; from: readonly string[]; told: readonly string[] } | null>(null);
  let widenButton = $state<HTMLButtonElement>();
  let deleting = $state<NamedCalendar | null>(null);
  // B.7: a rename of a shared calendar that names a child asks first (Save anyway, Edit).
  let nameWarning = $state<string[] | null>(null);
  const syncOn = $derived(snap?.ledger.record.storage.mode === 2);
  // A write that waits for a new audience to be registered (the event form's flow): it finishes when the registration has.
  type Intent = { kind: 'create'; id: string; name: string; children: string[] } | { kind: 'audience'; id: string; children: string[]; press: AudiencePress };
  let waiting = $state.raw<Intent | null>(null);

  const refusal: Record<NamedRefusal, MessageId> = {
    'not-allowed': 'calendar.noPermission', invalid: 'calendars.invalid', limit: 'calendars.limit', unavailable: 'calendars.unavailable', shared: 'calendars.deleteShared',
    'in-use': 'calendars.deleteNotEmpty', unchanged: 'calendars.unchanged', audience: 'calendar.audience.removalUnavailable',
  };
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
  const tierFor = (s: Snapshot, selected: readonly string[]) => readyCalendarAudiences(s, viewer).find((a) => same(a.children, selected))?.tierId;
  const seenBy = (calendar: NamedCalendar): string => {
    if (solo) return t('calendars.onlyYou');
    const members = readyCalendarAudiences(snap ?? null, viewer).find((a) => a.tierId === calendar.audience)?.children ?? [];
    const names = members.map((p) => children.find((c) => c.pubkey === p)?.name).filter((n): n is string => n !== undefined);
    return names.length === 0 ? t('calendars.guardiansOnly') : t('calendars.seenBy', { names: names.join(', ') });
  };

  async function write(result: NamedResult): Promise<boolean> {
    const session = shell.snap.session;
    if (!result.ok) { problem = refusal[result.reason]; return false; }
    if (!session) { problem = 'calendars.saveFailed'; return false; }
    const saved = await session.fathom().saveMany(result.write.requests, result.write.guards);
    if (!saved.ok) { problem = saved.reason === 'refused' && saved.detail === 'stale-item' ? 'calendars.changed' : 'calendars.saveFailed'; return false; }
    return true;
  }
  async function run(work: () => Promise<boolean>): Promise<boolean> {
    if (busy || shell.editsHeld) return false;
    busy = true; problem = null; notice = null;
    try { return await work(); } catch { problem = 'calendars.saveFailed'; return false; } finally { busy = false; }
  }

  async function commit(intent: Intent): Promise<boolean> {
    const s = intent.kind === 'audience' ? await intent.press.allows() : shell.snap.session?.snapshot();
    if (!s) { if (intent.kind === 'create') problem = 'calendars.saveFailed'; return false; }
    const tier = tierFor(s, intent.children);
    if (!tier) { problem = 'calendar.audience.waiting'; return false; }
    if (intent.kind === 'create') return write(createNamedCalendar(s, viewer, intent.id, { name: intent.name, audience: tier }));
    return write(changeCalendarAudience(s, viewer, intent.id, tier, cryptoRng));
  }
  /** Makes sure the audience exists, then commits; a new audience waits for its registration first. */
  async function withAudience(intent: Intent): Promise<boolean> {
    // Its name goes to somebody new, so that is asked first (08 §4 "The question"), and once more before the save if something is different by then.
    if (intent.kind === 'audience' && !(await intent.press.allows())) return false;
    const result = await familyHost.beginAudience(intent.children);
    if (!result.ok) { problem = result.reason === 'not-managing-guardian' ? 'calendar.audience.askManager' : result.reason === 'running' ? 'calendar.audience.otherPending' : 'calendars.saveFailed'; return false; }
    if (result.pending) { waiting = intent; return false; }
    return commit(intent);
  }
  $effect(() => {
    const intent = waiting;
    if (!intent || busy || familyHost.audiencePending || !live.value) return;
    waiting = null;
    void run(async () => { const done = await commit(intent); if (done) finished(intent); return done; });
  });
  function finished(intent: Intent): void {
    if (intent.kind === 'create') { name = ''; chosen = null; notice = 'calendars.created'; made = true; } else { widening = null; notice = 'calendars.audienceSaved'; }
  }

  // The form was disabled while it saved, which drops the keyboard's place.
  let made = $state(false);
  let nameInput = $state<HTMLInputElement>();
  $effect(() => {
    if (!made || busy || waiting) return;
    made = false;
    settleFocus(null, [nameInput]);
  });

  // Asked about its new readers and kept as it was: the form is still there, and so is the keyboard's place.
  let wentBack = $state(false);
  $effect(() => {
    if (!wentBack || busy) return;
    wentBack = false;
    settleFocus(null, [widenButton]);
  });

  const create = () => run(async () => {
    const intent: Intent = { kind: 'create', id: newId(cryptoRng), name, children: solo ? [] : [...newChildren] };
    const done = await withAudience(intent);
    if (done) finished(intent);
    return done;
  });
  const rename = (accepted = false) => run(async () => {
    const edit = renaming, s = shell.snap.session?.snapshot();
    if (!edit || !s) return false;
    if (!accepted) {
      const names = renameNameHits(s, viewer, edit.id, edit.name);
      if (names.length > 0) { nameWarning = names; return false; }
    }
    const done = await write(renameNamedCalendar(s, viewer, viewer, edit.id, edit.name));
    if (done) { renaming = null; notice = 'calendars.renamed'; }
    return done;
  });
  const widen = () => run(async () => {
    const edit = widening;
    if (!edit) return false;
    const { id, told } = edit, children = [...edit.children], session = shell.snap.session;
    const intent: Intent = { kind: 'audience', id, children, press: new AudiencePress(() => session?.snapshot() ?? null, (s) => calendarLook(s, { viewer, item: id, children, told })) };
    const done = await withAudience(intent);
    if (done) finished(intent);
    else if (!waiting) wentBack = true;
    return done;
  });
  /** A calendar that still has events, or is shared, is refused before anything is asked. */
  function askDelete(calendar: NamedCalendar): void {
    problem = null; notice = null;
    const s = snap;
    if (!s) return;
    const result = deleteNamedCalendar(s, viewer, calendar.owner, calendar.id);
    if (!result.ok) { problem = refusal[result.reason]; return; }
    deleting = calendar;
  }
  const remove = () => run(async () => {
    const calendar = deleting, s = shell.snap.session?.snapshot(), db = shell.db, profile = shell.snap.profile?.id;
    deleting = null;
    if (!calendar || !s) return false;
    const done = await write(deleteNamedCalendar(s, viewer, calendar.owner, calendar.id));
    if (done) { notice = 'calendars.deleted'; if (db && profile) await setCalendarShown(db, profile, calendar.id, true).catch(() => undefined); }
    return done;
  });
  const startWidening = (calendar: NamedCalendar) => {
    const from = readyCalendarAudiences(snap ?? null, viewer).find((a) => a.tierId === calendar.audience)?.children ?? [];
    widening = { id: calendar.id, children: [...from], from, told: snap ? shownAtOpening(snap, viewer, calendar.audience) : [] };
  };
  const canWiden = (w: { children: string[]; from: readonly string[] }) => audienceEdit(w.from, w.children) === 'widen';
</script>

<svelte:head><title>{t('settings.calendars')}</title></svelte:head>
<h1 tabindex="-1" use:focusOnMount>{t('settings.calendars')}</h1>
{#if role === 'child'}
  <p role="alert">{t('calendar.noPermission')}</p>
{:else}
  <p>{t('calendars.intro')}</p>
  <p class="help">{t('calendars.deviceOnly')}</p>

  {#if mayCreate}
    <section aria-labelledby="calendars-new">
      <h2 id="calendars-new">{t('calendars.new')}</h2>
      <form onsubmit={(e) => { e.preventDefault(); void create(); }}>
        <fieldset class="bare" disabled={busy || waiting !== null || shell.editsHeld || atLimit}>
          <div class="field"><label for="calendar-name">{t('calendars.name')}</label><input id="calendar-name" bind:this={nameInput} bind:value={name} maxlength="60" required autocomplete="off" /></div>
          {#if !solo}
            <fieldset><legend>{t('calendars.audience')}</legend><p class="help">{t('calendars.audienceHelp')}</p>
              {#each children as child (child.pubkey)}<label class="choice"><input type="checkbox" checked={newChildren.includes(child.pubkey)} onchange={(e) => { chosen = e.currentTarget.checked ? [...newChildren, child.pubkey] : newChildren.filter((p) => p !== child.pubkey); }} />{child.name}</label>{/each}
            </fieldset>
          {/if}
          <div class="actions"><button type="submit" class="primary">{t('calendars.create')}</button></div>
        </fieldset>
      </form>
      {#if atLimit}<p class="help">{t('calendars.limit')}</p>{/if}
    </section>
  {:else if snap}
    <p role="note">{t('calendar.audience.managerCreates')}</p>
  {/if}
  {#if waiting}<p role="status">{t('calendar.audience.waiting')}</p>{/if}
  <div aria-live="polite">
    {#if problem}<p class="problem" role="alert">{t(problem)}</p>{/if}
    {#if notice}<p role="status">{t(notice)}</p>{/if}
  </div>

  <CompromisedShares />

  <section aria-labelledby="calendars-list">
    <h2 id="calendars-list">{t('calendars.yours')}</h2>
    {#if !snap}<p role="status">{t('common.loading')}</p>
    {:else if mine.length === 0}<p>{waits ? t('waits.nothingHere') : t('calendars.none')}</p>
    {:else}
      <ul class="plain rows">
        {#each mine as calendar (calendar.id)}
          <li class="named" data-calendar={calendar.id}>
            {#if renaming?.id === calendar.id}
              <form class="rename" onsubmit={(e) => { e.preventDefault(); void rename(); }}>
                <label for={`rename-${calendar.id}`}>{t('calendars.renameFor', { name: calendar.name })}</label>
                <input id={`rename-${calendar.id}`} bind:value={renaming.name} maxlength="60" required autocomplete="off" disabled={busy} />
                <div class="row-actions"><button type="submit" class="primary" disabled={busy}>{t('common.save')}</button><button type="button" disabled={busy} onclick={() => (renaming = null)}>{t('common.cancel')}</button></div>
              </form>
            {:else}
              <div class="row-main"><span class="row-name"><bdi>{calendar.name}</bdi></span></div>
              <p class="row-meta">{seenBy(calendar)}{#if calendar.shared}{' · '}{t('calendars.sharedBadge')}{/if}</p>
              <div class="row-actions">
                <button type="button" disabled={busy || shell.editsHeld} onclick={() => { problem = null; notice = null; renaming = { id: calendar.id, name: calendar.name }; }}>{t('calendars.rename')}</button>
                {#if !solo}<button type="button" disabled={busy || shell.editsHeld || calendar.shared} onclick={() => startWidening(calendar)}>{t('calendars.widen')}</button>{/if}
                <button type="button" class="danger" disabled={busy || shell.editsHeld} onclick={() => askDelete(calendar)}>{t('common.delete')}</button>
                <button type="button" disabled={busy || !syncOn} aria-describedby={syncOn ? undefined : `share-hint-${calendar.id}`} onclick={() => shell.navigate(`/settings/calendars/${calendar.id}/share`)}>{t('calendars.share')}</button>
              </div>
              {#if !syncOn}<p class="row-meta" id={`share-hint-${calendar.id}`}>{t('calendar.share.syncOff')}</p>{/if}
            {/if}
            {#if widening?.id === calendar.id}
              <form class="rename" onsubmit={(e) => { e.preventDefault(); void widen(); }}>
                <fieldset disabled={busy}><legend>{t('calendars.widenLegend', { name: calendar.name })}</legend><p class="help">{t('calendar.audience.removalUnavailable')}</p>
                  {#each children as child (child.pubkey)}<label class="choice"><input type="checkbox" disabled={widening.from.includes(child.pubkey)} checked={widening.children.includes(child.pubkey)} onchange={(e) => { if (widening) widening.children = e.currentTarget.checked ? [...widening.children, child.pubkey] : widening.children.filter((p) => p !== child.pubkey); }} />{child.name}</label>{/each}
                </fieldset>
                <div class="row-actions"><button type="submit" class="primary" bind:this={widenButton} disabled={busy || !canWiden(widening)}>{t('common.save')}</button><button type="button" disabled={busy} onclick={() => (widening = null)}>{t('common.cancel')}</button></div>
              </form>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>
  <p><a href="/calendar">{t('calendar.back')}</a></p>
{/if}
{#if nameWarning}<ConfirmDialog message={t('calendar.share.names', { names: personNames(nameWarning.map((name) => ({ name }))) })} cancelLabel={t('calendar.share.edit')} confirmLabel={t('calendar.share.saveAnyway')} onconfirm={() => { nameWarning = null; void rename(true); }} oncancel={() => (nameWarning = null)} />{/if}
{#if deleting}<ConfirmDialog message={t('calendars.deleteConfirm', { name: deleting.name })} confirmLabel={t('common.delete')} onconfirm={() => void remove()} oncancel={() => (deleting = null)} />{/if}

<style>
  li.named { display: block; }
  fieldset.bare { border: 0; margin: 0; padding: 0; min-width: 0; }
  .field input, .rename input { display: block; width: 100%; max-width: 30rem; min-height: var(--target); padding: .6rem; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
</style>
