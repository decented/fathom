import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { StorageView } from '../../views/storage';

// The storage form as the server renderer draws it (the repository has no DOM test environment): which controls the managing guardian gets in each state.
const host = vi.hoisted(() => ({ storage: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: { editsHeld: false, snap: { sessionState: null }, retryWork: () => undefined } }));
vi.mock('./family-host.svelte', () => ({
  familyHost: {
    get storage() { return host.storage; },
    waitingFor: () => undefined,
    changeStorage: () => Promise.resolve({ ok: true, changed: true }),
    cancelStorageChange: () => Promise.resolve(true),
  },
}));

const { default: StorageForm } = await import('./StorageForm.svelte');

const view = (patch: Partial<StorageView>): StorageView => ({ recordId: 'r', mode: 1, managing: true, canManage: true, heldBy: null, changesAvailable: true, relays: [], media: [], publicMediaConsent: 'unknown', ...patch });
const html = (storage: StorageView): string => render(StorageForm, { props: { storage } }).body;

describe('StorageForm', () => {
  it('offers to turn sync on from mode 1, and nothing else', () => {
    host.storage = null;
    const out = html(view({}));
    expect(out).toContain('Turn on sync');
    expect(out).not.toContain('Switch to this device only');
    expect(out).not.toContain('<textarea');
  });

  it('offers to change the servers or go back to this device only from mode 2', () => {
    host.storage = null;
    const out = html(view({ mode: 2 }));
    expect(out).toContain('Change servers');
    expect(out).toContain('Switch to this device only');
  });

  it('says a mode it cannot change', () => {
    host.storage = null;
    const out = html(view({ mode: 3 }));
    expect(out).toContain('cannot change');
    expect(out).not.toContain('Turn on sync');
  });

  it('shows a change under way, with cancel only before the signer has been asked', () => {
    host.storage = { v: 1, mode: 2, relays: [], media: [], base: null, previous: null, record: null };
    expect(html(view({}))).toContain('Changing storage');
    expect(html(view({}))).toContain('Cancel');
    host.storage = { v: 1, mode: 2, relays: [], media: [], base: null, previous: null, record: { createdAt: 1, content: '{}', version: 2, wire: null } };
    expect(html(view({}))).not.toContain('Cancel');
    host.storage = null;
  });
});
