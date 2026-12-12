import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../../../../messages/en-GB.json';

// Review R7-02 (spec 01 §2): over NIP-55 the key My Signet answers with is shown, short, and the person says "Yes, that's me" or "No" before anything is made. The screen is read from the source (the repository has no DOM test environment); the order of the flow is tested in app/first-run.test.ts.
const here = new URL('.', import.meta.url).pathname;
const screen = readFileSync(join(here, 'SignIn.svelte'), 'utf8');
const ports = readFileSync(join(here, 'ports.ts'), 'utf8');

describe('the "Is this you?" question at the first NIP-55 sign-in', () => {
  it('says what the owner decided, as messages', () => {
    const m = messages as unknown as Record<string, string>;
    expect(m['setup.signin.confirm.body']).toBe('Signing in as {npub}. Is this you?');
    expect(m['setup.signin.confirm.yes']).toBe('Yes, that’s me');
    expect(m['setup.signin.confirm.no']).toBe('No');
  });

  it('names the key with the app\'s short npub, and a no resolves false (the give-up path)', () => {
    expect(screen).toContain("import { npubShort } from '../../views';");
    expect(screen).toContain("npub: npubShort(person)");
    expect(screen).toContain("onclick={() => confirming.answer(true)}");
    expect(screen).toContain("onclick={() => confirming.answer(false)}");
  });

  it('after a no, the screen says what to do about the grant in My Signet, in a message', () => {
    const m = messages as unknown as Record<string, string>;
    expect(m['setup.signin.declined.body']).toBe('If this isn’t you, open My Signet, go to Connections and forget Fathom Trial, then try again.');
    expect(screen).toContain("t('setup.signin.declined.body')");
    expect(screen).toMatch(/r\.error === 'AbortError' && declined\) \{[^}]*phase = \{ kind: 'declined' \}/);
  });

  it('the screen gives the sign-in a way to ask, and the ports pass it on', () => {
    expect(screen).toContain('confirmPerson: (person) =>');
    expect(ports).toContain('confirmPerson?(person: string): Promise<boolean>;');
  });
});
