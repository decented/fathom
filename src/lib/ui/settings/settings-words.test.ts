import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import messages from '../../../../messages/en-GB.json';
import { t } from '../t';

// Words that send a person somewhere name the page that has the thing.
const m = messages as unknown as Record<string, string>;

describe('words that send a person to a settings page', () => {
  it('a child who forgot a PIN is sent where a guardian resets it: This device, not Family (which offers only to remove the profile)', () => {
    expect(t('lock.rekey.childBody')).toBe('A guardian can reset your PIN. Ask them to open their own Fathom on this device, then go to Settings, This device.');
    expect(m['settings.thisDevice']).toBe('This device');
  });
  it('sync is turned on in Storage, not Sync', () => {
    expect(t('calendar.share.syncOff')).toBe('Sharing needs sync with relays. Turn on sync in Settings, Storage.');
    for (const file of ['spec/09-calendar.md', 'docs/cal-private-calendars.md', 'docs/cal-named-calendars.md']) expect(readFileSync(file, 'utf8')).not.toMatch(/Turn on sync in Settings, Sync\b/);
  });
  it('the button that changes your name says so', () => {
    const me = readFileSync('src/lib/ui/settings/MeSection.svelte', 'utf8');
    expect(me).toContain("label={t('colours.nameAndColour')}");
    expect(t('colours.nameAndColour')).toBe('Name and colour');
  });
});
