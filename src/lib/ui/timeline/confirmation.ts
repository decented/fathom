import type { Confirmation } from '$lib/views';
import { t } from '../t';

/**
 * Spec 10 §1: a timeline item's state in words (meaning is never carried by colour or a mark alone). "Anchored" is what the item's batch proof
 * claims; it has not been checked against Bitcoin here (docs/m7-timestamps.md). The block is a number, written plainly as explorers write it.
 */
export function confirmationWords(c: Confirmation): string {
  if (c === 'confirmed') return t('sync.confirmed');
  if (c === 'timestamp-pending') return t('sync.timestampPending');
  if (c === 'not-yet-confirmed') return t('sync.notConfirmed');
  return t('sync.anchored', { block: String(c.height) });
}
