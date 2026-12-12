<script lang="ts">
  import { page } from '$app/state';
  import { timeline, dateIn } from '$lib/views';
  import { portfolioProofSelection } from '$lib/views/portfolio';
  import type { ProofItemType, ProofSummary } from '$lib/core/proof/format';
  import { liveSnapshot } from '../log/live.svelte';
  import { longDate } from '../log/format';
  import { deviceClock } from '../plan/browser';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t, type MessageId } from '../t';

  // Making an evidence file (spec 10 §4): the viewed person's items, each with a "show text" switch (on by default) and, for an entry, a media switch (off by default).
  // The selection is handed over as it stands. A portfolio (10 §3 output 2) hands over its own, as `?proof=<portfolio id>` (with `&owner=` when it is not the person
  // being viewed): only its items, in its order, each chosen with its text shown and its photos as the portfolio says; the person can still switch any off. Items
  // this device can't offer are left out and counted. Before making it: a warning when a chosen item isn't confirmed yet. After: what went in. The building and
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

  let name = $state('');
  let named = false;
  $effect(() => {
    if (!named && who) {
      named = true;
      name = who.name;
    }
  });
  // Per item: chosen, text withheld (the switch shows "show text", on by default), media included (off by default).
  const picked = $state<Record<string, boolean>>({});
  const hidden = $state<Record<string, boolean>>({});
  const media = $state<Record<string, boolean>>({});
  // A portfolio's selection is the starting point: everything chosen, text on, photos as the portfolio says. Seeded once, when it first reads; after that the
  // switches are the person's.
  let seeded = false;
  $effect(() => {
    if (seeded || !fromPortfolio) return;
    seeded = true;
    for (const i of fromPortfolio.items) {
      picked[`${i.type}:${i.item}`] = true;
      media[`${i.type}:${i.item}`] = i.includeMedia;
    }
  });
  const chosen = $derived(rows.filter((r) => picked[r.key] === true));
  // A changed choice makes any earlier warning stale, so the next press checks again rather than making the file "anyway" with the old counts.
  const toggle = (map: Record<string, boolean>, key: string) => (e: Event & { currentTarget: HTMLInputElement }): void => {
    map[key] = e.currentTarget.checked;
    if (view.kind === 'warn') view = { kind: 'idle' };
  };
  const untoggle = (map: Record<string, boolean>, key: string) => (e: Event & { currentTarget: HTMLInputElement }): void => {
    map[key] = !e.currentTarget.checked;
    if (view.kind === 'warn') view = { kind: 'idle' };
  };

  type View =
    | { kind: 'idle' }
    | { kind: 'busy' }
    | { kind: 'warn'; n: number; leftOut: number }
    | { kind: 'saved'; name: string | null; summary: ProofSummary }
    | { kind: 'problem'; why: MessageId };
  let view = $state.raw<View>({ kind: 'idle' });

  const problemOf: Record<string, MessageId> = {
    'no-items': 'proof.problem.noItems',
    'no-batches': 'proof.problem.noBatches',
    'too-large': 'proof.problem.tooLarge',
    unreadable: 'proof.problem.unreadable',
    closed: 'proof.problem.failed',
  };

  async function make(anyway: boolean): Promise<void> {
    const session = shell.snap.session;
    const snap = live.value;
    if (view.kind === 'busy' || !session || !snap) return;
    if (chosen.length === 0) {
      view = { kind: 'problem', why: 'proof.problem.noItems' };
      return;
    }
    const items = chosen.map((r) => ({ item: r.item, type: r.type, showText: hidden[r.key] !== true, includeMedia: r.type === 'entry' && media[r.key] === true }));
    view = { kind: 'busy' };
    try {
      const [proof, files] = await Promise.all([import('../../app/proof-export'), import('../device-files')]);
      const open = proof.unconfirmedChosen(snap, person, items);
      if ((open.unconfirmed > 0 || open.leftOut > 0) && !anyway) {
        view = { kind: 'warn', n: open.unconfirmed, leftOut: open.leftOut };
        return;
      }
      const made = await session.withHost((host) => proof.makeProof(host.fathom(), { person, name, items }));
      if (!made.ok) {
        view = { kind: 'problem', why: problemOf[made.reason] ?? 'proof.problem.failed' };
        return;
      }
      const clock = deviceClock();
      const saved = await files.saveDeviceProof(window, made.bytes, proof.proofFileName(dateIn(clock.nowSec, clock.tz)));
      view = saved === null ? { kind: 'idle' } : { kind: 'saved', name: saved.name, summary: made.summary };
    } catch (e) {
      console.error(e);
      view = { kind: 'problem', why: 'proof.problem.failed' };
    }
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
    <input id="proof-name" type="text" maxlength="100" bind:value={name} />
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
            <input type="checkbox" checked={picked[r.key] === true} onchange={toggle(picked, r.key)} />
            <span>
              {#if r.type === 'project'}{t('proof.project', { title: r.title })}{:else if r.type === 'todo'}{t('proof.todo', { title: r.title })}{:else}{r.title || t('proof.untitled')}{/if}
              <span class="when">{longDate(r.date)}</span>
            </span>
          </label>
          {#if picked[r.key] === true}
            <div class="switches">
              <label><input type="checkbox" checked={hidden[r.key] !== true} onchange={untoggle(hidden, r.key)} /> {t('proof.showText')}</label>
              {#if r.type === 'entry'}<label><input type="checkbox" checked={media[r.key] === true} onchange={toggle(media, r.key)} /> {t('proof.includeMedia')}</label>{/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  <p class="note">{t('proof.bindings', { name: name || t('proof.thisPerson') })}</p>
  <p class="note">{t('proof.mediaKeys')}</p>

  {#if view.kind === 'warn'}
    <div class="warn" role="alert">
      {#if view.n > 0}<p>{t('proof.unconfirmed', { n: view.n })}</p>{/if}
      {#if view.leftOut > 0}<p>{t('proof.leftOut', { n: view.leftOut })}</p>{/if}
    </div>
  {/if}
  <div class="actions">
    <button type="button" class="primary" aria-disabled={view.kind === 'busy'} onclick={() => void make(view.kind === 'warn')}>
      {view.kind === 'warn' ? t('proof.makeAnyway') : t('proof.make')}
    </button>
  </div>
  <div role="status">
    {#if view.kind === 'busy'}
      <p>{t('proof.making')}</p>
    {:else if view.kind === 'saved'}
      <p>{view.name === null ? t('proof.savedNoName') : t('proof.saved', { name: view.name })}</p>
      <ul class="went" aria-label={t('proof.went')}>
        <li>{t('proof.wentItems', { count: view.summary.items })}</li>
        <li>{t('proof.wentDisclosed', { count: view.summary.disclosed })}</li>
        <li>{t('proof.wentWithheld', { count: view.summary.withheld })}</li>
        <li>{t('proof.wentMedia', { count: view.summary.media })}</li>
        {#if view.summary.mediaMissing > 0}<li>{t('proof.wentMissing', { count: view.summary.mediaMissing })}</li>{/if}
        {#if view.summary.leftOut > 0}<li>{t('proof.wentLeftOut', { count: view.summary.leftOut })}</li>{/if}
        {#if view.summary.skipped > 0}<li>{t('proof.wentSkipped', { count: view.summary.skipped })}</li>{/if}
      </ul>
      <p><a href="/verify">{t('proof.check')}</a></p>
    {/if}
  </div>
  {#if view.kind === 'problem'}
    <p class="problem" role="alert">{t(view.why)}</p>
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
  .pick,
  .switches label {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    min-height: var(--target);
    overflow-wrap: anywhere;
  }
  .switches {
    padding-left: 1.75rem;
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
