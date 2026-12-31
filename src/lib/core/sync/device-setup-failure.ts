// How a failed device set-up step is told apart (02 §3). A step that failed and then failed to clean up reports both together, as an `AggregateError` (platform/browser/device-setup-fresh-key.ts), so a
// classification that reads the thrown error's own name or class alone sees `AggregateError` and loses what the work said or what the keychain did.

const MAX_DEPTH = 4, MAX_NODES = 32;

/** The errors a failure is made of: the error itself, or, for an `AggregateError`, each of its `errors`, found the same way (a few levels deep, so a cycle cannot hang this). */
export function failureParts(error: unknown, depth = 0): unknown[] {
  if (error instanceof AggregateError && depth < MAX_DEPTH) return [...error.errors].flatMap(inner => failureParts(inner, depth + 1));
  return [error];
}

/** Everything a failure is made of: the error, each of an `AggregateError`'s `errors` and every `.cause`, found the same way, a few levels deep and each error once, so a cycle cannot hang this. */
function failureChain(error: unknown): unknown[] {
  const found: unknown[] = [];
  const walk = (at: unknown, depth: number): void => {
    if (found.includes(at) || found.length >= MAX_NODES) return;
    found.push(at);
    if (depth >= MAX_DEPTH || typeof at !== 'object' || at === null) return;
    if (at instanceof AggregateError) for (const inner of at.errors) walk(inner, depth + 1);
    walk((at as { cause?: unknown }).cause, depth + 1);
  };
  walk(error, 0);
  return found;
}

/** The desktop app's KeyStore names a keychain that did not answer `KeychainUnavailable` (platform/desktop/vault.ts); nothing else gives that name. A step wraps what failed in it (a held
 * transfer, a cleanup beside the work), so this looks through `.cause` and an `AggregateError`'s `errors` too. */
export const keychainDidNotAnswer = (error: unknown): boolean => failureChain(error).some(part => part instanceof Error && part.name === 'KeychainUnavailable');

/** A bound of this device refused what a set-up holds (`scope-too-large`), whichever step and class of error said so: the same history meets the same bound, so starting again can't help. */
export const setupTooLarge = (error: unknown): boolean => failureChain(error).some(part => part instanceof Error && (part as { reason?: unknown }).reason === 'scope-too-large');

/** The first part of a failure that is one of `kind`: a set-up's own held reason, which must not be lost because a cleanup failed beside it. */
export function failureHeld<T extends Error>(error: unknown, kind: abstract new (...args: never[]) => T): T | undefined {
  return failureParts(error).find((part): part is T => part instanceof kind);
}
