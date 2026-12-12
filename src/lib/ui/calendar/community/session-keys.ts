import type { PcalKeyPort } from '../../../app/private-calendars';
import { shell } from '../../shell/shell.svelte';

/**
 * Private calendars' read keys through the open session (spec 09 B.8): sealed profile meta `pcal-follow:<follow id>`. The session is looked up at each call, never kept, so a
 * screen that builds a host does not depend on it, and a host outliving its profile's session reads nothing and writes nothing.
 */
export function sessionKeys(profileId: string): PcalKeyPort {
  const fathom = () => (shell.snap.profile?.id === profileId ? shell.snap.session?.fathom() : undefined);
  return {
    // No open session for this profile: the keys cannot be looked at, which is not the same as none held (B1-M1), so this throws rather than say "none".
    async read(id) { const open = fathom(); if (!open) throw new Error('private calendar keys: no open session'); return open.privateCalendarKeys(id); },
    async write(id, value) { return (await fathom()?.setPrivateCalendarKeys(id, value)) ?? false; },
  };
}
