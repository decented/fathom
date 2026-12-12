import { describe, expect, it } from 'vitest';
import { bootProblemOf } from './boot';

// M2 final review F2: why the app could not start, from the error the browser gave.
const dom = (name: string): Error => Object.assign(new Error(name), { name });

describe('bootProblemOf', () => {
  it.each([
    ['VersionError', 'version'],
    ['QuotaExceededError', 'storage'],
    ['SecurityError', 'blocked'],
    ['InvalidStateError', 'blocked'],
    ['UnknownError', 'blocked'],
    ['SomethingElse', 'unknown'],
  ])('%s is %s', (name, problem) => {
    expect(bootProblemOf(dom(name))).toBe(problem);
  });

  it('reads a browser with no IndexedDB (a TypeError on the missing global) as blocked, and anything unnamed as unknown', () => {
    expect(bootProblemOf(new TypeError("Cannot read properties of undefined (reading 'open')"))).toBe('blocked');
    expect(bootProblemOf('boom')).toBe('unknown');
    expect(bootProblemOf(null)).toBe('unknown');
  });
});
