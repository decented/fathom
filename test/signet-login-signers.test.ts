import { describe, expect, it } from 'vitest';
import * as root from 'signet-login';
import * as signers from '../node_modules/signet-login/dist/signers.js';

// vite.config.ts points the `signet-login` import at dist/signers.js. The app loads it with a dynamic import and calls three functions, so a package update that dropped or renamed one there would show only at run time.
describe('signet-login dist/signers.js, which the bundles use in place of the root entry', () => {
  it.each(['createBunkerSigner', 'buildNostrConnectUri', 'createBunkerSignerFromNostrConnect'] as const)('exports %s, and it is the root entry\'s own', (name) => {
    expect(typeof signers[name]).toBe('function');
    expect(signers[name]).toBe(root[name]);
  });
});
