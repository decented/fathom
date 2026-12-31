import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../../core';
import type { ProfileSession } from '../../app/runtime';

// Settings, Sync, what is said of the family's media servers (spec 05 §1), as the server renderer draws it.
const at = vi.hoisted(() => ({ finishing: false }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get finishingRestore() { return at.finishing; }, snap: { profile: { role: 'guardian' } } } }));
import MediaConsentControls from './MediaConsentControls.svelte';

const said = (state: 'record' | 'unknown', finishing: boolean): string => {
  at.finishing = finishing;
  const props = { session: { mediaConsentState: () => state } as unknown as ProfileSession, snapshot: { ledger: { record: { storage: { mode: 2 } } }, records: [] } as unknown as Snapshot };
  return render(MediaConsentControls, { props }).body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
};

describe('the media servers in Settings, Sync', () => {
  it('are not said to be unnamed while a restore is being finished: a session answers "unknown" then, whatever the record says', () => {
    expect(said('unknown', false)).toContain('The family has not named any media servers');
    expect(said('unknown', true)).toBe('');
    expect(said('record', false)).not.toBe('');
  });
});
