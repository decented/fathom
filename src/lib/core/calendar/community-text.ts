// Organiser text, made safe to show (C2, spec 09 section 13). A community's titles, places and descriptions are written by someone the family does not know. They are shown as text and never as
// markup (the screens interpolate them); these also remove the characters that would make them draw over, or reorder, what is around them: control characters, and the invisible
// direction marks, embeddings, overrides and isolates. Joiners (used inside emoji and some scripts) are kept.

/** Text for one line (a title, a place): the characters above, and line breaks, become spaces. */
export function lineText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** Text for a paragraph (a description): as above, but tabs and line breaks stay. */
export function blockText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '').trim();
}
