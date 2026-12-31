import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Ending a share moves a thing back, but the old version is only erased about a week later (spec 05 §7), so a device added in that time may still be given it.
// Each sentence about ending a share says so.
const messages = JSON.parse(readFileSync(new URL('../../../../messages/en-GB.json', import.meta.url), 'utf8')) as Record<string, string | [{ match: Record<string, string> }]>;
const said = (id: string): string[] => {
  const m = messages[id]!;
  return typeof m === 'string' ? [m] : Object.values(m[0].match);
};

describe('what is said about ending a share', () => {
  it.each(['entry.shareHelp', 'solo.projectSharingHelp', 'solo.sharedProjectBody', 'wording.ended'])('%s says a device added soon after may still be given it', (id) => {
    for (const text of said(id)) expect(text).toMatch(/and (one|a device) added (in the following week or so|before then) may still get one\.$/);
  });
});
