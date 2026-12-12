// Spec 13 §2-3: a person's style is one of three ids, per person, and synced in their `settings` fact.
// This file is the runtime port for "the active person's style": the app runtime (M2 Task 7) calls
// `activeStyle.set(...)` when a profile opens or the setting changes. Nothing here knows about facts or people.

/** The three style ids of spec 13 §2. A new style is a new id here plus its variants in the catalogue. */
export const STYLES = ['captain', 'journal', 'worklog'] as const;
export type Style = (typeof STYLES)[number];

/**
 * Used until the runtime sets a style, and whenever a stored value is not a known style.
 * Spec 13 names no neutral default: children start in `captain` and adults choose at first run (§3), both of
 * which the runtime sets explicitly. `journal` is the reflective middle voice and is the fallback only.
 */
export const DEFAULT_STYLE: Style = 'journal';

export function isStyle(value: unknown): value is Style {
  return typeof value === 'string' && (STYLES as readonly string[]).includes(value);
}

/** Anything that can say which style is active. `t()` accepts any such port, so tests can inject their own. */
export interface StyleReader {
  get(): unknown;
}

export interface StyleSource extends StyleReader {
  get(): Style;
  /** An unknown value (a style from a newer Fathom, or garbage) falls back to the default; it is never kept. */
  set(value: unknown): void;
  /** Svelte store contract: calls `run` now and on each change; returns the unsubscribe function. */
  subscribe(run: (style: Style) => void): () => void;
}

export function createStyleSource(initial?: unknown): StyleSource {
  let current: Style = isStyle(initial) ? initial : DEFAULT_STYLE;
  const listeners = new Set<(style: Style) => void>();
  return {
    get: () => current,
    set(value) {
      const next = isStyle(value) ? value : DEFAULT_STYLE;
      if (next === current) return;
      current = next;
      for (const run of [...listeners]) run(current);
    },
    subscribe(run) {
      listeners.add(run);
      run(current);
      return () => {
        listeners.delete(run);
      };
    },
  };
}

/** The app-wide source that `t()` reads. */
export const activeStyle: StyleSource = createStyleSource();
