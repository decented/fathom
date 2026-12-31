/** A save. Null at the call boundary means cancellation; a null name
 * means the provider saved the file without reporting its display name. */
export interface SavedFile {
  readonly name: string | null;
  /** A browser download: it was started, and the page is never told whether the file was kept (cancelled, a full disk). Only the person can say. Absent: the platform reported the finished save. */
  readonly unconfirmed?: true;
}

/** The person chose a file that already holds something, and the platform cannot replace it safely (Android's picker writes in place): nothing was written, and they are asked for a new name. */
export class FileNameTaken extends Error {
  constructor() {
    super('The chosen file already exists');
    this.name = 'FileNameTaken';
  }
}

/** The platform could not tell whether the chosen place already holds a file, so nothing was written there: they are asked for another place. */
export class FilePlaceUnknown extends Error {
  constructor() {
    super('The chosen place could not be checked');
    this.name = 'FilePlaceUnknown';
  }
}
