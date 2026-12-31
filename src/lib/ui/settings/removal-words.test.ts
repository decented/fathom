import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Confirmation } from '../../app/confirm';
import { removalWords } from './removal-words';

// What the question before a child's profile is removed says (spec 15 §3): only what is true of that profile as it stands.
type Removal = Extract<Confirmation, { kind: 'remove-child-profile' }>;
const words = (over: Partial<Removal>) => removalWords({ kind: 'remove-child-profile', name: 'Sam', person: 'p', device: 'd', dropsUnconfirmedWork: false, ...over }).map((l) => l.id);

describe('the question before a child\'s profile is removed', () => {
  it('says how to keep the drafts only where saving them keeps them', () => {
    expect(words({ drafts: 1, keepDrafts: true })).toEqual(['family.confirm.removeBody', 'family.confirm.removeDrafts', 'family.confirm.removeDraftsKeep']);
    expect(words({ drafts: 1 })).toEqual(['family.confirm.removeBody', 'family.confirm.removeDrafts']);
    expect(words({ drafts: 1, unlisted: true })).toEqual(['family.confirm.removeUnlisted', 'family.confirm.removeDrafts']);
    expect(words({ drafts: 1, draftsSealed: true })).toEqual(['family.confirm.removeBody', 'family.confirm.removeDraftsSealed']);
  });
  it('says that cancelling does not put the profile back once the family has its removal', () => {
    expect(words({ drafts: 1, removed: true, lost: 2 })).toEqual(['family.confirm.removeAlready', 'family.confirm.removeLost', 'family.confirm.removeDrafts']);
  });
  it('says that work is dropped only with a count of it', () => {
    expect(words({ dropsUnconfirmedWork: true })).toEqual(['family.confirm.removeBodyDrop']);
    expect(words({ dropsUnconfirmedWork: true, lost: 3 })).toEqual(['family.confirm.removeBodyDrop', 'family.confirm.removeLost']);
  });
});

// Until another phone of the family has the new keys it writes under keys the removed device has (spec 04 §6): no question may promise more than that.
describe('what is said of what a removed device can still read', () => {
  const words = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>;
  it('is that the family\'s other devices have to have the new keys first', () => {
    const until = 'What is written on your family\'s other devices it can still read until each of them has the new keys.';
    expect(words['family.confirm.removeChildDeviceBody']).toMatch(/^It gets no new keys, and nothing saved on this device from now on\. /); expect(words['family.confirm.removeChildDeviceBody']).toContain(until);
    expect(words['devices.confirm.body']).toContain(`From then on it gets nothing saved on this device. ${until}`);
    expect(words['solo.devices.confirm.body']).toContain('From then on it gets nothing saved on this device. What is written on your other devices it can still read until each of them has the new keys.');
  });
  it('and nowhere that it reads or gets nothing at once', () => {
    for (const [id, said] of Object.entries(words)) expect(JSON.stringify(said), id).not.toMatch(/reads nothing|stops? sending it anything|stops? sharing new changes with/);
  });
});

// It stays stored (spec 02 §4), so no line may tell a person that it is lost or deleted.
describe('what is said of what a removed device wrote too late', () => {
  it('is that it is hidden', () => {
    const words = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>;
    for (const id of ['sync.panel.beyondCut', 'devices.hole.line', 'devices.confirm.hiddenAfter', 'devices.confirm.hiddenAll', 'solo.devices.confirm.hiddenAfter', 'solo.devices.confirm.hiddenAll', 'lock.rekey.cutsHole', 'restore.finishing.relaysWarning', 'restore.finishing.missingWarning', 'restore.finishing.laterWarning']) {
      expect(words[id], id).toMatch(/hidden|hides them/); expect(words[id], id).not.toMatch(/dropped|for good|deleted|\blost\b/);
    }
  });
  // A guardian can keep all that a child wrote by signing for it, and only before the removal: what is left out then nobody can bring back, and that is said (spec 02 §4 "Closed before it is cut").
  it('is that it is hidden for good where a child\'s device goes and what the child wrote can\'t be kept', () => {
    const words = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>;
    for (const id of ['family.confirm.removeChildDeviceHidden', 'family.confirm.cutBody', 'family.confirm.cutAll', 'family.confirm.anywayBody', 'devices.remove.writingRefused', 'devices.remove.writingStuck']) {
      expect(words[id], id).toMatch(/(hides|hidden) .*for your whole family, for good/); expect(words[id], id).not.toMatch(/dropped|deleted|\blost\b/); expect(words[id], id).toContain('{count}');
    }
    expect(words['family.confirm.removeChildDeviceBody']).not.toMatch(/hidden|hides|\{count\}/); // nothing of it is, mostly
    for (const id of ['lock.rekey.ownHidden', 'lock.rekey.ownUnread', 'lock.rekey.childUnread', 'lock.rekey.relaysWarning', 'devices.confirm.lost', 'devices.confirm.kidsUnread']) { expect(words[id], id).toMatch(/hidden|hides/); expect(words[id], id).toMatch(/for good/); expect(words[id], id).not.toMatch(/dropped|deleted|\blost\b/); }
  });
});
