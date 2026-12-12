import { describe, expect, it } from 'vitest';
import { audienceEdit } from './audience';
const sam='aa'.repeat(32),ada='bb'.repeat(32);
describe('calendar audience changes before withdrawal support', () => {
  it('permits the same set and widening while refusing removal or replacement of readers', () => {
    expect(audienceEdit([sam],[sam])).toBe('keep');
    expect(audienceEdit([sam,ada],[ada,sam])).toBe('keep');
    expect(audienceEdit([],[sam])).toBe('widen');
    expect(audienceEdit([sam],[sam,ada])).toBe('widen');
    expect(audienceEdit([sam],[])).toBe('refuse');
    expect(audienceEdit([sam],[ada])).toBe('refuse');
  });
  it('never guesses membership from missing config, damaged IDs or duplicate selections', () => {
    expect(audienceEdit(null,[])).toBe('keep');
    expect(audienceEdit(null,[sam])).toBe('refuse');
    expect(audienceEdit([],[sam,sam])).toBe('refuse');
    expect(audienceEdit([],['bad'])).toBe('refuse');
  });
});
