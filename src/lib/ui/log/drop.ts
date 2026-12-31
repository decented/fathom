import { type FileLike, pickedFile, type PickedFile } from '../../platform/browser/files';
import { mediaTypeOf } from '../../platform/browser/media';

// Photos dropped on the entry editor (spec 07 §5). They go the same way as photos from the picker, with the same limits and refusals.

/** True for a drag that carries files. A drag of text or a link stays the browser's, so words can still be dragged into the text. */
export const holdsFiles = (drag: { readonly types: readonly string[] } | null): boolean => drag !== null && drag.types.includes('Files');

/** The photos among dropped files, in order, and whether anything else was among them. A type the system does not know counts as a photo, as it does from the picker: reading it decides. */
export function droppedPhotos(files: readonly FileLike[]): { photos: PickedFile[]; refused: boolean } {
  const photos = files.filter((f) => mediaTypeOf(f.type) === 'photo');
  return { photos: photos.map(pickedFile), refused: photos.length < files.length };
}
