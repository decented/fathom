import { describe, expect, it } from 'vitest';
import { leftOutNotice, unavailableNotice } from './portfolio-notices';

describe('portfolio notices (spec 10 §3)', () => {
  it('say the items can\'t be shown on this device, one or many', () => {
    expect(leftOutNotice(1)).toBe('1 chosen item is left out because it can\'t be shown on this device.');
    expect(leftOutNotice(3)).toBe('3 chosen items are left out because they can\'t be shown on this device.');
    expect(unavailableNotice(1)).toBe('1 item in this portfolio can\'t be shown on this device. It stays in the portfolio unless you take it out.');
    expect(unavailableNotice(2)).toBe('2 items in this portfolio can\'t be shown on this device. They stay in the portfolio unless you take them out.');
  });
  it('never claim the items no longer exist (an unticked to-do or an item not synced here still does)', () => {
    for (const text of [leftOutNotice(1), leftOutNotice(2), unavailableNotice(1), unavailableNotice(2)]) expect(text).not.toMatch(/no longer|exist|deleted/i);
  });
});
