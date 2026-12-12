import { isFactTooLarge, type SaveFailure } from '../../core';
import { MediaError } from '../../platform/browser/media';
import { t } from '../t';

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
export type SaveProblem = { id: 'errors.tooLarge'; size: number; cap: number } | { id: 'errors.notWriter' | 'errors.saveFailed' };

export function saveProblem(r: SaveFailure): SaveProblem {
  if (isFactTooLarge(r)) return { id: 'errors.tooLarge', size: r.size, cap: r.cap };
  if (r.reason === 'not-writer') return { id: 'errors.notWriter' };
  return { id: 'errors.saveFailed' };
}

/** The message for a refused save (core `SaveFailure`). */
export function saveErrorMessage(r: SaveFailure): string {
  const p = saveProblem(r);
  return p.id === 'errors.tooLarge' ? t(p.id, { size: p.size, cap: p.cap }) : t(p.id);
}
