/** The sealed event content exceeds MAX_CONTENT_CHARS (spec06§4/05§6).
 * Size and cap count encrypted string UTF16 code units, rather than plaintext bytes. */
export type FactTooLarge = { ok: false; reason: 'fact-too-large'; size: number; cap: number; detail?: string };

/** Shared lightweight discriminator; the ordinary writer implementation loads separately. */
export function isFactTooLarge(r: { ok: boolean; reason?: string }): r is FactTooLarge {
  return !r.ok && r.reason === 'fact-too-large';
}
