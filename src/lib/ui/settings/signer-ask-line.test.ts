import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// The button for work that waits on My Signet (spec 01 §2), as the server renderer draws it. Only a session that says so offers it.
const state = vi.hoisted(() => ({ needs: false as boolean | undefined }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return { sessionState: state.needs === undefined ? null : { signerNeedsTap: state.needs } }; },
  retryWork: vi.fn(),
} }));
const { default: SignerAskLine } = await import('./SignerAskLine.svelte');

describe('the button for waiting work', () => {
  it('shows when the session says the signer needs a tap', () => {
    state.needs = true;
    const html = render(SignerAskLine).body;
    expect(html).toContain('<button');
    expect(html).toContain('Open My Signet');
  });
  it.each([false, undefined])('shows nothing otherwise (%s)', (needs) => {
    state.needs = needs;
    expect(render(SignerAskLine).body).not.toContain('<button');
  });
});
