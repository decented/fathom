import { basename, dirname } from 'node:path';
import { expect, it } from 'vitest';
import { makeFixture } from '../e2e/fixtures/exports';

// An export for the browser build's fake person with one blob damaged under its name (spec 05 §9): the smoke can't make one in the app, because the writer now leaves such a blob out.
it('makes the file', async () => {
  const out = process.env['FATHOM_DAMAGED_OUT'];
  if (!out) throw new Error('FATHOM_DAMAGED_OUT names the file to make');
  const made = await makeFixture(dirname(out), basename(out), { facts: 2, damagedBlob: true });
  expect(made.bytes).toBeGreaterThan(0);
});
