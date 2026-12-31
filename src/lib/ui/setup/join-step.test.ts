import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';

// What the join screen offers, as the server renderer draws it (the repository has no DOM test environment; the presses are driven by the e2e flows).
const state = vi.hoisted(() => ({ waiting: [] as { what: string; reason: string; detail?: string }[], link: null as string | null, signer: 'connected', trouble: null as string | null, tap: false, stage: 'joinFinding', screen: 'open', joining: true }));
vi.mock('../shell/shell.svelte', () => ({ shell: {
  get snap() { return { screen: state.screen, profile: { id: 'p1' }, sessionState: { signer: state.signer, signerLink: state.link, signerTrouble: state.trouble, signerNeedsTap: state.tap, scheduler: { waiting: state.waiting } } }; },
  navigate: () => undefined, choose: async () => undefined, refreshSetups: async () => undefined, retryWork: () => undefined, reload: async () => undefined,
} }));
vi.mock('./flow.svelte', () => ({ setupFlow: { focused: () => (state.joining ? { next: 'join', profileId: 'p1', state: state.stage } : null) } }));

const { default: JoinStep } = await import('./JoinStep.svelte');
const { joinCheckAgain } = await import('./work-view');
const source = readFileSync(new URL('./JoinStep.svelte', import.meta.url), 'utf8');
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!.trim());

describe('the join screen', () => {
  it('told to remove the set-up (W2), it offers Remove', () => {
    state.waiting = [{ what: 'first-run', reason: 'needs-signer' }];
    const html = render(JoinStep).body;
    expect(html).toContain('remove it and start again');
    expect(buttons(html)).toEqual(['Remove this set-up']);
  });
  it('a malformed fragment (a stray % from a mangled link) is no invite: the screen still renders (01 §6)', () => {
    vi.stubGlobal('location', { hash: '#fathom-guardian-invite:%E0%A4%A' });
    state.joining = false;
    try {
      const html = render(JoinStep).body;
      expect(html).toContain('id="invite-link"'); // the paste form, as for no invite
    } finally { vi.unstubAllGlobals(); state.joining = true; }
  });
  it('when the joining profile fails to open, it says so and offers Try again and Remove, as the work screen does (01 §4)', () => {
    Object.assign(state, { screen: 'failed', waiting: [] });
    try {
      const html = render(JoinStep).body;
      expect(html).toContain('could not be opened on this device');
      expect(html).not.toContain('Opening');
      expect(buttons(html)).toEqual(['Try again', 'Remove this set-up']);
    } finally { state.screen = 'open'; }
  });
  it('waiting for the parent who invited, it says how long an invitation lasts and on which phone it works', () => {
    state.waiting = [{ what: 'first-run', reason: 'signer-refused', detail: 'waiting-for-managing' }];
    expect(render(JoinStep).body).toContain('this page checks again on its own. An invitation lasts 7 days and works only with the phone it was made on.');
  });
  it('waiting on the network, it does not', () => {
    state.waiting = [{ what: 'first-run', reason: 'offline' }];
    expect(buttons(render(JoinStep).body)).toEqual([]);
  });

  it('working keeps the stage words, and the person being asked is named (wait ruling C6)', () => {
    state.waiting = [{ what: 'first-run', reason: 'working' }];
    expect(render(JoinStep).body.replaceAll('&#39;', "'")).toContain("Looking for your invitation on the family's servers.");
    state.waiting = [{ what: 'first-run', reason: 'child-busy' }];
    expect(render(JoinStep).body.replaceAll('&#39;', "'")).toContain("Looking for your invitation on the family's servers.");
    state.waiting = [{ what: 'first-run', reason: 'needs-answer' }];
    const html = render(JoinStep).body;
    expect(html).toContain('Waiting for you to answer the question Fathom is asking.');
    expect(buttons(html)).toEqual([]);
    state.waiting = [];
  });

  it('a NIP-55 link out of reach says what is true and offers Remove', () => {
    Object.assign(state, { waiting: [{ what: 'first-run', reason: 'cant-reach-signer' }], link: 'nip55', signer: 'unreachable', trouble: 'refused' });
    const html = render(JoinStep).body;
    expect(html).toContain('forget Fathom');
    expect(html).not.toContain('Bunker');
    expect(buttons(html)).toEqual(['Remove this set-up']);
    Object.assign(state, { link: null, signer: 'connected', trouble: null });
  });
  it('at the join question (joinFound), it offers the My Signet button when the session says the signer needs a tap (docs/m5-nip55.md)', () => {
    Object.assign(state, { waiting: [], stage: 'joinFound', tap: true });
    const html = render(JoinStep).body;
    expect(html).toContain('Join?');
    expect(buttons(html)).toContain('Open My Signet');
    state.tap = false;
    expect(buttons(render(JoinStep).body)).not.toContain('Open My Signet');
    state.stage = 'joinFinding';
  });
  it('held by a message it could not open after the signer answered its own check, it says so and never that it waits for the signer (Ruling 1)', () => {
    state.waiting = [{ what: 'first-run', reason: 'signer-refused', detail: 'unopened-message' }];
    const html = render(JoinStep).body.replaceAll('&#39;', "'");
    expect(html).toContain("Fathom is still looking for your invitation. A message on the family's servers couldn't be opened. Fathom tries it again shortly.");
    expect(html).not.toMatch(/Signet/);
    expect(buttons(html)).toEqual(['Check again', 'Remove this set-up']);
  });
  it('with too many messages to the Signet ID, it says what to do (Ruling 1)', () => {
    state.waiting = [{ what: 'first-run', reason: 'signer-refused', detail: 'too-many-messages' }];
    const html = render(JoinStep).body.replaceAll('&#39;', "'");
    expect(html).toContain("There are too many messages to this Signet ID on the family's servers for Fathom to look through. Ask the person who invited you to send a new invitation, to a Signet ID you use only for your family.");
    expect(html).not.toContain('did not answer');
    state.waiting = [];
  });
  describe('its timer is not a person (the owner\'s ruling, 01 §2: no switch with no tap)', () => {
    const ports = () => ({ refreshSetups: vi.fn(async () => undefined), recheckWork: vi.fn(), retryWork: vi.fn() });
    it.each(['invite-not-found', 'waiting-for-managing', 'relays-unreachable', 'unopened-message'])('on %s it checks the work again silently, and never as a press', (detail) => {
      const p = ports();
      joinCheckAgain(detail, p);
      expect(p.refreshSetups).toHaveBeenCalledOnce();
      expect(p.recheckWork).toHaveBeenCalledExactlyOnceWith('first-run');
      expect(p.retryWork).not.toHaveBeenCalled();
    });
    it.each([null, 'used-before', 'needs-answers', 'too-many-messages'])('on %s it only reads the progress again', (detail) => {
      const p = ports();
      joinCheckAgain(detail, p);
      expect(p.refreshSetups).toHaveBeenCalledOnce();
      expect(p.recheckWork).not.toHaveBeenCalled();
      expect(p.retryWork).not.toHaveBeenCalled();
    });
    it('the screen\'s interval uses it, and the screen\'s only presses are its Check again button and its join button', () => {
      expect(source).toMatch(/setInterval\(\(\) => joinCheckAgain\(detail, shell\), CHECK_AGAIN_MS\)/);
      expect(source).toMatch(/onclick=\{\(\) => void checkAgain\(\)\}>\{t\('setup\.join\.checkAgain'\)\}/);
      expect(source.match(/retryWork/g)).toHaveLength(2);
      // Try again, a press, gives each message settled as junk one more ask (Ruling 1); the timer above never does.
      expect(source).toMatch(/async function checkAgain\(\)[\s\S]*?askJunkAgain\(host\.keyStore\)[\s\S]*?shell\.retryWork\(\);/);
    });
  });
});
