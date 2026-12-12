/** Load the session engine only when an actual profile needs it. The caller owns
 * this whole promise; cancellation before/after import prevents later key access
 * or core construction with borrowed bytes from a cancelled opening. */
export async function loadFathom(check: () => void): Promise<typeof import('../core/session')> {
  check();
  let module: typeof import('../core/session');
  try { module = await import('../core/session'); }
  catch (error) { check(); throw error; }
  check(); return module;
}
