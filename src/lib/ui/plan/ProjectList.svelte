<script lang="ts">
  import type { Clock, ProjectRow } from '$lib/views';
  import { t } from '../t';
  import ProjectCards from './ProjectCards.svelte';

  // The project list (spec 08 §2): active first (nearest deadline first, then most recent activity), then done, then archived. Each card shows
  // title, deadline, linked-entry count and last activity. The order comes from the view model.
  let { solo = false, rows, clock, readOnly, canAdd, waiting = false }: { waiting?: boolean; solo?: boolean; rows: readonly ProjectRow[]; clock: Clock; readOnly: boolean; canAdd: boolean } = $props();
</script>

<section aria-labelledby="projects-h" class="projects">
  <h2 id="projects-h">{t('plan.projects')}</h2>
  {#if canAdd && !readOnly}
    <a class="button plan-link-button" href="/plan/project/new">{t('plan.newProject')}</a>
  {/if}
  {#if rows.length === 0}
    <p class="empty">{waiting ? t('waits.nothingHere') : t('plan.emptyProjects')}</p>
  {:else}
    <ProjectCards {solo} {rows} {clock} idPrefix="p" />
  {/if}
</section>

<style>
  .projects {
    min-width: 0;
  }
  .empty {
    color: var(--text-muted);
  }
</style>
