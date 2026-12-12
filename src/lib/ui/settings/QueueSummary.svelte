<script lang="ts">
  import { personal, statusWords } from './personal-words';
  import type { QueueLaneView } from '../../views/sync-queue';
  import { t } from '../t';
  import { countLabel } from './format';
  import { queueBlockerMessage, serverText } from './sync-status';
  let { lane, kind }: { lane: QueueLaneView; kind: 'events' | 'blobs' } = $props();
</script>

<div class="queue-lane">
  <h3>{kind === 'events' ? t('sync.panel.eventLane') : t('sync.panel.blobLane')}</h3>
  <ul class="plain">
    <li>{kind === 'events' ? t('sync.panel.eventCount', { count: countLabel(lane.total) }) : t('sync.panel.blobCount', { count: countLabel(lane.total) })}</li>
    <li>{t('sync.panel.acceptedEnough', { count: countLabel(lane.acceptedEnough) })}</li>
    <li>{t('sync.panel.acceptedEverywhere', { count: countLabel(lane.acceptedEverywhere) })}</li>
    <li>{t('sync.panel.everyServerRefused', { count: countLabel(lane.allTargetsRefused) })}</li>
    {#if lane.tooLarge.count > 0}<li class="problem">{t(personal('sync.panel.tooLarge', 'solo.sync.panel.tooLarge'), { count: countLabel(lane.tooLarge.count), relays: lane.tooLarge.relays.map(serverText).join(', ') })}</li>{/if}
    {#each lane.blocked as blocker (blocker.reason)}<li>{t(statusWords(queueBlockerMessage(blocker.reason)), { count: countLabel(blocker.count) })}</li>{/each}
  </ul>
</div>
