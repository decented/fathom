import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// M2: the screen's words when there is nothing to pair, as the server renderer draws them. Only a connected signer says Fathom is connected.
const state = vi.hoisted(() => ({ signer: 'connected' as string }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return { sessionState: { signer: state.signer, signerCleared: null, readOnly: false } }; },
} }));
const { default: SignerAgain } = await import('./SignerAgain.svelte');

describe('the pair screen with nothing to pair', () => {
  it('connected: says so', () => {
    state.signer = 'connected';
    expect(render(SignerAgain).body).toContain('Fathom is connected to Signet. There is nothing to do here.');
  });
  it.each(['none', 'unreachable'])('%s: does not claim a connection', (signer) => {
    state.signer = signer;
    const html = render(SignerAgain).body;
    expect(html).not.toContain('Fathom is connected');
    expect(html).toContain('There is nothing to do here.');
  });
});
