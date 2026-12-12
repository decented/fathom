import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readMessageIds } from '../../../scripts/message-registry.mjs';
import { signerWords } from './signer-words';
import { t, type MessageId } from './t';

// Bunker and serving instructions belong to the remote NIP-46 route. Over NIP-55 (My Signet on this phone) no screen may send the person to Bunker or to "serving" (01 §2; docs/m5-nip55.md).

const ids = readMessageIds(`${REPO_ROOT}messages/en-GB.json`) as MessageId[];
/** The English text as written, so a message nothing in this file names can still be read. */
const words = JSON.parse(readFileSync(`${REPO_ROOT}messages/en-GB.json`, 'utf8')) as Record<string, string>;
const BUNKER_OR_SERVING = /open Bunker|\bserving\b|\bserves\b/i;
/** Said only on a NIP-46 route: SignIn draws this line only when the mode is not NIP-55. */
const NIP46_ONLY: readonly MessageId[] = ['setup.signin.needs.serving'];

describe('signer words over NIP-55', () => {
  it('the Devices screen hint for a connection Fathom cannot name has its own phone wording (Q10)', () => {
    expect(signerWords('devices.signetUnknown', true)).toBe('devices.signetUnknown.nip55');
    expect(signerWords('devices.signetUnknown', false)).toBe('devices.signetUnknown');
    expect(words['devices.signetUnknown']).toMatch(/under Connections/);
    expect(words['devices.signetUnknown.nip55']).not.toMatch(/Connections/);
  });
  it('says the owner\'s sentence for a wait', () => {
    expect(t(signerWords('setup.wait.asleep', true))).toBe('Fathom is waiting for My Signet on this phone. Open My Signet to answer.');
    expect(t(signerWords('family.wait.asleep', true))).toBe('Fathom is waiting for My Signet on this phone. Open My Signet to answer.');
  });
  it('keeps the NIP-46 wording for a remote signer', () => {
    expect(t(signerWords('setup.wait.asleep', false))).toContain('open Bunker and turn on serving');
    expect(t(signerWords('family.wait.asleep', false))).toContain('open Bunker and turn on serving');
  });
  it('every message that sends the person to Bunker or serving has a phone wording, and none of those says it', () => {
    const asked = ids.filter((id) => BUNKER_OR_SERVING.test(words[id]!) && !NIP46_ONLY.includes(id));
    expect(asked.length).toBeGreaterThan(5);
    for (const id of asked) {
      const phone = signerWords(id, true);
      expect(phone, id).not.toBe(id);
      expect(words[phone], id).not.toMatch(BUNKER_OR_SERVING);
      expect(words[phone], id).not.toMatch(/bunker/i);
    }
  });
});

// The repository has no DOM test environment, so the screens are checked in the source: each draws these messages through signerWords, with the session's signer link.
const SCREENS: Readonly<Record<string, readonly string[]>> = {
  'setup/DeviceSetupPending.svelte': ["signerWords('setup.wait.asleep', onPhone)", 'signerWords(heldKey, onPhone)'],
  'shell/DeviceSetupFrame.svelte': ['onPhone={shell.snap.sessionState?.signerLink === \'nip55\'}'],
  'settings/DevicesSection.svelte': ["signerWords('devices.signetUnknown', d.isThis && nip55)", "const nip55 = $derived(shell.snap.sessionState?.signerLink === 'nip55')"],
  'settings/SignerAgain.svelte': ["signerWords('setup.unreachable.body'", 'signerWords(phase.error'],
  'setup/RestoreStep.svelte': ['signerWords(problem'],
  'backup/ForgottenScreen.svelte': ['signerWords(view.id, nip55)', "const nip55 = $derived(shell.snap.sessionState?.signerLink === 'nip55')"],
};
describe('the screens that can say it draw it through signerWords', () => {
  for (const [file, needles] of Object.entries(SCREENS)) {
    it(file, () => {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      for (const needle of needles) expect(source, needle).toContain(needle);
    });
  }
});
