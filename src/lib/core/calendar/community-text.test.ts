import { describe, expect, it } from 'vitest';
import { blockText, lineText } from './community-text';

describe('organiser text', () => {
  it('turns control and direction characters on one line into spaces, and keeps joiners and ordinary text', () => {
    expect(lineText('  Swim\u202e gala\n\tnight\u2066x\u2069 ')).toBe('Swim gala night x');
    expect(lineText('A\u200dB')).toBe('A\u200dB');
    expect(lineText('\u061cA\u200eB\u200f')).toBe('A B');
    expect(lineText('<b>bold</b>')).toBe('<b>bold</b>');
  });
  it('keeps the lines of a paragraph and drops the characters that reorder it', () => {
    expect(blockText('One\r\nTwo\u202e\tthree\u0007\n\nFour')).toBe('One\nTwo\tthree\n\nFour');
  });
});
