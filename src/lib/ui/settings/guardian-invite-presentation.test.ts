import { describe, expect, it } from 'vitest';
import { decodeGuardianInvite, encodeGuardianInvite, guardianInviteLink, type GuardianInvite } from '../../app/guardian-invite-link';
import { guardianInvitePresentation } from './guardian-invite-presentation';

const invite: GuardianInvite = { relays: ['wss://relay.example.invalid'], familyId: 'ab'.repeat(16), managing: 'cd'.repeat(32), code: 'ef'.repeat(16), anchor: '12'.repeat(32), first: '34'.repeat(32) };

describe('invitation text on each target (01 section 6, 14 sections 4 and 5)', () => {
  it.each(['android', 'desktop'] as const)('%s shares an origin-independent code with the complete trust anchor', (target) => {
    const shown = guardianInvitePresentation(invite, target, target === 'android' ? 'https://localhost' : 'fathom://localhost');
    expect(shown.kind).toBe('code');
    expect(shown.value).toMatch(/^fathom-guardian-invite:/);
    expect(decodeGuardianInvite(shown.value)).toEqual(invite);
    expect(shown.value).not.toContain('localhost');
  });
  it('the web keeps its own shareable route and the same anchor/code', () => {
    const shown = guardianInvitePresentation(invite, 'web', 'https://family.example.invalid');
    expect(shown).toEqual({ kind: 'link', value: guardianInviteLink('https://family.example.invalid', invite) });
    expect(decodeGuardianInvite(shown.value)).toEqual(invite);
  });
});


it.each(['web', 'android', 'desktop'] as const)('%s preserves all eight canonical wire fields without deriving the anchor from its origin', (target) => {
  const origin = target === 'web' ? 'https://family.example.invalid' : target === 'android' ? 'https://localhost' : 'fathom://localhost';
  const shown = guardianInvitePresentation(invite, target, origin);
  const decoded = decodeGuardianInvite(shown.value);
  expect(decoded).toEqual(invite);
  expect(decoded!.anchor).toBe(invite.anchor); expect(decoded!.first).toBe(invite.first);
  expect(decoded!.anchor).not.toBe(decoded!.managing);
  const canonical = encodeGuardianInvite(invite);
  const payload = canonical.slice(canonical.indexOf(':') + 1).replace(/-/g, '+').replace(/_/g, '/');
  const wire: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(payload), value => value.charCodeAt(0))));
  expect(wire).toEqual({ type: 'fathom-guardian-invite', v: 1, relays: invite.relays, family: invite.familyId,
    managing: invite.managing, code: invite.code, anchor: invite.anchor, first: invite.first });
  expect(Object.keys(wire as object)).toHaveLength(8);
  if (target === 'web') {
    const link = new URL(shown.value);
    expect(link.origin).toBe(origin); expect(link.pathname).toBe('/setup/invited'); expect(link.hash).toBe('#' + canonical);
  } else {
    expect(shown.value).toBe(canonical);
    expect(guardianInvitePresentation(invite, target, 'https://unrelated.example.invalid').value).toBe(shown.value);
  }
});

it.each(['anchor', 'first'] as const)('a raw invitation missing %s stays refused by the existing decoder', (missing) => {
  const canonical = encodeGuardianInvite(invite), prefix = 'fathom-guardian-invite:';
  const payload = canonical.slice(prefix.length).replace(/-/g, '+').replace(/_/g, '/');
  const wire = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), value => value.charCodeAt(0)))) as Record<string, unknown>;
  delete wire[missing];
  const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(wire)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  expect(decodeGuardianInvite(prefix + encoded)).toBeNull();
});
