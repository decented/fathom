<script lang="ts">
  import { page } from '$app/state';
  import { FAMILY_VIEW } from '../shell/controller';
  import { shell } from '../shell/shell.svelte';
  import { t } from '../t';
  import PortfolioBuilder from './PortfolioBuilder.svelte';
  import PortfolioDocument from './PortfolioDocument.svelte';

  // The three portfolio screens (spec 10 §3), chosen by the Timeline route's query so that the app's route table does not grow (the first-load budget is
  // spent): `?portfolio=new` makes one (a real id is 32 hex, so `new` is never an id), `?portfolio=<id>&edit` edits it, `?portfolio=<id>` opens its readable
  // document. The person comes from `owner`, else the person being viewed. Loaded only when a portfolio is opened.
  const id = $derived(page.url.searchParams.get('portfolio') ?? '');
  const viewer = $derived(shell.snap.profile?.person ?? '');
  const asked = $derived(page.url.searchParams.get('owner'));
  const viewing = $derived(shell.snap.viewing === null || shell.snap.viewing === FAMILY_VIEW ? viewer : shell.snap.viewing);
  const owner = $derived(asked !== null && shell.snap.people.some((m) => m.pubkey === asked) ? asked : viewing);
  const editing = $derived(page.url.searchParams.has('edit'));
</script>

{#if id === ''}
  <p role="alert">{t('errors.notFound')}</p>
{:else if id === 'new'}
  <PortfolioBuilder mode="new" />
{:else if editing}
  {#key id}<PortfolioBuilder mode="edit" {id} />{/key}
{:else}
  {#key `${owner}|${id}`}<PortfolioDocument {owner} {id} />{/key}
{/if}
