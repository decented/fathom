<script lang="ts">
  import { page } from '$app/state';
  import { timeline, dateIn } from '$lib/views';
  import { portfolioProofSelection } from '$lib/views/portfolio';
  import type { ProofItemType } from '$lib/core/proof/format';
  import { proofEarlier } from '$lib/core/proof/versions';
  import { liveSnapshot } from '../log/live.svelte';
  import { longDate } from '../log/format';
  import { deviceClock } from '../plan/browser';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { fileProblem } from '../file-problem';
  import { t } from '../t';
  import { earlierNote, earlierWords, makeEvidence, ProofForms, type ProofMaking, problemWords } from './form.svelte';
  import ItemSwitches from './ItemSwitches.svelte';

  // Making an evidence file (spec 10 §4): the viewed person's items, each with a "show text" switch (on by default) and, for an entry, a media switch (off by default).
  // The selection is handed over as it stands. A portfolio (10 §3 output 2) hands over its own, as `?proof=<portfolio id>` (with `&owner=` when it is not the person
  // being viewed): only its items, in its order, each chosen with its text shown and its photos as the portfolio says; the person can still switch any off. Items
  // this device can't offer are left out and counted. A chosen item that was changed since says that its earlier versions go in too. Before making it: a warning when a chosen item isn't confirmed yet. After: what went in. The building and
  // saving code is loaded when the button is pressed. Nothing goes over the network.
  const live = liveSnapshot();
  const tz = deviceClock().tz;
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const portfolioId = $derived(page.url.searchParams.get('proof') ?? '');
  const asked = $derived(page.url.searchParams.get('owner'));
  // A portfolio's person is the one it belongs to, as on the portfolio page.
  const person = $derived(portfolioId !== '' && asked !== null && shell.snap.people.some((m) => m.pubkey === asked) ? asked : viewing);
  const who = $derived(shell.snap.people.find((m) => m.pubkey === person));
  const fromPortfolio = $derived(portfolioId === '' || !live.value ? null : portfolioProofSelection(live.value, person, portfolioId, viewer, tz));

  interface Row {
    key: string;
    item: string;
    type: ProofItemType;
    title: string;
    date: string;
  }
  const rows = $derived.by((): Row[] => {
    if (!live.value) return [];
    if (portfolioId !== '') return (fromPortfolio?.items ?? []).map((i) => ({ key: `${i.type}:${i.item}`, item: i.item, type: i.type, title: i.title, date: i.date }));
    const out: Row[] = [];
    for (const m of timeline(live.value, person, {}, tz)) {
      for (const i of m.items) {
        if (i.kind === 'removed' || out.some((r) => r.key === `${i.kind}:${i.id}`)) continue;
        out.push({ key: `${i.kind}:${i.id}`, item: i.id, type: i.kind, title: i.title, date: i.date });
      }
    }
    return out;
  });

  const forms = new ProofForms();
  const form = $derived(forms.for(person, portfolioId));
  $effect(() => {
    form.offerName(who?.name);
  });
  $effect(() => {
    if (fromPortfolio) form.seed(fromPortfolio.items);
  });
  // A changed choice makes any earlier warning stale, so the next press checks again rather than making the file "anyway" with the old counts.
  const toggle = (map: Record<string, boolean>, key: string) => (e: Event & { currentTarget: HTMLInputElement }): void => {
    map[key] = e.currentTarget.checked;
    if (form.view.kind === 'warn') form.view = { kind: 'idle' };
  };
  const untoggle = (map: Record<string, boolean>, key: string) => (e: Event & { currentTarget: HTMLInputElement }): void => {
    map[key] = !e.currentTarget.checked;
    if (form.view.kind === 'warn') form.view = { kind: 'idle' };
  };

  const earlierOf = (r: Row) => (live.value ? proofEarlier(live.value, person, r.item, r.type) : { versions: false, media: false });
  const note = $derived(earlierNote(rows.filter((r) => form.picked[r.key] === true).map((r) => earlierWords(earlierOf(r), form.hidden[r.key] !== true, r.type === 'entry' && form.media[r.key] === true))));

  // The session is the one open at the press, not whatever is open once the code has loaded.
  const making = (session: NonNullable<typeof shell.snap.session>): ProofMaking => ({
    async load() {
      const [proof, files] = await Promise.all([import('../../app/proof-export'), import('../device-files')]);
      return {
        check: proof.unconfirmedChosen,
        build: ({ person, name, items }) => shell.ordinary(() => proof.exportProof(session, { person, name, items })),
        save: (bytes) => {
          const clock = deviceClock();
          return files.saveDeviceProof(window, bytes, proof.proofFileName(dateIn(clock.nowSec, clock.tz)));
        },
        why: (e) => fileProblem(e, 'proof.problem.failed'),
      };
    },
  });

  function make(anyway: boolean): void {
    const session = shell.snap.session, snap = live.value;
    if (!session || !snap) return;
    void makeEvidence(form, { snap, person: () => person, rows, anyway }, making(session));
  }
</script>

<section class="proof" aria-labelledby="proof-h">
  <h1 id="proof-h">{t('proof.title')}</h1>
  <p>{t('proof.intro')}</p>
  {#if portfolioId !== '' && live.value && fromPortfolio === null}
    <p role="status">{t('errors.notFound')}</p>
    <p><a href="/timeline">{t('common.back')}</a></p>
  {:else}
  {#if fromPortfolio}
    <p>{t('proof.fromPortfolio', { title: fromPortfolio.title })}</p>
    {#if fromPortfolio.leftOut > 0}<p class="note" role="status">{fromPortfolio.leftOut === 1 ? t('proof.portfolioLeftOut.one') : t('proof.portfolioLeftOut.many', { count: String(fromPortfolio.leftOut) })}</p>{/if}
    <p><a href={`/timeline?portfolio=${portfolioId}&owner=${person}`}>{t('proof.backToPortfolio')}</a></p>
  {:else}
    <p><a href="/timeline">{t('common.back')}</a></p>
  {/if}

  <div class="field">
    <label for="proof-name">{t('proof.name')}</label>
    <input id="proof-name" type="text" maxlength="100" bind:value={form.name} />
  </div>

  <h2>{t('proof.items')}</h2>
  {#if live.value === null}
    <p role="status">{t('common.loading')}</p>
  {:else if rows.length === 0}
    <p class="empty">{t('proof.none')}</p>
  {:else}
    <ul class="rows">
      {#each rows as r (r.key)}
        <li>
          <label class="pick">
            <input type="checkbox" checked={form.picked[r.key] === true} onchange={toggle(form.picked, r.key)} />
            <span>
              {#if r.type === 'project'}{t('proof.project', { title: r.title })}{:else if r.type === 'todo'}{t('proof.todo', { title: r.title })}{:else}{r.title || t('proof.untitled')}{/if}
              <span class="when">{longDate(r.date)}</span>
            </span>
          </label>
          {#if form.picked[r.key] === true}
            <ItemSwitches id={`proof-earlier-${r.type}-${r.item}`} entry={r.type === 'entry'} showText={form.hidden[r.key] !== true} includeMedia={form.media[r.key] === true} earlier={earlierOf(r)} ontext={untoggle(form.hidden, r.key)} onmedia={toggle(form.media, r.key)} />
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <p class="note">{t('proof.bindings', { name: form.name || t('proof.thisPerson') })}</p>
  <p class="note">{t('proof.mediaKeys')}</p>

  {#if form.view.kind === 'warn'}
    <div class="warn" role="alert">
      {#if form.view.n > 0}<p>{form.view.n === 1 ? t('proof.unconfirmed.one') : t('proof.unconfirmed.many', { n: String(form.view.n) })}</p>{/if}
      {#if form.view.leftOut > 0}<p>{form.view.leftOut === 1 ? t('proof.leftOut.one') : t('proof.leftOut.many', { n: String(form.view.leftOut) })}</p>{/if}
    </div>
  {/if}
  {#if note}<p class="note">{t(note)}</p>{/if}
  <div class="actions">
    <button type="button" class="primary" aria-disabled={form.view.kind === 'busy'} onclick={() => make(form.view.kind === 'warn')}>
      {form.view.kind === 'warn' ? t('proof.makeAnyway') : t('proof.make')}
    </button>
  </div>
  <div role="status">
    {#if form.view.kind === 'busy'}
      <p>{t('proof.making')}</p>
    {:else if form.view.kind === 'saved'}
      <p>{form.view.name === null ? t('proof.savedNoName') : t('proof.saved', { name: form.view.name })}</p>
      <ul class="went" aria-label={t('proof.went')}>
        <li>{t('proof.wentItems', { count: form.view.summary.items })}</li>
        <li>{t('proof.wentDisclosed', { count: form.view.summary.disclosed })}</li>
        <li>{t('proof.wentWithheld', { count: form.view.summary.withheld })}</li>
        <li>{t('proof.wentMedia', { count: form.view.summary.media })}</li>
        {#if form.view.summary.mediaMissing > 0}<li>{t('proof.wentMissing', { count: form.view.summary.mediaMissing })}</li>{/if}
        {#if form.view.summary.leftOut > 0}<li>{t('proof.wentLeftOut', { count: form.view.summary.leftOut })}</li>{/if}
        {#if form.view.summary.skipped > 0}<li>{t('proof.wentSkipped', { count: form.view.summary.skipped })}</li>{/if}
      </ul>
      <p><a href="/verify">{t('proof.check')}</a></p>
    {/if}
  </div>
  {#if form.view.kind === 'problem'}
    <p class="problem" role="alert">{t(problemWords(form.view.why, shell.snap.profile, shell.snap.profiles))}</p>
  {/if}
  {/if}
</section>

<style>
  .proof {
    max-width: 50rem;
    min-width: 0;
  }
  .field {
    display: grid;
    gap: 0.25rem;
    margin-bottom: var(--gap);
  }
  input[type='text'] {
    min-height: var(--target);
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    max-width: 100%;
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .rows li {
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }
  .pick {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    min-height: var(--target);
    overflow-wrap: anywhere;
  }
  .when {
    display: block;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
  .empty,
  .note {
    color: var(--text-muted);
  }
  .warn p {
    margin: 0.25rem 0;
  }
  .warn {
    background: var(--warn-bg);
    color: var(--warn-text);
    padding: 0.5rem 0.75rem;
    border-radius: var(--radius);
  }
  .problem {
    color: var(--danger);
  }
  .actions {
    margin: var(--gap) 0;
  }
</style>
