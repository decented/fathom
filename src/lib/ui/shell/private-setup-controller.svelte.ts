import { openingAborted } from '../../core/opening';
import type { createPhysicalRetirement } from './physical-retirement';
import type { SetupRootMode } from './setup-lifecycle';

type Closable = { close(): void | Promise<void> };
/** A closed composition-root view. Check every new private command before its
 * options/getters/imports, including Retry within the same controller. Cleanup
 * remains callable and owns actual completion independently of display state. */
export function bindPrivateSetupController<T extends Closable>(actual: T, deps: {
  kind: 'target' | 'source'; mode(): SetupRootMode;
  resources: ReturnType<typeof createPhysicalRetirement>; checkSignerRetirement(): void;
}): T {
  let closed = false, closing: Promise<void> | null = null;
  // A screen's derived view reads this through `state`. The controller's own last state change comes before the retirement below finishes, so without a signal of its
  // own the screen would stay on 'closing': "Loading", with its button disabled, until Back.
  let settled = $state(false);
  const commands = new Set(['inspect', 'select', 'start', 'resume', 'prepare', 'packet', 'hello', 'transferHello', 'send', 'remove', 'receive', 'confirm', 'stage', 'refreshClock']);
  const check = (): void => {
    if (closed || deps.mode() !== deps.kind) throw openingAborted();
    deps.resources.check(); deps.checkSignerRetirement();
  };
  const close = (): Promise<void> => {
    if (closing) return closing;
    let yes!: () => void, no!: (error: unknown) => void;
    closing = new Promise<void>((resolve, reject) => { yes = resolve; no = reject; }); void closing.catch(() => {}); closed = true;
    const retired = deps.resources.run(() => {
      const method = actual.close, pending = method.call(actual);
      return Promise.resolve(pending).then(() => { deps.resources.check(); deps.checkSignerRetirement(); });
    }, true);
    void retired.then(() => { settled = true; yes(); }, error => { settled = true; no(error); }); return closing;
  };
  // Controllers are frozen. A separate frozen view avoids Proxy invariants for
  // their nonconfigurable method properties and never forwards their provider.
  const facade: Record<PropertyKey, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(actual)) {
    const command = commands.has(String(key)) ? (...args: unknown[]) => {
      check(); const method = Reflect.get(actual, key, actual) as (...values: unknown[]) => unknown; return method.apply(actual, args);
    } : null;
    Object.defineProperty(facade, key, { enumerable: true, get() {
      if (key === 'close') return close;
      if (command) return command;
      if (closed && (key === 'initial' || key === 'initialState')) return null;
      const value: unknown = Reflect.get(actual, key, actual);
      if (closed && key === 'state' && value && typeof value === 'object') return Object.freeze({ ...value,
        phase: settled ? 'closed' : 'closing', words: null, qr: null, uri: null, dialogue: null });
      return value;
    } });
  }
  return Object.freeze(facade) as unknown as T;
}
