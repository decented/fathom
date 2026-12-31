import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProfileRow } from '../../app/profiles';

// What Settings and the profile picker say about the children's profiles on this device: one a given-up add left (spec 01 §5), a new profile
// that was declined, and a child another device added meanwhile. As the server renderer draws it (the repository has no DOM test environment); the screens and their parts are the real ones.
const at = vi.hoisted(() => ({ snap: {} as Record<string, unknown>, live: null as unknown, host: {} as Record<string, unknown> }));
vi.mock('../shell/shell.svelte', () => ({ shell: { db: null, device: null, finishingRestore: false, retryWork: () => undefined, get snap() { return at.snap; } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return at.live; } }) }));
vi.mock('./family-host.svelte', () => ({ addChildId: 'add-child', removeId: (id: string) => `remove-child:${id}`, makeId: (id: string) => `child-profile:${id}`, get familyHost() { return at.host; } }));
vi.mock('../setup/RemovedNotice.svelte', async () => ({ default: (await import('./FlowStatus.svelte')).default }));
import AddChildToDevice from './AddChildToDevice.svelte';
import FamilySection from './FamilySection.svelte';
import ProfilesList from './ProfilesList.svelte';
import ProfilePicker from '../profile/ProfilePicker.svelte';
import { npubShort } from '../../views';

const SAM = 'a5'.repeat(32), ALEX = 'a1'.repeat(32), BEA = 'b1'.repeat(32), FAMILY = 'f0'.repeat(16);
const row = (over: Partial<ProfileRow>): ProfileRow => ({ id: '11'.repeat(16), person: SAM, device: 'd1'.repeat(32), role: 'child', name: 'Sam', colour: 'blue', lock: 'none', setup: null, familyId: FAMILY, anchor: ALEX, ...over }) as ProfileRow;
const alex = row({ id: '22'.repeat(16), person: ALEX, device: 'd2'.repeat(32), role: 'guardian', name: 'Alex', lock: 'pin' });
const bea = row({ id: '33'.repeat(16), person: BEA, device: 'd3'.repeat(32), role: 'guardian', name: 'Bea', lock: 'pin', anchor: BEA });
const current = row({}), left = row({ id: '44'.repeat(16), device: 'd4'.repeat(32), unlisted: true });
const members = { sam: { pubkey: SAM, name: 'Sam', colour: 'blue', birth: '2016-04', links: [] }, alex: { pubkey: ALEX, name: 'Alex', colour: 'teal' }, bea: { pubkey: BEA, name: 'Bea', colour: 'green' } };

/** The family with Sam in it or not, and whether it knows his current profile's device. */
function family(o: { me?: ProfileRow; sam?: boolean; profiles: ProfileRow[]; listed?: readonly string[] }): void {
  const record = { managing: ALEX, handoverTo: null, version: 3, familyId: FAMILY, storage: { mode: 1 }, guardians: [members.alex, members.bea], children: o.sam === false ? [] : [members.sam], vaults: [], devices: { [SAM]: o.listed ?? [current.device] } };
  const me = o.me ?? alex;
  at.live = { records: [record], ledger: { record, devices: new Map() }, model: { items: new Map(), devices: new Map() } };
  at.snap = { profile: me, profiles: [alex, bea, ...o.profiles], unfinished: [], rekeys: [], people: o.sam === false ? [] : [{ ...members.sam, role: 'child' }], sessionState: null, session: null };
}
beforeEach(() => {
  at.host = { adding: null, making: null, removing: [], again: [], notMade: [], addedElsewhere: [], childUri: null, codeHidden: false, codeFor: 'child', waitingFor: () => undefined, childKey: () => ({ status: false, options: false }) };
});
const text = (screen: unknown): string => render(screen as never, { props: {} }).body.replace(/<!--.*?-->/gs, '').replace(/&#39;/g, "'").replace(/<\/(li|p|button|h\d|section)>/g, '\n').replace(/<[^>]*>/g, ' ').replace(/[ \t]+/g, ' ');
const adding = { state: 'keyed', name: 'Ada', linksSkipped: false, profile: true, profileId: '55'.repeat(16), vault: '66'.repeat(16) };
const HERE = 'Sam has a profile on this device.', LEFT = "The family doesn't have this profile of Sam's.", REMOVE = "Remove Sam's profile from this device";
const count = (body: string, words: string): number => body.split(words).length - 1;

describe('Family, and a profile a given-up add left', () => {
  it.each([null, adding])('is listed as what it is, with Remove, also while another add is under way, and is never the child\'s own', (under) => {
    at.host['adding'] = under;
    family({ profiles: [left], listed: [] });
    const alone = text(FamilySection);
    expect(alone).toContain(LEFT); expect(alone).not.toContain(HERE); expect(count(alone, REMOVE)).toBe(1);
    family({ profiles: [left], listed: [], sam: false });
    expect(text(FamilySection)).toContain(LEFT);
    family({ profiles: [current, left] });
    const both = text(FamilySection);
    expect(both).toContain(LEFT); expect(both).toContain(HERE); expect(count(both, REMOVE)).toBe(2);
  });
  it('is told the same way to a guardian whose family was anchored by someone else', () => {
    family({ me: bea, profiles: [left], listed: [] });
    const body = text(FamilySection);
    expect(body).toContain(LEFT); expect(body).not.toContain(HERE); expect(count(body, REMOVE)).toBe(1);
  });
  it('a child the record has lost, with no mark on the profile, is shown with what to do first and no Remove that would wait for ever', () => {
    family({ profiles: [current], listed: [], sam: false });
    const body = text(FamilySection);
    expect(body).toContain('The family no longer lists Sam.'); expect(body).toContain('Add Sam to the family again first, here or on another device.'); expect(count(body, REMOVE)).toBe(0);
    family({ profiles: [current] });
    expect(text(FamilySection)).not.toContain('no longer lists');
  });
  it('one the family has come to know is the child\'s own, mark or not', () => {
    family({ profiles: [{ ...left, device: current.device }] });
    const body = text(FamilySection);
    expect(body).toContain(HERE); expect(body).not.toContain(LEFT);
  });
});

describe('a child with two profiles of their own here, and profiles that aren\'t theirs (15 §3)', () => {
  const second = row({ id: '66'.repeat(16), device: 'd6'.repeat(32) }), elsewhere = 'fa'.repeat(16);
  it('Family lists each with its device, and a Remove for each that says which', () => {
    family({ profiles: [current, second], listed: [current.device, second.device] });
    const body = text(FamilySection);
    expect(count(body, 'Sam has more than one profile on this device.')).toBe(2); expect(body).not.toContain(HERE);
    for (const p of [current, second]) expect(count(body, `Remove Sam's profile A device (${npubShort(p.device)})`)).toBe(1);
  });
  it('the list of profiles says beside "set up again" that the other one stays', () => {
    at.host['childKey'] = () => ({ status: false, options: true });
    family({ profiles: [current, second], listed: [current.device, second.device] });
    expect(count(text(ProfilesList), 'Sam has another profile on this device. It stays as it is.')).toBe(2);
    family({ profiles: [current, left] });
    expect(count(text(ProfilesList), 'Sam has another profile on this device.')).toBe(1); // beside the one the family doesn't have
    family({ profiles: [current] });
    expect(text(ProfilesList)).not.toContain('Sam has another profile');
  });
  it.each([['another family\'s', { familyId: elsewhere, unlisted: true }], ['an adult\'s', { role: 'adult' as const }]])('%s profile of the same person does not stand in the way, and is not said to be missing from this family', (_whose, over) => {
    family({ profiles: [{ ...second, ...over }], listed: [] });
    expect(text(AddChildToDevice)).toContain('Add Sam to this device');
    const body = text(FamilySection);
    expect(body).not.toContain(HERE); expect(body).toContain('Add Sam to this device'); expect(count(body, REMOVE)).toBe(0);
    expect(text(ProfilesList)).not.toContain("The family doesn't have this profile.");
  });
});

describe('the profile picker and the list of profiles, and a profile a given-up add left', () => {
  const NOTE = "The family doesn't have this profile.";
  it('the picker tells it apart from the child\'s current one, in the button and beside it', () => {
    family({ profiles: [current, left] });
    const body = text(ProfilePicker);
    expect(count(body, NOTE)).toBe(1); expect(count(body, 'Not in the family')).toBe(1); expect(count(body, "Sam's Fathom has their own day")).toBe(1);
    expect(body.split('\n').filter((line) => /^\s*Sam/.test(line) && line.includes('Not in the family'))).toHaveLength(1);
  });
  it('the picker leaves the label off once a guardian\'s profile has seen that the family has it after all', () => {
    family({ profiles: [{ ...left, inFamily: true }] });
    const body = text(ProfilePicker);
    expect(body).not.toContain(NOTE); expect(body).not.toContain('Not in the family');
  });
  it('the picker says nothing of the kind of an ordinary profile', () => {
    family({ profiles: [current] });
    const body = text(ProfilePicker);
    expect(body).not.toContain(NOTE); expect(body).not.toContain('Not in the family');
  });
  it.each(['guardian', 'child'])('This device says it too, to a %s', (who) => {
    family({ me: who === 'guardian' ? alex : left, profiles: [current, left] });
    expect(count(text(ProfilesList), NOTE)).toBe(1);
  });
});

describe('a new profile that was declined after the old one was deleted (spec 15 §3)', () => {
  it.each([['Family', FamilySection], ['This device', AddChildToDevice]])('%s says that the old one is gone, and offers to add the child', (_where, screen) => {
    family({ profiles: [], listed: [] });
    expect(text(screen)).not.toContain("Sam's old profile");
    at.host['notMade'] = [{ child: SAM, name: 'Sam', said: 'family.setUpAgain.declined' }];
    const body = text(screen);
    expect(body).toContain('no new one was made'); expect(body).toContain('Add Sam to this device');
    // One already begun is kept, and it is told from the first case.
    at.host['notMade'] = [{ child: SAM, name: 'Sam', said: 'family.setUpAgain.declinedKept' }];
    expect(text(screen)).toContain("Sam's old profile is gone from this device. The new one was already begun"); expect(text(screen)).not.toContain('no new one was made');
  });
});

describe('a child another device added while this one was adding them (spec 01 §5 step 3)', () => {
  it('Family says so, and that nothing is lost', () => {
    family({ profiles: [], listed: [] });
    expect(text(FamilySection)).not.toContain('another device');
    at.host['addedElsewhere'] = ['Sam'];
    expect(text(FamilySection)).toContain('Sam was added to the family on another device');
  });
});
