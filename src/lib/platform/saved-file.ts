/** A completed save. Null at the call boundary means cancellation; a null name
 * means the provider saved the file without reporting its display name. */
export interface SavedFile { readonly name: string | null }
