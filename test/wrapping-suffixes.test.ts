import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { androidSlot } from '../src/lib/platform/android/vault';
import { desktopSlot, WRAPPING_SUFFIXES } from '../src/lib/platform/desktop/vault';

// The wrapping slot names a profile's sealed image may hold (spec 14 §4 and §5) are listed four times: each shell's own allow-list and the page's for each. They must agree, or a
// page write that one side accepts is refused by the other only on a real device. The Rust and Kotlin lists are read from their source.
const source = (path: string): string => readFileSync(resolve(__dirname, '..', path), 'utf8');
const strings = (list: string): string[] => [...list.matchAll(/"([^"]+)"|'([^']+)'/g)].map(match => match[1] ?? match[2]!);
function listed(path: string, pattern: RegExp): string[] {
  const found = pattern.exec(source(path));
  if (!found) throw new Error('The suffix list was not found in ' + path);
  return strings(found[1]!);
}

describe('the wrapping slot suffixes', () => {
  const page = [...WRAPPING_SUFFIXES].sort();
  const lists = {
    'the desktop page': listed('src/lib/platform/desktop/vault.ts', /const SUFFIXES = new Set\(\[([^\]]*)\]\)/),
    'the Android page': listed('src/lib/platform/android/vault.ts', /const SUFFIXES = new Set\(\[([^\]]*)\]\)/),
    'the desktop shell': listed('src-tauri/src/vault.rs', /const SUFFIXES: \[&str; \d+\] = \[([^\]]*)\]/),
    'the Android shell': listed('android/app/src/main/java/org/fathom/trial/NativeVault.kt', /val suffixes = setOf\(([^)]*)\)/),
  };

  it('holds the stamp and the keystore\'s six', () => {
    expect(page).toHaveLength(7);
    expect(page).toContain('deviceSetupIncarnation');
  });

  for (const [name, list] of Object.entries(lists)) it(`${name} lists the same ones, each once`, () => {
    expect([...list].sort()).toEqual(page);
  });

  it('the Rust array is declared with that length', () => {
    expect(/const SUFFIXES: \[&str; (\d+)\]/.exec(source('src-tauri/src/vault.rs'))?.[1]).toBe(String(page.length));
  });

  it('both page checks take each of them and refuse any other', () => {
    const namespace = 'fathom-' + 'ab'.repeat(16);
    for (const suffix of page) {
      expect(desktopSlot(namespace, `${namespace}.${suffix}`)).toBe(`${namespace}.${suffix}`);
      expect(androidSlot(namespace, `${namespace}.${suffix}`)).toBe(`${namespace}.${suffix}`);
    }
    expect(() => desktopSlot(namespace, `${namespace}.other`)).toThrow(TypeError);
    expect(() => androidSlot(namespace, `${namespace}.other`)).toThrow(TypeError);
  });
});
