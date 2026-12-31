import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../t';

// A child who may not change the lock is shown what it is and who sets it, and none of the words meant for whoever sets one (spec 15 §4, §5).
// The repository has no DOM test environment: this is the server renderer's first draw, where no permission has been read yet.
const mocks = vi.hoisted(() => ({ role: 'child' as 'child' | 'guardian', lock: 'none' as 'none' | 'pin', required: false, others: [] as { id: string; role: string; familyId: string }[], unfinished: [] as { profileId: string }[] }));
vi.mock('../shell/shell.svelte', () => ({
  shell: { db: null, keyStore: () => null, keyWrapping: () => null, snap: {
    get profile() { return { id: 'p', role: mocks.role, lock: mocks.lock, lockRequired: mocks.required, familyId: 'f' }; },
    get profiles() { return [this.profile, ...mocks.others]; },
    get unfinished() { return mocks.unfinished; },
  } },
}));

import AppLock from './AppLock.svelte';

const draw = (role: 'child' | 'guardian', lock: 'none' | 'pin'): string => {
  Object.assign(mocks, { role, lock });
  return render(AppLock, { props: {} }).body.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/\s+/g, ' ').trim();
};

const GUARDIAN = { id: 'g', role: 'guardian', familyId: 'f' };
const OWN_PHONE = 'Fathom can\u2019t lock your profile on this device yet. Use the device\u2019s own screen lock to keep it private.'.replace(/\u2019/g, "'");

describe('a child’s app lock settings', () => {
  beforeEach(() => Object.assign(mocks, { others: [GUARDIAN], unfinished: [] }));
  it.each([
    ['no other profile', [], []],
    ['only another child\'s', [{ id: 'c', role: 'child', familyId: 'f' }], []],
    ['a guardian of another family', [{ ...GUARDIAN, familyId: 'other' }], []],
    ['a guardian whose set-up is not finished', [GUARDIAN], [{ profileId: 'g' }]],
  ])('with no lock and no guardian here (%s): says it can\'t be set here yet', (_what, others, unfinished) => {
    Object.assign(mocks, { others, unfinished });
    expect(draw('child', 'none')).toBe(`${t('lock.settingsTitle')} ${t('lock.state.none')} ${OWN_PHONE}`);
  });
  it('with no lock and a guardian here: the state, and who to ask', () => {
    expect(draw('child', 'none')).toBe(`${t('lock.settingsTitle')} ${t('lock.state.none')} A guardian sets the lock for your profile. Ask them if you would like one.`);
  });
  it('with a lock: the state, and that a guardian looks after it', () => {
    expect(draw('child', 'pin')).toBe(`${t('lock.settingsTitle')} ${t('lock.state.pin')} ${t('lock.childGuardianOnly')}`);
  });
  it('anyone who may set the lock is still told what it protects', () => {
    expect(draw('guardian', 'none')).toContain(t('lock.pinProtects'));
    expect(draw('guardian', 'none')).toContain(t('lock.noneNote'));
  });
  it('the short view is only for a child who may not change it, and the desktop note is for everyone (code check)', () => {
    const src = readFileSync(new URL('./AppLock.svelte', import.meta.url), 'utf8');
    expect(src).toContain('const guardianSets = $derived(child && !childMayChange);');
    expect(src).toMatch(/\{#if !guardianSets\}[^\n]*lock\.pinProtects[^\n]*\{\/if\}\n\s*\{#if import\.meta\.env\.VITE_FATHOM_TARGET === 'desktop'\}/);
  });
});
