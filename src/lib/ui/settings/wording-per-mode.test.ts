import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageEndpointView, StorageView } from '../../views/storage';
import type { SyncPanel } from '../../views/sync';

// Spec 14 §10 and 16 §27, "Wording per mode": About and the storage screens say, per mode, what leaves the device, and name the signer relays and the
// family's servers. No screen says "stays on this device" in mode 2. The real screens are rendered here with only their data sources stood in for;
// the signer relays come from the build's own list (stood in by a private list, so a literal in the wording would show), and the family's servers
// from the storage view, which reads the signed family record.

const PRIVATE_SIGNER_RELAYS = ['wss://signer-one.example', 'wss://signer-two.example:8443'];
const mocks = vi.hoisted(() => ({ view: null as unknown, panelMode: 1 as 1 | 2 | 3, role: 'guardian' as 'guardian' | 'child' | 'adult', roles: ['guardian'] as ('guardian' | 'child' | 'adult')[], left: [] as { address: string; until: number }[], ai: false, snap: null as unknown }));

vi.mock('../../app/signer-relays', () => ({ SIGNER_RELAYS: ['wss://signer-one.example', 'wss://signer-two.example:8443'] }));
vi.mock('../shell/shell.svelte', () => ({
  shell: { editsHeld: false, db: null, storagePersisted: async () => true, snap: { profile: { id: 'p', person: 'person', device: 'device', get role() { return mocks.role; } }, session: null, sessionState: null, get profiles() { return mocks.roles.map((role, i) => ({ id: 'q' + i, role })); } } },
}));
vi.mock('./local-state.svelte', () => ({
  localSettingsState: () => ({ get snapshot() { return mocks.view === null ? null : { ledger: { ownApart: new Set(), devices: new Map(), record: { storage: { mode: mocks.panelMode }, devices: {} } }, records: [] }; }, status: { kind: 'closed' }, get leftRelays() { return mocks.left; }, refresh: () => undefined }),
}));
vi.mock('./ai-configured', () => ({ aiConfigured: () => mocks.ai }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ get value() { return mocks.snap; } }) }));
vi.mock('./family-host.svelte', () => ({ familyHost: { waitingFor: () => null } }));
vi.mock('../plan/clock.svelte', () => ({ liveClock: () => ({ value: { nowSec: 0, tz: 'UTC' } }) }));
vi.mock('../../views', async (original) => ({
  ...(await original<typeof import('../../views')>()),
  storageView: () => mocks.view,
  syncPanel: () => ({ storageMode: mocks.panelMode, parked: [], refused: [], unconfirmed: 0, nextBatch: null, conflicts: [] } satisfies SyncPanel),
}));

import { itemKey } from '../../core';
import AboutSection from './AboutSection.svelte';
import { SOURCE_REPO } from './about';
import { communityFollows } from './community-follows.svelte';
import ConfirmChange from './ConfirmChange.svelte';
import StorageSection from './StorageSection.svelte';
import SyncSection from './SyncSection.svelte';

const FAMILY_RELAYS = ['wss://relay-a.example', 'wss://relay-b.example'];
const FAMILY_MEDIA = ['https://media-a.example'];
const STAYS = /\bstays? on this device\b/i;
const GENERIC_FAREWELL_END = 'It may do so each time Fathom opens, for up to 30 days after the change, or sooner once the family record changes again.';

const endpoint = (role: StorageEndpointView['role'], address: string): StorageEndpointView => ({ role, id: address, address, aliases: [address], problem: null, connection: 'not-running' });
function setMode(mode: 1 | 2 | 3, media: readonly string[] = FAMILY_MEDIA): void {
  mocks.panelMode = mode;
  mocks.view = {
    recordId: 'r', mode, managing: true, canManage: true, heldBy: null, changesAvailable: false, publicMediaConsent: 'unknown',
    relays: mode === 1 ? [] : FAMILY_RELAYS.map((a) => endpoint('relay', a)),
    media: mode === 1 ? [] : media.map((a) => endpoint('media', a)),
  } satisfies StorageView;
}
const flat = (body: string): string => body.replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const SCREENS = { About: AboutSection, 'Settings, Storage': StorageSection, 'Sync panel': SyncSection } as const;
const text = (name: keyof typeof SCREENS): string => flat(render(SCREENS[name], { props: {} }).body);

it('two sentences in one paragraph have a space between them, with media servers named', () => {
  setMode(2);
  const html = render(StorageSection, { props: {} }).body.replace(/<!--[\s\S]*?-->/g, '');
  const words = html.replace(/<[^>]*>/g, '').replace(/&#39;|&#x27;/g, "'");
  expect(words).toContain('A media server also sees');
  expect(words).not.toMatch(/\.A media server also sees/);
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s names who is contacted, per mode', (name) => {
  it('mode 1: names the signer relays from the build, says everything else stays, and the 30 days after leaving mode 2', () => {
    setMode(1);
    const out = text(name);
    for (const relay of PRIVATE_SIGNER_RELAYS) expect(out).toContain(relay);
    expect(out).not.toContain('relay.primal.net');
    expect(out).toContain('stay on this device');
    expect(out).toMatch(/30 days/);
    expect(out).not.toMatch(/The only network traffic/);
  });

  it('mode 1: says that what a family sent while it used relays stays where it was sent, so "everything stays" is not the whole truth', () => {
    setMode(1);
    expect(text(name)).toMatch(/what was already sent to them stays where it was sent/);
  });

  it('mode 1: the farewell says what ends the contact as the code does it: each opening, for up to 30 days after the change, or sooner once the family record changes again (not "until taken")', () => {
    setMode(1);
    const out = text(name);
    expect(out).toContain(GENERIC_FAREWELL_END);
    expect(out).not.toMatch(/has taken it|once each of those relays has answered|once they have it/);
  });

  it('mode 2: names the signer relays, the family relays and the media servers, and never says it stays on this device', () => {
    setMode(2);
    const out = text(name);
    for (const address of [...PRIVATE_SIGNER_RELAYS, ...FAMILY_RELAYS, ...FAMILY_MEDIA]) expect(out).toContain(address);
    expect(out).toMatch(/cannot read/);
    expect(out).not.toMatch(STAYS);
    expect(out).not.toMatch(/on this device only/i);
  });

  it('mode 2: lists what the servers see (spec 05 §10): sizes and timing, device keys, the code grouping devices, who a message is addressed to, internet address, origin, that it is Fathom', () => {
    setMode(2);
    const out = text(name);
    expect(out).toMatch(/how much is stored and when/);
    expect(out).toMatch(/the keys of the devices that sent it/);
    expect(out).toMatch(/a code that groups your family's devices together/);
    expect(out).toMatch(/the key of each person a private message is addressed to/);
    expect(out).toMatch(/each device's internet address/);
    expect(out).toMatch(/the address of the app or website the request came from/);
    expect(out).toMatch(/that it came from Fathom/);
    expect(out).toMatch(/A media server also sees which device sent or asked for each photo or recording, and when/);
    expect(out).not.toMatch(/once they have it/);
  });

  it('mode 2 with no media servers: says photos and recordings are not sent, and names the relays', () => {
    setMode(2, []);
    const out = text(name);
    for (const address of [...PRIVATE_SIGNER_RELAYS, ...FAMILY_RELAYS]) expect(out).toContain(address);
    expect(out).toMatch(/No media servers are (chosen|configured)/);
    expect(out).not.toMatch(STAYS);
    // The copies go to relays only, so no sentence sends photos or recordings anywhere, and no media server sees anything.
    expect(out).not.toMatch(/Those relays and media servers|relays and media servers your family chose/);
    expect(out).not.toMatch(/its media servers/);
    expect(out).not.toMatch(/A media server also sees/);
    expect(out).toMatch(/a code that groups your family's devices together/);
  });

  it('mode 3 (not available yet): still names the signer relays and makes no claim that it stays on this device', () => {
    setMode(3);
    const out = text(name);
    for (const relay of PRIVATE_SIGNER_RELAYS) expect(out).toContain(relay);
    expect(out).not.toMatch(STAYS);
  });
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s on a device that only children use', (name) => {
  // A child never holds a signer connection (spec 15 §3; runtime.ts opens no signer socket for the child role), so where no adult or guardian profile is on the
  // device nothing about signing messages is true. Where one is, their opens sign from this device and the signer relays are named (the next describe).
  const asChild = (mode: 1 | 2, others: ('guardian' | 'child')[] = []): string => {
    mocks.role = 'child'; mocks.roles = ['child', ...others]; setMode(mode);
    try { return text(name); } finally { mocks.role = 'guardian'; mocks.roles = ['guardian']; }
  };

  it('mode 1: names no signer relay and does not say it sends signing messages, and says everything stays on this device', () => {
    const out = asChild(1);
    for (const relay of PRIVATE_SIGNER_RELAYS) expect(out).not.toContain(relay);
    expect(out).not.toMatch(/To sign you in|signer|asks it to sign/i);
    expect(out).toMatch(/\bstay on this device\b/);
    expect(out).not.toMatch(/Apart from those signing messages/);
  });
  it('a child alone on the device sees no signer relay in a second child\'s company either', () => {
    const out = asChild(1, ['child']);
    for (const relay of PRIVATE_SIGNER_RELAYS) expect(out).not.toContain(relay);
  });
  it('mode 2: names no signer relay but still names the family servers', () => {
    const out = asChild(2);
    for (const relay of PRIVATE_SIGNER_RELAYS) expect(out).not.toContain(relay);
    expect(out).not.toMatch(/To sign you in|signer/i);
    for (const address of [...FAMILY_RELAYS, ...FAMILY_MEDIA]) expect(out).toContain(address);
  });
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s on a child\'s profile on an adult\'s device', (name) => {
  // The adult's or guardian's opens sign from this device, so the signer relays and the signing messages are named even while a child's profile is open.
  it.each([1, 2] as const)('mode %i: names the signer relays and says what signing sends', (mode) => {
    mocks.role = 'child'; mocks.roles = ['child', 'guardian']; setMode(mode);
    try {
      const out = text(name);
      for (const relay of PRIVATE_SIGNER_RELAYS) expect(out).toContain(relay);
      expect(out).toMatch(/the signer of an adult or guardian, to sign them in and each time they open Fathom on this device/);
      expect(out).not.toMatch(/To sign you in|your signer/);
    } finally { mocks.role = 'guardian'; mocks.roles = ['guardian']; }
  });
});

describe('Settings, Storage in mode 2 (spec 05 §1: the signed family record is the media confirmation)', () => {
  it('does not say uploads need a separate approval; with media servers it says the family confirmed them', () => {
    setMode(2);
    const out = text('Settings, Storage');
    expect(out).not.toMatch(/separate approval/);
    expect(out).toContain("Photos and recordings are sent to the family's media servers, as long as every one of their addresses is usable. The family confirmed this when it chose them, and it applies on every device.");
  });
  it('with no media servers it says nothing of an approval or of uploads being allowed', () => {
    setMode(2, []);
    const out = text('Settings, Storage');
    expect(out).not.toMatch(/separate approval|confirmed this/);
  });
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s: the mode-1 sentence is true with and without an AI connection (14 §10)', (name) => {
  // "Stays on this device" is plain only while no AI connection can be used; with one, the same sentence carries the exception. The state is the profile's own (an adult's or guardian's connection, or for a child
  // one a guardian assigned), and `where.ai` stays shown in both states because it is worded as a condition.
  const EXCEPT = /except what you choose to send to the AI service/;
  const COMMUNITY = [{ id: 'f1', title: 'Swim club', relays: ['wss://community-one.example'] }];
  const render1 = (o: { role: 'guardian' | 'child' | 'adult'; roles?: ('guardian' | 'child' | 'adult')[]; ai: boolean; follows?: boolean }): string => {
    mocks.role = o.role; mocks.roles = o.roles ?? [o.role]; mocks.ai = o.ai; setMode(1);
    if (o.follows) communityFollows.set('p', COMMUNITY);
    try { return text(name); } finally { mocks.role = 'guardian'; mocks.roles = ['guardian']; mocks.ai = false; communityFollows.clear(); }
  };
  it('a guardian: plain without a connection, with the exception and a pointer to the AI paragraph with one', () => {
    const none = render1({ role: 'guardian', ai: false });
    expect(none).toContain("Apart from those signing messages, everything you write, your photos and your family's data stay on this device.");
    expect(none).not.toMatch(EXCEPT);
    const some = render1({ role: 'guardian', ai: true });
    expect(some).toContain("stay on this device, except what you choose to send to the AI service described below.");
    expect(some).toContain('If a guardian sets up an AI service');
    expect(some).not.toContain("your family's data stay on this device.");
  });
  it('a solo adult: the solo words, plain and with the exception', () => {
    expect(render1({ role: 'adult', ai: false })).toContain('Fathom keeps what you write, your photos and your other data on this device.');
    const some = render1({ role: 'adult', ai: true });
    expect(some).toContain('Fathom keeps what you write, your photos and your other data on this device, except what you choose to send to the AI service described below.');
    expect(some).toContain('If you set up an AI service');
  });
  it('a followed community calendar: both exceptions in one sentence, for a family and for a solo adult', () => {
    expect(render1({ role: 'guardian', ai: false, follows: true })).not.toMatch(EXCEPT);
    expect(render1({ role: 'guardian', ai: true, follows: true })).toContain('community calendar requests described below, everything you write, your photos and your family\'s data stay on this device, except what you choose to send to the AI service described below.');
    expect(render1({ role: 'adult', ai: true, follows: true })).toContain('community calendar requests described below, Fathom keeps what you write, your photos and your other data on this device, except what you choose to send to the AI service described below.');
  });
  it('a child on a device only children use: names the guardian who set it up, and signing messages are not mentioned', () => {
    const none = render1({ role: 'child', ai: false });
    expect(none).toContain("Everything you write, your photos and your family's data stay on this device.");
    expect(none).not.toMatch(EXCEPT);
    const some = render1({ role: 'child', ai: true });
    expect(some).toContain("Everything you write, your photos and your family's data stay on this device, except what you choose to send to the AI service a guardian set up for you, described below.");
    expect(some).toContain('If a guardian has set up an AI service for you');
    expect(some).not.toMatch(/signing messages/);
  });
  it('a child on an adult\'s device: keeps the signing exception and adds the guardian one', () => {
    expect(render1({ role: 'child', roles: ['child', 'guardian'], ai: false })).toContain("Apart from those signing messages, everything you write, your photos and your family's data stay on this device.");
    expect(render1({ role: 'child', roles: ['child', 'guardian'], ai: true })).toContain("Apart from those signing messages, everything you write, your photos and your family's data stay on this device, except what you choose to send to the AI service a guardian set up for you, described below.");
  });
  it('mode 2 never carries the exception (nothing there says it stays on this device)', () => {
    mocks.ai = true; setMode(2);
    try { expect(text(name)).not.toMatch(EXCEPT); } finally { mocks.ai = false; }
  });
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s: a solo adult\'s AI and page paragraphs use the solo words, with no "family"', (name) => {
  it('names the app\'s address as the person\'s own, and the AI paragraph names the time zone, test and model-list contacts', () => {
    mocks.role = 'adult'; mocks.roles = ['adult']; setMode(1);
    try {
      const out = text(name);
      expect(out).toContain('(for a copy you host yourself, your own web address)');
      expect(out).toContain('also asks the service for its list of models before each use');
      expect(out).toContain("the request also carries this device's time zone");
      const paragraphs = out.slice(out.indexOf('If you set up an AI service'));
      expect(paragraphs).not.toMatch(/famil/i);
    } finally { mocks.role = 'guardian'; mocks.roles = ['guardian']; }
  });
});

describe('About: the licences (spec 14 §10 notices)', () => {
  it('links the full notices and licence text, and lists no package of its own before the build\'s record is read', () => {
    setMode(1);
    const out = text('About');
    expect(out).toContain('Read the full licence texts and notices');
    expect(out).not.toMatch(/@capacitor|nostr-tools|signet-login/);
  });
});

describe('About before the family record is known', () => {
  it('still names the signer relays and says nothing about where the family data lives', () => {
    mocks.view = null;
    const out = text('About');
    for (const relay of PRIVATE_SIGNER_RELAYS) expect(out).toContain(relay);
    expect(out).not.toMatch(STAYS);
    expect(out).not.toMatch(/relay-a\.example/);
  });
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s where community calendars are followed (spec 09 §13, 14 §10)', (name) => {
  // A followed calendar's link names relays that are asked for its public events, only while its switch is on or it is shared with children (C.3; a solo adult has no children to share with, so says "switch is on"). Every sentence that says what stays on the device
  // must still be true, and the relays are named in every mode. A child's profile follows none, so says nothing of them.
  const COMMUNITY = [{ id: 'f1', title: 'Swim club', relays: ['wss://community-one.example', 'wss://community-two.example:8443'] }];
  const ASKED = "Fathom asks the relays below for the public events of the community calendars you follow, only while a calendar's switch is on or it is shared with children.";
  const withFollows = (mode: 1 | 2 | 3, role: 'guardian' | 'child' = 'guardian', follows: { id: string; title: string; relays: string[]; type?: 'public' | 'private' }[] = COMMUNITY): string => {
    communityFollows.set('p', follows); mocks.role = role; mocks.roles = [role, 'guardian']; setMode(mode);
    try { return text(name); } finally { communityFollows.clear(); mocks.role = 'guardian'; mocks.roles = ['guardian']; }
  };

  it.each([1, 2, 3] as const)('mode %i: names each community and the relays its link names, says when they are asked and what they can see, and sends nothing about the family', (mode) => {
    const out = withFollows(mode);
    expect(out).toContain(ASKED);
    expect(out).toContain('Swim club');
    for (const relay of ['wss://community-one.example', 'wss://community-two.example:8443']) expect(out).toContain(relay);
    expect(out).toMatch(/Those relays can see this device's internet address and which calendar was asked for\. Nothing about you or your family is sent\./);
    expect(out).not.toMatch(/\b(read|reads|saw|seen)\b by/i);
  });

  it.each([1, 2, 3] as const)('mode %i: a shared calendar followed by code says the reader sentence (spec 09 B.9) and names the relays its code names', (mode) => {
    const out = withFollows(mode, 'guardian', [{ id: 'f2', title: 'Swimming', relays: ['wss://shared-one.example'], type: 'private' as const }]);
    expect(out).toContain("Fathom contacts the relays a shared calendar's code names, while that calendar is shown or it is shared with children.");
    expect(out).toContain('Swimming');
    expect(out).toContain('wss://shared-one.example');
    expect(out).not.toContain(ASKED);
  });

  it('mode 1: the sentence that says what stays on the device now names the community requests too, and is the only one that does', () => {
    const out = withFollows(1);
    expect(out).toContain('Apart from those signing messages and the community calendar requests described below, everything you write, your photos and your family\'s data stay on this device.');
    expect(out).not.toContain('Apart from those signing messages, everything you write');
  });

  it('mode 2: still says what is sent to the family\'s relays, and never that anything stays on this device', () => {
    const out = withFollows(2);
    expect(out).not.toMatch(STAYS);
    for (const address of [...FAMILY_RELAYS, ...FAMILY_MEDIA]) expect(out).toContain(address);
  });

  it('a solo adult is told the same, with the solo words for what stays on the device', () => {
    communityFollows.set('p', COMMUNITY); mocks.role = 'adult'; mocks.roles = ['adult']; setMode(1);
    try {
      const solo = text(name);
      expect(solo).toContain(ASKED.replace(' or it is shared with children', ''));
      expect(solo).toContain('Nothing about you is sent.');
      expect(solo).toContain('Apart from those signing messages and the community calendar requests described below, Fathom keeps what you write, your photos and your other data on this device.');
    } finally { communityFollows.clear(); mocks.role = 'guardian'; mocks.roles = ['guardian']; }
  });

  it('a solo adult following a shared calendar by code is told "while that calendar is shown" alone: there are no children to share with (C.3, X-10)', () => {
    communityFollows.set('p', [{ id: 'f2', title: 'Swimming', relays: ['wss://shared-one.example'], type: 'private' as const }]); mocks.role = 'adult'; mocks.roles = ['adult']; setMode(1);
    try {
      const solo = text(name);
      expect(solo).toContain("Fathom contacts the relays a shared calendar's code names, while that calendar is shown.");
      expect(solo).not.toContain('shared with children');
    } finally { communityFollows.clear(); mocks.role = 'guardian'; mocks.roles = ['guardian']; }
  });

  it('with no calendar followed it says nothing about communities', () => {
    const out = withFollows(1, 'guardian', []);
    expect(out).not.toMatch(/communit/i);
    expect(out).toContain('Apart from those signing messages, everything you write');
  });

  it('a child\'s profile on a device whose adult follows calendars is told nothing of them', () => {
    const out = withFollows(1, 'child');
    expect(out).not.toMatch(/communit|Swim club/i);
  });

  it('another profile\'s follows are never shown', () => {
    communityFollows.set('someone-else', COMMUNITY); setMode(1);
    try { expect(text(name)).not.toMatch(/Swim club|communit/i); } finally { communityFollows.clear(); }
  });
});

// Spec 09 B.9, 14 §10: an organiser (mode 2) with a calendar shared by code is told that its events go, encrypted, to the family's relays for people with the code, and which relays each calendar names.
describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s: a calendar this profile shares by code', (name) => {
  const SK = 'a1'.repeat(32), PUB = 'b2'.repeat(32), READ = 'c3'.repeat(32);
  const FAMILY_LINE = "Events in a shared calendar are sent, encrypted, to your family's relays for people with the code.";
  const SOLO_LINE = 'Events in a shared calendar are sent, encrypted, to your relays for people with the code.';
  type Held = { item: string; calendar: string; name: string; state: string; relays: string[] };
  const snapshotOf = (shares: readonly Held[], owner = 'person') => ({
    model: { items: new Map<string, unknown>([
      ...shares.map((s) => [itemKey(owner, s.item, 'cal.share'), { vaultOwner: owner, type: 'cal.share', result: { state: { item: s.item, tombstoned: false, fields: { calendar: s.calendar, sk: SK, keys: { '1': READ }, n: 1, relays: s.relays, state: s.state, publisher: PUB } } } }] as const),
      ...shares.map((s) => [itemKey(owner, s.calendar, 'cal.calendar'), { vaultOwner: owner, type: 'cal.calendar', result: { state: { item: s.calendar, tombstoned: false, fields: { name: s.name } } } }] as const),
    ]) },
    ledger: { facts: new Map(), devices: new Map() },
  });
  const share = (over: Partial<Held> = {}): Held => ({ item: 'i1', calendar: 'c1'.repeat(16), name: 'Swimming', state: 'on', relays: ['wss://relay-a.example'], ...over });
  const shown = (shares: readonly Held[], mode: 1 | 2 | 3 = 2, role: 'guardian' | 'child' | 'adult' = 'guardian', owner = 'person'): string => {
    mocks.snap = snapshotOf(shares, owner); mocks.role = role; mocks.roles = [role]; setMode(mode);
    try { return text(name); } finally { mocks.snap = null; mocks.role = 'guardian'; mocks.roles = ['guardian']; }
  };

  it('mode 2, a share that is on: says the events are sent encrypted to the family\'s relays for people with the code, and lists the calendar with the relays its code names', () => {
    const out = shown([share({ relays: ['wss://relay-a.example', 'wss://relay-b.example'] })]);
    expect(out).toContain(FAMILY_LINE);
    expect(out).toContain('Swimming');
    // The family's own relays are listed on these screens already, so the calendar's list is the extra occurrence.
    const baseline = shown([]), count = (body: string, needle: string): number => body.split(needle).length - 1;
    for (const relay of ['wss://relay-a.example', 'wss://relay-b.example']) expect(count(out, relay)).toBe(count(baseline, relay) + 1);
  });
  it('mode 2, a solo adult: says "your relays"', () => {
    const out = shown([share()], 2, 'adult');
    expect(out).toContain(SOLO_LINE);
    expect(out).not.toContain(FAMILY_LINE);
  });
  it('lists each shared calendar with its own relays, and an unnamed one as "Shared calendar"', () => {
    const out = shown([share(), share({ item: 'i2', calendar: 'c2'.repeat(16), name: '', relays: ['wss://relay-b.example'] })]);
    expect(out.split(FAMILY_LINE).length).toBe(2);
    expect(out).toContain('Swimming');
    expect(out).toContain('Shared calendar');
  });
  it.each(['paused', 'stopped', 'compromised'])('a share that is %s: says nothing of it', (state) => {
    const out = shown([share({ state })]);
    expect(out).not.toContain('Events in a shared calendar');
    expect(out).not.toContain('Swimming');
  });
  it('no share: says nothing of it', () => {
    expect(shown([])).not.toContain('Events in a shared calendar');
  });
  it('mode 1: says nothing of it, even for a share that is on', () => {
    expect(shown([share()], 1)).not.toContain('Events in a shared calendar');
  });
  it('a child\'s profile: says nothing of it', () => {
    expect(shown([share()], 2, 'child')).not.toContain('Events in a shared calendar');
  });
  it('another person\'s shares are not listed', () => {
    expect(shown([share()], 2, 'guardian', 'someone-else')).not.toContain('Events in a shared calendar');
  });
});

describe('the media warning (spec 05 §1)', () => {
  const WARNING = "Photos and recordings are stored encrypted on servers you choose. Only your family's devices can open them. The servers can see their size, when they were added, and which device and internet address sent or fetched them, and may delete them.";
  const confirm = (mode: 1 | 2, from: 1 | 2, media: string[]): string =>
    flat(render(ConfirmChange, { props: { request: { kind: 'storage-mode', from, mode, relays: FAMILY_RELAYS, media }, onanswer: () => undefined } }).body);

  it('names the device and internet address the servers see', () => {
    expect(confirm(2, 1, FAMILY_MEDIA)).toContain(WARNING);
  });
  it('with no media servers, photos and recordings are not said to stay on this device', () => {
    const out = confirm(2, 1, []);
    expect(out).toContain('No media servers are chosen');
    expect(out).not.toMatch(STAYS);
  });
  it('switching to this device only says the relays it leaves are still contacted, at each opening for up to 30 days after the change, or sooner once the family record changes again', () => {
    const out = confirm(1, 2, []);
    expect(out).toMatch(/30 days/);
    expect(out).toContain(GENERIC_FAREWELL_END);
    expect(out).not.toMatch(/has taken it|once each of those relays has answered|once they have it/);
  });
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s names the relays a switch to this device only left (position gap 1)', (name) => {
  const UNTIL_ONE = Date.UTC(2026, 11, 20, 12), UNTIL_TWO = Date.UTC(2026, 11, 21, 12);
  const day = (sec: number): string => new Date(sec * 1000).toLocaleDateString('en-GB', { dateStyle: 'medium' });
  const NAMED = 'Fathom here may still contact these relays to tell them about the change. It may do so each time Fathom opens, until the date beside each, or sooner once the family record changes again:';
  const withLeft = (left: { address: string; until: number }[], mode: 1 | 2 = 1): string => {
    mocks.left = left; setMode(mode);
    try { return text(name); } finally { mocks.left = []; }
  };

  it('mode 1 on the switching profile: names each relay with the date its contact ends, and drops the unnamed paragraph', () => {
    const out = withLeft([{ address: 'wss://left-one.example', until: UNTIL_ONE }, { address: 'wss://left-two.example', until: UNTIL_TWO }]);
    expect(out).toContain(NAMED);
    expect(out).toContain(`wss://left-one.example until ${day(UNTIL_ONE)}`);
    expect(out).toContain(`wss://left-two.example until ${day(UNTIL_TWO)}`);
    expect(out).not.toContain('may still contact the relays it left');
    expect(out).not.toMatch(/has taken it/);
  });

  it('mode 1 with nothing owed: names no relay and keeps the conditional sentence, which is still true there', () => {
    const out = withLeft([]);
    expect(out).not.toContain(NAMED);
    expect(out).not.toMatch(/left-one\.example/);
    expect(out).toContain('the device that made the change may still contact the relays it left');
  });

  it('mode 2: names no left relay (the family\'s own relays are listed instead)', () => {
    const out = withLeft([{ address: 'wss://left-one.example', until: UNTIL_ONE }], 2);
    expect(out).not.toContain('left-one.example');
    expect(out).not.toContain(NAMED);
  });

  it('a hostile address is shown escaped, like every other server address', () => {
    const out = withLeft([{ address: 'wss://x.example\u202e', until: UNTIL_ONE }]);
    expect(out).toContain('wss://x.example\\u202e');
  });
});

describe.each(Object.keys(SCREENS) as (keyof typeof SCREENS)[])('%s on the same-phone link (position gap 2)', (name) => {
  const LINE = /"Open with Signet" opens a link to mysignet\.app that holds a one-time pairing request/;
  afterEach(() => { vi.unstubAllEnvs(); mocks.role = 'guardian'; mocks.roles = ['guardian']; });

  it.each(['web', 'desktop', ''])('the %s build says nothing of it', (target) => {
    vi.stubEnv('VITE_FATHOM_TARGET', target);
    setMode(1);
    const out = text(name);
    expect(out).not.toMatch(/mysignet/i);
    expect(out).not.toContain('Open with Signet');
  });

  it('the Android build says what the link carries and who receives it, in both modes that sign', () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android');
    for (const mode of [1, 2] as const) {
      setMode(mode);
      const out = text(name);
      expect(out).toMatch(LINE);
      expect(out).toContain('If Android passes the link to My Signet, nothing is sent to the website. If it does not, the link opens in a browser, and the mysignet.app website receives that request and sees your phone\'s internet address.');
    }
  });

  it('the Android build says it only where something signs on the device (not where every profile is a child\'s)', () => {
    vi.stubEnv('VITE_FATHOM_TARGET', 'android');
    mocks.role = 'child'; mocks.roles = ['child'];
    setMode(1);
    expect(text(name)).not.toMatch(/mysignet/i);
  });
});

describe('the web catalogue never carries the Android-only line', () => {
  const web = readFileSync('messages/en-GB.json', 'utf8');
  const android = JSON.parse(readFileSync('messages/android/en-GB.json', 'utf8')) as Record<string, string>;
  it('has no mention of mysignet.app and no where.signetLink', () => {
    expect(web).not.toMatch(/mysignet\.app/i);
    expect(JSON.parse(web)['where.signetLink']).toBeUndefined();
  });
  it('the Android catalogue holds it', () => {
    expect(android['where.signetLink']).toMatch(/mysignet\.app/);
  });
  it('WhereDataGoes gates it on the pinned Android target, like OpenWithSignet', () => {
    const source = readFileSync('src/lib/ui/settings/WhereDataGoes.svelte', 'utf8');
    expect(source).toMatch(/import\.meta\.env\.VITE_FATHOM_TARGET === 'android'\}<TrialNotice kind="signetLink" role=\{shell\.snap\.profile\?\.role\} \/>/);
  });
});

describe('every message the storage screens can show (the catalogue, not only what the cases above reach)', () => {
  const catalogue = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, string>;
  const files = ['AboutSection', 'StorageSection', 'SyncSection', 'QueueSummary', 'StorageTargets', 'StorageForm', 'ConfirmChange', 'MediaConsentControls', 'SyncNetwork', 'WhereDataGoes'];
  // Every quoted id the files name, including ones chosen by a condition (`t(cond ? 'a' : 'b')`), that is a message in the catalogue.
  const keys = new Set(files.flatMap((f) => [...readFileSync(`src/lib/ui/settings/${f}.svelte`, 'utf8').matchAll(/'([\w.]+)'/g)].map((m) => m[1] as string)).filter((k) => typeof catalogue[k] === 'string'));

  it('the weekly Today export reminder (mode 1) does not say "on this device only" to a family that used relays', () => {
    expect(catalogue['today.exportBody']).not.toMatch(/on this device only/i);
    expect(catalogue['today.exportBody']).toMatch(/what was already sent to them stays where it was sent/);
  });
  it('describes the monthly reminder without claiming sync is running or that the data is only on this device', () => {
    expect(catalogue['today.exportSynced']).toMatch(/encrypted file/);
    expect(catalogue['today.exportSynced']).not.toMatch(/this device|relays|sync/i);
    expect(catalogue['backup.reminderHelpMonthly']).toMatch(/once a month/);
  });
  it('the oversize line names who can add a relay: a second guardian has no Storage section (spec 15 §5)', () => {
    expect(catalogue['sync.panel.tooLarge']).toMatch(/managing guardian/);
  });
  it('finds the keys it is meant to check', () => {
    expect(keys.has('where.mode2')).toBe(true);
    expect(keys.has('storage.confirm.mediaWarning')).toBe(true);
    expect(keys.has('sync.panel.tooLarge')).toBe(true);
  });
  it('none says a family\'s data stays on this device, except those shown in mode 1 alone (a child\'s device, a followed community calendar, and each with an AI connection, which carries the exception)', () => {
    const says = [...keys].filter((k) => typeof catalogue[k] === 'string' && STAYS.test(catalogue[k]));
    expect([...says].sort()).toEqual(['where.mode1', 'where.mode1.ai', 'where.mode1.child', 'where.mode1.child.ai', 'where.mode1.communities', 'where.mode1.communities.ai', 'where.mode1.signedChild.ai']);
  });
});

// Review 1.2: the source link in About must not take the app's own page away. The desktop shell lets the page go only to its own origin and hands a new-window request to the system browser
// (src-tauri/src/main.rs `new_window`, which needs no plugin permission of the page), so the link opens a new window and sends no referrer.
describe('About: the link to the source', () => {
  it('opens in a new window, without opener or referrer', () => {
    setMode(1);
    const anchors = [...render(AboutSection, { props: {} }).body.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]).filter((a) => a.includes(`href="${SOURCE_REPO}"`));
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatch(/\btarget="_blank"/);
    expect(anchors[0]).toMatch(/\brel="noopener noreferrer"/);
  });
});

describe('what leaves the device is folded below the storage mode, so the state and the action come first; About stays open', () => {
  const FOLDED = /<details(?![^>]*\sopen)[^>]*>\s*<summary[^>]*>What leaves this device<\/summary>\s*<div class="where/;
  const body = (name: keyof typeof SCREENS): string => render(SCREENS[name], { props: {} }).body.replace(/<!--[\s\S]*?-->/g, '');
  it.each([1, 2, 3] as const)('mode %i', (mode) => {
    setMode(mode);
    for (const name of ['Settings, Storage', 'Sync panel'] as const) expect(body(name)).toMatch(FOLDED);
    expect(body('About')).not.toContain('<details');
  });
  it('the line that opens it is a full-size target', () => {
    expect(readFileSync(new URL('./settings.css', import.meta.url), 'utf8')).toMatch(/\.settings \.leaves > summary \{[^}]*min-height: var\(--target\)/);
  });
});
