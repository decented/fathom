import { FileNameTaken, FilePlaceUnknown } from '../platform/saved-file';
import type { MessageId } from './t';

/** What a screen says when a file could not be saved: that the name is taken or the place could not be checked, when that is why, else the screen's own sentence. */
export function fileProblem(error: unknown, otherwise: MessageId): MessageId {
  if (error instanceof FilePlaceUnknown) return 'files.placeUnknown';
  return error instanceof FileNameTaken ? 'files.nameTaken' : otherwise;
}
