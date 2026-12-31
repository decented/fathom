import { describe, expect, it, vi } from 'vitest';
import { journalReply, type JournalInput } from './journal';
import { posterSuggestions } from './poster';
import { suggestion } from './suggestion';

const context: JournalInput = { minor: false, band: 'adult' as JournalInput['band'], style: 'journal' as JournalInput['style'], text: 'We went out.', turns: [], projects: [], todos: [], events: [] };

// What the two screens do with a dropped one (no message, and the other model offered) is checked in test/e2e/journal-models.spec.ts and calendar-capture.spec.ts.
describe('a suggestion that can’t be used (spec 12 §4)', () => {
  it('is dropped without raising anything, whatever is wrong with it', () => {
    const log = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    for (const reply of ['not json', '[]', '{"say":1}', '{"say":"Hello","done":"no","suggest_links":[],"suggest_ticks":[],"concern":null}'])
      expect(suggestion(() => journalReply('log_turn', reply, context)), reply).toBeNull();
    for (const reply of ['not json', '{}', '{"events":[{}]}', '{"events":[{"title":"x","start":null,"end":null,"all_day":null,"place":null,"link":"nowhere","repeat":null,"notes":null}]}'])
      expect(suggestion(() => posterSuggestions(reply, 'Europe/London')), reply).toBeNull();
    expect(suggestion(() => posterSuggestions('{"events":[]}', 'Europe/London'))).toEqual([]);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
