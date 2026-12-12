import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// Review V-ui (6b41f1f, f55ff50): a refused add-guardian flow that keeps its progress stays refused until the person asks (03 §3), so the screen must offer
// that ask: the refusal and a Try again, not only "running" with Cancel. Drawn by the server renderer (the repository has no DOM test environment).
const state = vi.hoisted(() => ({ waiting: [] as { what: string; reason: string; detail?: string }[] }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return { session: null, sessionState: { scheduler: { waiting: state.waiting }, signerLink: 'nip46' }, profiles: [] }; },
  retryWork: vi.fn(),
} }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ value: null }) }));
vi.mock('./family-host.svelte', async () => {
  const waitingFor = (id: string) => state.waiting.find((w) => w.what === id);
  return { ADD_GUARDIAN_FLOW: 'add-guardian', familyHost: { guardianAdding: { name: 'Bea', linking: null }, guardianInvites: async () => [], cancelAddGuardian: async () => true, waitingFor } };
});
const { default: AddGuardian } = await import('./AddGuardian.svelte');

describe('adding a guardian that was refused', () => {
  it('shows the refusal with Try again beside Cancel', () => {
    state.waiting = [{ what: 'add-guardian', reason: 'signer-refused', detail: 'signer-refused' }];
    const html = render(AddGuardian, { props: { blocked: null } }).body;
    expect(html).toContain('Try again');
    expect(html).toContain('Cancel');
  });
  it('while it runs shows only that it is adding, with Cancel', () => {
    state.waiting = [];
    const html = render(AddGuardian, { props: { blocked: null } }).body;
    expect(html).toContain('Adding Bea.');
    expect(html).not.toContain('Try again');
  });
});
