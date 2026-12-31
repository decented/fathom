import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Waiting } from '../../app/scheduler';
import { childKeyView } from './child-keys';
import { t } from '../t';

// Spec 15 §3 "A child profile whose key the guardian doesn't hold": which children Settings offers "Set up {name}'s profile again" for.

const w = (o: Partial<Waiting>): Waiting => ({ what: 'child-batch', reason: 'key-lost', since: 1, ...o });
const none = { unkept: [], unopened: [], removing: [], waiting: [] };

describe('a child profile this guardian cannot open', () => {
  it('a child whose key is held and opens has neither', () => {
    expect(childKeyView('sam', none)).toEqual({ status: false, options: false });
    expect(childKeyView('sam', { ...none, waiting: [w({ profile: 'ada' }), w({ profile: 'sam', reason: 'signer-asleep' })] })).toEqual({ status: false, options: false });
  });
  it('is offered the options when no key is kept, when the child pass could not open it, and when a reset could not', () => {
    for (const v of [{ ...none, unkept: ['sam'] }, { ...none, waiting: [w({ profile: 'sam' })] }, { ...none, unopened: ['sam'] }]) expect(childKeyView('sam', v)).toEqual({ status: false, options: true });
  });
  it('is offered the options when what is making the profile was refused because it will not open', () => {
    expect(childKeyView('sam', { ...none, waiting: [w({ what: 'child-profile:sam', reason: 'signer-refused', detail: 'child-no-device-key' })] }).options).toBe(true);
    const add = w({ what: 'add-child', reason: 'signer-refused', detail: 'child-key-lost' });
    expect(childKeyView('sam', { ...none, adding: 'sam', waiting: [add] }).options).toBe(true);
    expect(childKeyView('sam', { ...none, adding: 'ada', waiting: [add] }).options).toBe(false);
  });
  it('a removal under way shows only how it goes', () => {
    expect(childKeyView('sam', { ...none, unkept: ['sam'], removing: ['sam'] })).toEqual({ status: true, options: false });
    expect(childKeyView('sam', { ...none, removing: ['sam'], waiting: [w({ what: 'remove-child:sam', reason: 'signer-refused', detail: 'unconfirmed-work' })] })).toEqual({ status: true, options: false });
  });
  it.each(['child-key-lost', 'child-no-device-key', 'child-link-gone'])('a removal refused because the profile will not open, or its link went after the yes (%s), shows why and the options: it is not a dead end', (detail) => {
    expect(childKeyView('sam', { ...none, removing: ['sam'], waiting: [w({ what: 'remove-child:sam', reason: 'signer-refused', detail })] })).toEqual({ status: true, options: true });
  });
});

describe('Settings, This device (code check: ProfilesList)', () => {
  const screen = readFileSync(new URL('./ProfilesList.svelte', import.meta.url), 'utf8');
  it('draws what childKeyView says', () => {
    expect(screen).toContain('familyHost.childKey(p.id)');
    expect(screen).not.toContain('familyHost.unkept.includes');
  });
  it('a reset that throws says so instead of nothing, and a lost key says what to do', () => {
    const reset = screen.slice(screen.indexOf('async function reset('), screen.indexOf('</script>'));
    expect(reset).toMatch(/catch \{\s*return 'family\.reset\.generic';/);
    expect(screen).toContain("'key-lost': 'family.unkept.lost'");
    expect(t('family.unkept.lost')).toContain('Set the profile up again');
    // One that had to wait too long for another tab says to try again (spec 15 §4).
    expect(screen).toContain("busy: 'lock.form.busy'");
    expect(t('lock.form.busy')).toContain('Try again');
  });
});
