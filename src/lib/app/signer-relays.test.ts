import { afterEach, describe, expect, it, vi } from 'vitest';
import shipped from './signer-relays.json';

// The signer relays the code reads (spec 01 §2, 14 §10): the shipped list unless the build pinned its own (vite.config.ts), as a private deployment's build does.
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('SIGNER_RELAYS', () => {
  it('is the shipped list when the build pinned nothing, and the shipped list is at least two relays', async () => {
    const { SIGNER_RELAYS } = await import('./signer-relays');
    expect(SIGNER_RELAYS).toEqual(shipped);
    expect(SIGNER_RELAYS.length).toBeGreaterThanOrEqual(2);
  });

  it('is the list the build pinned', async () => {
    vi.stubEnv('FATHOM_SIGNER_RELAYS_PINNED', JSON.stringify(['wss://relay.private-one.example']));
    const { SIGNER_RELAYS } = await import('./signer-relays');
    expect(SIGNER_RELAYS).toEqual(['wss://relay.private-one.example']);
  });

  it('is not changed by a variable that is only the build setting, which the build resolves first', async () => {
    vi.stubEnv('VITE_FATHOM_SIGNER_RELAYS', 'wss://relay.private-one.example');
    const { SIGNER_RELAYS } = await import('./signer-relays');
    expect(SIGNER_RELAYS).toEqual(shipped);
  });
});
