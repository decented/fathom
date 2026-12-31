import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf } from '../../../../test/fixtures/views';
import type { AfterRemoval as Left } from '../../app/after-removal';
import AfterRemoval from './AfterRemoval.svelte';

// What the Devices screen says under a removed device (04 §6). Who has caught up is judged in after-removal.test.ts.
const mocks = vi.hoisted(() => ({ left: null as unknown, role: 'guardian' as 'guardian' | 'adult' }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { profile: { role: mocks.role } }; } } }));
vi.mock('../../app/after-removal', () => ({ afterRemoval: () => mocks.left }));

const s = scenario(); s.standardFamily(); const snapshot = snapshotOf(s), { mumPhone, dadPhone, samPhone } = s.fx.devices;
const lines = (left: Partial<Left>, o: { unsigned?: boolean; here?: boolean; finish?: 'here' | 'elsewhere' | null; signet?: boolean; mine?: string[]; busy?: boolean } = {}): string => {
  mocks.left = { behind: [], quiet: [], unknown: [], added: [], others: 2, ...left };
  return render(AfterRemoval, { props: { snapshot, device: samPhone.pubkey, me: mumPhone.pubkey, unsigned: false, here: true, finish: null, signet: true, busy: o.busy ?? false, ...o, mayRemove: (device: string) => o.mine?.includes(device) === true, remove: () => {} } }).body.replace(/<!--.*?-->/g, '');
};
const text = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('under a removed device', () => {
  it('names each device that hasn\'t caught up, says where it can\'t tell, and only then that every device has', () => {
    expect(text(lines({ behind: [dadPhone.pubkey] }))).toMatch(/^Dad’s .+ hasn’t caught up yet\.$/);
    expect(text(lines({ quiet: [dadPhone.pubkey] }))).toMatch(/^Dad’s .+ hasn’t written anything since, so Fathom can’t tell yet\.$/);
    expect(text(lines({ unknown: [dadPhone.pubkey] }))).toMatch(/^Fathom can’t tell here whether Dad’s .+ has caught up\.$/);
    expect(text(lines({}))).toBe('As far as Fathom can tell here, every device of the family has caught up.');
    expect(text(lines({ others: 0 }))).toBe('');
    mocks.role = 'adult'; expect(text(lines({}))).toBe('Every one of your devices has caught up.'); mocks.role = 'guardian';
  });
  it('while the signature is missing it says how to finish, and claims nothing of the others', () => {
    expect(text(lines({ behind: [dadPhone.pubkey] }, { unsigned: true }))).toMatch(/^Not finished: disconnect .+ in My Signet, then sign here\.$/);
    expect(text(lines({}, { unsigned: true, signet: false }))).toBe('');
  });
  it('where another device made the removal, or an earlier version did, it says that the signature is missing and where it can be finished, and still who has caught up', () => {
    const missing = 'This removal isn’t signed in My Signet, so a device of the family may not know of it yet.', o = { unsigned: true, here: false };
    for (const signet of [true, false]) {
      expect(text(lines({}, { ...o, signet, finish: 'here' }))).toBe(`${missing} You can finish it here.`);
      expect(text(lines({}, { ...o, signet, finish: 'elsewhere' }))).toBe(`${missing} If you made it on another of your devices, open Fathom there to finish it.`);
      expect(text(lines({}, { ...o, signet, finish: null }))).toBe(missing);
    }
    expect(text(lines({ behind: [dadPhone.pubkey] }, { ...o, finish: 'here' }))).toMatch(/You can finish it here\. Dad’s .+ hasn’t caught up yet\.$/);
    mocks.role = 'adult'; expect(text(lines({}, o))).toContain('so one of your devices may not know of it yet'); mocks.role = 'guardian';
    // The page takes a removal as signed only when the identity's own is there, whichever device made it.
    expect(readFileSync('src/lib/ui/settings/DevicesSection.svelte', 'utf8')).toMatch(/unsigned=\{live\.value\.ledger\.identityCuts\(d\.device, person\.pubkey\)\.length === 0\} here=\{unfinished\.includes\(d\.device\)\}/);
  });
  it('names what the removed device had brought in, with "Remove it too" where this person can', () => {
    const own = lines({ added: [dadPhone.pubkey] }, { mine: [dadPhone.pubkey] });
    expect(text(own)).toMatch(/Dad’s .+ was added or listed by the device you removed\. If you don’t know it, remove it too\. Remove it too$/); expect(own).toMatch(/<button type="button" class="danger[^"]*"[^>]*>Remove it too<\/button>/);
    expect(lines({ added: [dadPhone.pubkey] }, { mine: [dadPhone.pubkey], busy: true })).toMatch(/<button[^>]* disabled/);
    const others = lines({ added: [dadPhone.pubkey] }); expect(others).not.toContain('<button'); expect(text(others)).toContain('Ask Dad whether they know it');
  });
});
