import { readFileSync } from 'node:fs';
import * as nip19 from 'nostr-tools/nip19';
import { describe, expect, it } from 'vitest';
import { guardianErrors } from './guardian-errors';

describe('adding a guardian names the field that is wrong', () => {
  const npub = nip19.npubEncode('ab'.repeat(32));
  it('one or both, by the rule the app itself uses', () => {
    expect(guardianErrors({ guardian: npub, name: 'Bea' })).toEqual({ key: false, name: false });
    expect(guardianErrors({ guardian: ` ${npub} `, name: ' Bea ' })).toEqual({ key: false, name: false });
    expect(guardianErrors({ guardian: 'npub1nope', name: 'Bea' })).toEqual({ key: true, name: false });
    expect(guardianErrors({ guardian: npub, name: '  ' })).toEqual({ key: false, name: true });
    expect(guardianErrors({ guardian: '', name: '' })).toEqual({ key: true, name: true });
  });
  it('says so at the field (WCAG 3.3.1)', () => {
    const source = readFileSync(new URL('./AddGuardian.svelte', import.meta.url), 'utf8');
    for (const words of ["aria-invalid={errors.key ? 'true' : undefined}", "aria-invalid={errors.name ? 'true' : undefined}", "{t('family.guardian.errorKey')}", "{t('family.guardian.errorName')}"]) expect(source).toContain(words);
  });
});
