import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Review R8-11: `canRemoveSetup` opens the profile's store. A lookup that fails must still offer Remove (a corrupt set-up's only way out; the core `removeSetup`
// still decides) and must not leave an unhandled rejection. The repository has no DOM test environment, so this reads the lookup from the source.
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('a failed "can Remove?" lookup offers Remove', () => {
  it.each([
    ['./UnfinishedSetups.svelte', /shell\.canRemoveSetup\(id\)\.then\(\s*\(ok\) => \{\s*if \(live\) removable = \{ \.\.\.removable, \[id\]: ok \};?\s*\},\s*\(\) => \{\s*if \(live\) removable = \{ \.\.\.removable, \[id\]: true \};?\s*\},?\s*\)/],
    ['./RestoreStep.svelte', /shell\.canRemoveSetup\(id\)\.then\(\s*\(ok\) => \{[^}]*\},\s*\(\) => \{\s*if \(live\) removable = true;?\s*\},?\s*\)/],
  ])('%s', (file, shape) => expect(read(file)).toMatch(shape));
});
