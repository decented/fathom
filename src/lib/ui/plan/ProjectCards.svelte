<script lang="ts">
  import type { Clock, ProjectRow } from '$lib/views';
  import { dateIn } from '$lib/views';
  import { longDate } from '../log/format';
  import { t } from '../t';
  import { deadlineText } from './format';

  // The project cards in the 08 §2 groups: active, then done, then archived (the order comes from the view model). Shared by Plan's own list and its
  // "Shared with you" list. `sharedBy` set means another person's project: the card links with its owner and names who shared it instead of the badge.
  let { solo = false, rows, clock, idPrefix, sharedBy }: { solo?: boolean; rows: readonly ProjectRow[]; clock: Clock; idPrefix: string; sharedBy?: (owner: string) => string | null } = $props();

  const active = $derived(rows.filter((p) => p.status === 'active'));
  const done = $derived(rows.filter((p) => p.status === 'done'));
  const archived = $derived(rows.filter((p) => p.status === 'archived'));
  const href = (p: ProjectRow): string => (sharedBy ? `/plan/project/${p.id}?owner=${p.owner}` : `/plan/project/${p.id}`);
</script>

{#snippet cards(list: readonly ProjectRow[], label: string, id: string)}
  {#if list.length > 0}
    <section aria-labelledby={`${idPrefix}-${id}`}>
      <h3 id={`${idPrefix}-${id}`}>{label}</h3>
      <ul>
        {#each list as p (`${p.owner}|${p.id}`)}
          <li>
            <a class="card" href={href(p)}>
              <span class="title">{p.title}</span>
              <span class="meta">
                {#if sharedBy}
                  {@const name = sharedBy(p.owner)}
                  <span class="plan-chip">{name === null ? t(solo ? 'solo.sharedByUnknown' : 'plan.sharedByUnknown') : t('plan.sharedBy', { name })}</span>
                {:else if p.shared}
                  <span class="plan-chip">{t(solo ? 'solo.sharedProject' : 'plan.sharedBadge')}</span>
                {/if}
                {#if p.deadline.kind !== 'none'}<span>{deadlineText(p.deadline, clock.tz)}</span>{/if}
                <span>{t('entry.linkedCount', { count: p.linkedEntries })}</span>
                <span>{t('plan.openTodosCount', { count: p.openTodos })}</span>
                <span>{t('plan.lastActivity', { date: longDate(dateIn(p.lastActivityAt, clock.tz)) })}</span>
              </span>
            </a>
          </li>
        {/each}
      </ul>
    </section>
  {/if}
{/snippet}

{@render cards(active, t('plan.statusActive'), 'active')}
{@render cards(done, t('plan.statusDone'), 'done')}
{@render cards(archived, t('plan.statusArchived'), 'archived')}

<style>
  h3 {
    font-size: 1rem;
    margin: var(--gap) 0 0.25rem;
    color: var(--text-muted);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .card {
    display: grid;
    gap: 0.25rem;
    padding: 0.5rem 0.75rem;
    min-height: var(--target);
    margin-bottom: 0.375rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--text);
    text-decoration: none;
  }
  .title {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.75rem;
    font-size: 0.875rem;
    color: var(--text-muted);
  }
</style>
