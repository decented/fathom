// The registry behind `t()` (spec 13 §5). A message is added by the Vite plugin in scripts/message-registry.mjs, which makes every module that names a
// message id import that one message's registration, so the first page holds only the messages its own modules name. `t()` stays synchronous.

export type Message = (inputs: Record<string, unknown>) => string;

const messages = new Map<string, Message>();

/** Called by the generated `virtual:fathom-message/<id>` modules, never by hand. */
export function register(id: string, message: unknown): void {
  messages.set(id, message as Message);
}

const reported = new Set<string>();

/**
 * The message for an id. An id no loaded module names has no message and is a bug. In tests and dev that throws, so the mistake is caught; in a production
 * build it must not take the page down, so the message renders as its id (the en-GB text would pull the whole catalogue into the first page again) and the
 * mistake is reported once per id through the app's error reporting (`console.error`, as every other unexpected error is).
 * @param production defaults to the build mode; a test passes it to exercise both
 */
export function lookup(id: string, production: boolean = import.meta.env.PROD): Message {
  const message = messages.get(id);
  if (message) return message;
  const problem = new Error(`Message "${id}" is not registered: no loaded module names it (scripts/message-registry.mjs)`);
  if (!production) throw problem;
  if (!reported.has(id)) {
    reported.add(id);
    console.error(problem);
  }
  return () => id;
}
