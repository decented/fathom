import { utf8 } from '../../core/bytes';
import { isFactTooLarge, MAX_CONTENT_CHARS, type SaveFailure, type SaveRequest } from '../../core';
import { WRITTEN_ON } from '../../core/model/present';
import { MediaError } from '../../platform/browser/media';
import { type MessageId, t } from '../t';

// The messages for what can go wrong in the log: every `MediaError` code (Task 15 as-built) and every way a save is refused.

const MB = 1024 * 1024;

/** The message for a media error, or null for a cancelled recording (the person did that, nothing to say). */
export function mediaErrorMessage(e: unknown): string | null {
  if (!(e instanceof MediaError)) return t('errors.generic');
  switch (e.code) {
    case 'TooLarge':
      return t('media.errTooLarge', { limit: Math.round((e.detail.limit ?? 0) / MB) });
    case 'TooLong':
      return t('media.errTooLong', { limit: Math.round((e.detail.limitSeconds ?? 0) / 60) });
    case 'ReadFailed':
      return t('media.errReadFailed');
    case 'Undecodable':
    case 'Unparseable':
      return e.detail.heic === true ? t('media.errHeic') : t('media.errUndecodable');
    case 'WrongType':
      return t('media.errWrongType');
    case 'Empty':
      return t('media.errEmpty');
    case 'EncodeFailed':
      return t('media.errEncodeFailed');
    case 'TooManyMedia':
      return t('entry.errTooManyMedia', { limit: e.detail.limit ?? 20 });
    case 'TooManyPhotos':
      return t('entry.errTooManyPhotos', { limit: e.detail.limit ?? 10 });
    case 'PermissionDenied':
      return t('media.errPermissionDenied');
    case 'NoDevice':
      return t('media.errNoDevice');
    case 'RecorderUnavailable':
      return t('media.errRecorderUnavailable');
    case 'NothingRecorded':
      return t('media.errNothingRecorded');
    case 'CaptureFailed':
      return t('media.errCaptureFailed');
    case 'Cancelled':
      return null;
  }
}

/** What a refused save (core `SaveFailure`) says, as a message id and its numbers; the screen renders it with `t()` in its markup. */
export type SaveProblem = { id: 'errors.tooLarge'; size: number; cap: number } | { id: 'errors.keysWait' | 'errors.keysWaitYours'; name: string } | { id: 'errors.keysWaitYes'; name: string; guardian: string }
  | { id: 'errors.notWriter' | 'errors.saveFailed' | 'errors.removedHere' | 'errors.keysWaitOwn' };

export function saveProblem(r: SaveFailure): SaveProblem {
  if (isFactTooLarge(r)) return { id: 'errors.tooLarge', size: r.size, cap: r.cap };
  if (r.reason === 'not-writer') return { id: 'errors.notWriter' };
  // Past this device's own cut (02 §4): it was removed, and no further try will save it.
  if (r.reason === 'refused' && r.detail === 'beyond-cut') return { id: 'errors.removedHere' };
  // Spec 04 §6: there is no key to write under now. It says whose are waited for.
  if (r.reason === 'no-key' && r.waits) {
    const { name, own, newPhone } = r.waits;
    if (own && newPhone === null) return { id: 'errors.keysWaitOwn' };
    return newPhone === null ? { id: 'errors.keysWait', name } : newPhone.by === null ? { id: 'errors.keysWaitYours', name } : { id: 'errors.keysWaitYes', name, guardian: newPhone.by };
  }
  return { id: 'errors.saveFailed' };
}

/** Words that a take-back keeps of another version (06 §3), so long that they are what can't be saved: only such a save writes a private edit that names a `create`. */
const longKeptWords = (r: SaveRequest): boolean =>
  r.tierName === 'private' && r.content.set?.[WRITTEN_ON] !== undefined && utf8(JSON.stringify(r.content.set)).length > MAX_CONTENT_CHARS / 2;

/** The message for a refused save (core `SaveFailure`); with what was to be saved, a take-back that another version stops says that. */
export function saveErrorMessage(r: SaveFailure, requests: readonly SaveRequest[] = []): string {
  if (isFactTooLarge(r) && requests.some(longKeptWords)) return t('errors.cannotTakeBack');
  return problemWords(saveProblem(r));
}

/** The words for a problem, by its id alone or with what they name. */
export function problemWords(p: SaveProblem | MessageId): string {
  if (typeof p === 'string') return t(p);
  switch (p.id) {
    case 'errors.tooLarge': return t(p.id, { size: p.size, cap: p.cap });
    case 'errors.keysWait': case 'errors.keysWaitYours': return t(p.id, { name: p.name });
    case 'errors.keysWaitYes': return t(p.id, { name: p.name, guardian: p.guardian });
    default: return t(p.id);
  }
}
