// Spec 13 §5: every user-facing string is a Paraglide message called through this one wrapper, which supplies
// the active person's style. Components never pass style, and `params` cannot carry one.
import type { m } from '../paraglide/messages.js';
import { lookup } from './catalogue';
import { activeStyle, DEFAULT_STYLE, isStyle, type Style, type StyleReader } from './style.js';

type Catalogue = typeof m;
export type MessageId = keyof Catalogue;

/** The message's own inputs minus `style`, which the wrapper supplies. */
export type MessageParams<K extends MessageId> = Omit<NonNullable<Parameters<Catalogue[K]>[0]>, 'style'>;

type TArgs<K extends MessageId> = {} extends MessageParams<K> ? [params?: MessageParams<K>] : [params: MessageParams<K>];

export type T = <K extends MessageId>(id: K, ...args: TArgs<K>) => string;

/** Build a `t` over a style port. Only a known style ever reaches Paraglide: an unmatched one would render the message key (Task 0 finding). */
export function createT(source: StyleReader): T {
  return (id, ...args) => {
    const raw = source.get();
    const style: Style = isStyle(raw) ? raw : DEFAULT_STYLE;
    const params = (args[0] ?? {}) as Record<string, unknown>;
    // `style` goes last so a stray `style` key in params can never override the validated one.
    const message = lookup(id);
    return message({ ...params, style });
  };
}

export const t: T = createT(activeStyle);
