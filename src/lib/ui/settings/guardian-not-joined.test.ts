import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Family, beside a guardian the record names who has not joined (spec 01 §6, 15 §5): that they haven't, how far an invitation goes, and a way to invite them again. As the server renderer draws it
// (the repository has no DOM test environment).
const at = vi.hoisted(() => ({ snap: {} as Record<string, unknown>, live: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: { db: null, device: null, finishingRestore: false, get snap() { return at.snap; } } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return at.live; } }) }));
vi.mock('./family-host.svelte', () => ({ familyHost: { adding: null, notMade: [], addedElsewhere: [], removing: [], guardianAdding: null, guardianInvites: async () => [], waitingFor: () => undefined } }));
import FamilySection from './FamilySection.svelte';

const ALEX = 'a1'.repeat(32), BEA = 'b1'.repeat(32), CY = 'c1'.repeat(32), FAMILY = 'f0'.repeat(16);
/** Alex manages; Bea has joined, Cy has not. `me`: whose profile looks. */
function family(me: string, joined: readonly string[] = [ALEX, BEA]): void {
  const guardians = [{ pubkey: ALEX, name: 'Alex', colour: 'teal' }, { pubkey: BEA, name: 'Bea', colour: 'green' }, { pubkey: CY, name: 'Cy', colour: 'blue' }];
  const record = { managing: ALEX, handoverTo: null, version: 3, familyId: FAMILY, storage: { mode: 2, relays: [] }, guardians, children: [], vaults: joined.map((pubkey) => ({ pubkey })), devices: {} };
  at.live = { records: [record], ledger: { record, devices: new Map() }, model: { items: new Map(), devices: new Map() } };
  at.snap = { profile: { id: '11'.repeat(16), person: me, role: 'guardian', familyId: FAMILY }, profiles: [], unfinished: [], rekeys: [], people: guardians, sessionState: null, session: null };
}
beforeEach(() => family(ALEX));
/** What stands in each person's row, by name. */
const rows = (): Record<string, string> => Object.fromEntries(render(FamilySection).body.replace(/<!--.*?-->/gs, '').split('<li').slice(1).map((li) => li.split('</li>')[0]!.replace(/^[^>]*>/, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim())
  .map((row) => [/\b(Alex|Bea|Cy)\b/.exec(row)?.[0] ?? '', row]));

describe('a guardian who has not joined, in Family', () => {
  it('is said to the managing guardian beside their name, with a way to invite them again, and of nobody else', () => {
    const { Alex, Bea, Cy } = rows();
    expect(Cy).toContain('Cy hasn’t joined yet. An invitation lasts 7 days and only works while you have the device you made it on.');
    expect(Cy).toContain('they choose “Remove this set-up” there');
    expect(Cy).toContain('Invite Cy again');
    for (const row of [Alex, Bea]) { expect(row).not.toContain('joined yet'); expect(row).not.toContain('Invite '); }
  });
  it('is gone once their vault is listed, and never offered to a guardian who does not manage', () => {
    family(ALEX, [ALEX, BEA, CY]);
    expect(rows()['Cy']).not.toContain('joined yet');
    family(BEA);
    expect(rows()['Cy']).toBeDefined();
    expect(rows()['Cy']).not.toContain('Invite ');
  });
});
