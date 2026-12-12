import { HEX64 } from '../bytes';
import type { OpenFiniteFactReceiveOptions } from './finite-receive-types';

/** Capture each allowed own field once, owning a nested IDs vector before the next getter. */
export function captureFiniteFactOptions(input: unknown): OpenFiniteFactReceiveOptions {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('invalid finite options');
  const keys = Object.keys(input);
  if (keys.length > 7 || keys.some(key => !['relayIndex', 'limit', 'since', 'until', 'ids', 'signal', 'repair'].includes(key))) throw Error('invalid finite options');
  const owned: Record<string, unknown> = {};
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (key === 'ids') {
      const ids = captureRequestedFactIds(value);
      if (ids !== undefined) owned.ids = ids;
    } else owned[key] = value;
  }
  return owned as OpenFiniteFactReceiveOptions;
}

/** Owned operational refinement, bounded before deduplication; never invoke a caller iterator. */
export function captureRequestedFactIds(input: unknown, rejectDuplicates = false): readonly string[] | undefined {
  if (input === undefined) return undefined;
  try {
    if (!Array.isArray(input)) throw Error();
    const length = input.length;
    if (!Number.isSafeInteger(length) || length < 1 || length > 256) throw Error();
    const ids = new Set<string>();
    for (let index = 0; index < length; index++) {
      if (!Object.hasOwn(input, index)) throw Error();
      const id: unknown = input[index];
      if (typeof id !== 'string' || id.length !== 64 || !HEX64.test(id) || rejectDuplicates && ids.has(id)) throw Error();
      ids.add(id);
    }
    return Object.freeze([...ids].sort());
  } catch { throw Error('invalid requested fact IDs'); }
}
