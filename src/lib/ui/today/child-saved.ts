import type { SessionState } from '../../app/runtime';
import type { SyncPanel } from '../../views/sync';
import { syncIndicator } from '../shell/indicator';

/**
 * Whether a child's Today can say everything is saved on this device: nothing is refused or held back, no key is lost, and nothing needs a person. A
 * change that only waits to be confirmed is saved.
 */
export function everythingSaved(panel: Pick<SyncPanel, 'parked' | 'storageMode'>, session: Pick<SessionState, 'scheduler' | 'signerNeedsTap' | 'keyLost'> | null): boolean {
  if (panel.parked.length > 0 || session?.keyLost) return false;
  if (session?.scheduler.waiting.some((w) => w.reason === 'key-lost')) return false;
  const { kind } = syncIndicator(session?.scheduler ?? null, session?.signerNeedsTap === true, panel.storageMode);
  return kind !== 'problem' && kind !== 'unavailable';
}
