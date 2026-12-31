import { cryptoRng, type FactType, type Fathom } from '../../core';
import { saveErrorMessage } from '../log/errors';
import { stopSharingRequests } from '../plan/stop-sharing';
import { t } from '../t';

/** "Stop sharing it" and "Stop sharing them all" (06 §3 "Still shared"): the newest snapshot at the press, one save for all. Resolves the words for a save that failed, or null. */
export async function endSharing(fathom: Fathom, owner: string, items: readonly { item: string; type: FactType }[]): Promise<string | null> {
  try {
    const snap = fathom.snapshot();
    if (snap === null) return t('errors.saveFailed');
    const requests = stopSharingRequests({ snap, owner, items, rng: cryptoRng });
    if (requests.length === 0) return null;
    const result = await fathom.saveMany(requests);
    if (result.ok) return null;
    // A press adds nothing of its own, so what is too long is what it would keep.
    return result.reason === 'fact-too-large' ? t('errors.cannotTakeBack') : saveErrorMessage(result);
  } catch {
    return t('errors.saveFailed');
  }
}
