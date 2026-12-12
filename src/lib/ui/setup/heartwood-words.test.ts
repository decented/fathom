import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../../../scripts/message-registry.mjs';
import type { SessionState } from '../../app/runtime';
import type { Waiting } from '../../app/scheduler';
import { signerWords } from '../signer-words';
import { t } from '../t';
import { cantReachWords, workView } from './work-view';

// Ruling R2 (26 Nov 2026): a waiting set-up that cannot get an answer from its signer must not send the person to My Signet's Bunker as if that were the only cause. After a hand-off to a Heartwood, Bunker is not in the path at all.

const R2_LINE = 'If your Signet uses a Heartwood, check it is switched on and connected, and press its button if it asks.';
const words = JSON.parse(readFileSync(`${REPO_ROOT}messages/en-GB.json`, 'utf8')) as Record<string, string>;

const session = (over: Partial<Pick<SessionState, 'signerLink' | 'signerTrouble'>>, reason: Waiting['reason']): SessionState =>
  ({
    readOnly: false, signer: 'unreachable', signerCleared: null, signerLink: null, signerTrouble: null, signerNeedsTap: false, editing: false, keyLost: false, finishingRestore: false, ...over,
    scheduler: { busy: false, current: null, offline: false, rounds: 1, lastRoundAt: 1, waiting: [{ what: 'first-run', reason, since: 1 }] },
  }) as SessionState;

describe('the Heartwood line on the waiting screens (R2)', () => {
  it('the can\'t-reach screen over a remote signer shows the line', () => {
    const what = workView('paired', session({}, 'cant-reach-signer'));
    expect(what).toEqual({ kind: 'waiting', what: 'setup.wait.cantReach' });
    expect(t(signerWords('setup.wait.cantReach', false))).toContain(R2_LINE);
  });

  it('a signer that answered and refused the reconnect has its own words, with the line, and does not say "can\'t reach" or send the person to Bunker alone', () => {
    const view = workView('paired', session({ signerTrouble: 'refused' }, 'cant-reach-signer'));
    expect(view).toEqual({ kind: 'waiting', what: 'setup.wait.refusedReconnect' });
    const text = t(signerWords('setup.wait.refusedReconnect', false));
    expect(text).toContain(R2_LINE);
    expect(text).toMatch(/refused/);
    expect(text).not.toMatch(/open Bunker|cannot reach/);
  });

  it('the line is not added where there is no Heartwood: over NIP-55 the words stay My Signet\'s own, and the refusal of "Always deny" keeps its own text', () => {
    expect(cantReachWords({ signerLink: 'nip55', signerTrouble: null })).toBe('setup.wait.cantReach');
    expect(t(signerWords('setup.wait.cantReach', true))).not.toContain('Heartwood');
    expect(cantReachWords({ signerLink: 'nip55', signerTrouble: 'refused' })).toBe('setup.wait.refused');
    expect(words['setup.wait.refused']).not.toContain('Heartwood');
  });

  it('names no relay or host', () => {
    for (const id of ['setup.wait.cantReach', 'setup.wait.refusedReconnect']) expect(words[id], id).not.toMatch(/wss?:|\.net|\.com|\.io|relay/i);
  });
});
