<script lang="ts">
  import type { Clock, ProjectRow } from '$lib/views';
  import { t } from '../t';
  import ProjectCards from './ProjectCards.svelte';

  // "Shared with you" (spec 08 §4, 15 §1): the projects other family members have shared, in the own list's rows and order. Read-only: a row opens
  // the project page. With none to show the section is not drawn at all (the own list says "No projects yet"; this one has nothing to say).
  let { solo = false, rows, clock, nameOf }: { solo?: boolean; rows: readonly ProjectRow[]; clock: Clock; nameOf: (owner: string) => string | null } = $props();
</script>

{#if rows.length > 0}
  <section aria-labelledby="shared-projects-h" class="shared-projects">
    <h2 id="shared-projects-h">{t('plan.sharedWithYou')}</h2>
    <ProjectCards {solo} {rows} {clock} idPrefix="sp" sharedBy={nameOf} />
  </section>
{/if}

<style>
  .shared-projects {
    min-width: 0;
    margin-top: calc(var(--gap) * 2);
  }
</style>
