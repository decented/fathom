import { describe, expect, it } from 'vitest';
import { childNamesIn, foldForCheck } from './child-names';

// Spec 09 B.7: the check of shared text against the family's children's names, casefolded and whole word (C3's matching at its whole-word tier).
describe('childNamesIn', () => {
  const names = ['Sam', 'Ada Lovelace', 'Zoë'];

  it('finds a name as a whole word, in any case, and returns the record\'s spelling once each', () => {
    expect(childNamesIn('Swimming with SAM', names)).toEqual(['Sam']);
    expect(childNamesIn('sam sam Sam', names)).toEqual(['Sam']);
    expect(childNamesIn('Sam and zoe at the pool', names)).toEqual(['Sam', 'Zoë']);
  });

  it('is whole word: a name inside a longer word is not a match', () => {
    for (const text of ['Samantha\'s party', 'Samsung', 'Salsam', 'Unsampled', 'Adam']) expect(childNamesIn(text, ['Sam', 'Ada'])).toEqual([]);
  });

  it('reads punctuation, digits, hashtags and capitals inside a run as word breaks, and a possessive as the name', () => {
    expect(childNamesIn("Sam's lesson", names)).toEqual(['Sam']);
    expect(childNamesIn('Pick up Sam, 4pm', names)).toEqual(['Sam']);
    expect(childNamesIn('Sam7', names)).toEqual(['Sam']);
    expect(childNamesIn('#Sam', names)).toEqual(['Sam']);
    expect(childNamesIn('SamsParty', names)).toEqual(['Sam']);
    expect(childNamesIn('Sams party', names)).toEqual(['Sam']);
  });

  it('casefolds accents and letters that do not decompose, both ways', () => {
    expect(childNamesIn('Zoe\'s class', names)).toEqual(['Zoë']);
    expect(childNamesIn('ZOË', names)).toEqual(['Zoë']);
    expect(childNamesIn('Lukasz', ['Łukasz'])).toEqual(['Łukasz']);
    expect(childNamesIn('Łukasz', ['Lukasz'])).toEqual(['Lukasz']);
    expect(childNamesIn('STRASSE party', ['Straße'])).toEqual(['Straße']);
  });

  it('is not hidden by format characters', () => {
    expect(childNamesIn('Sa­m', names)).toEqual(['Sam']);
    expect(childNamesIn('S​am', names)).toEqual(['Sam']);
  });

  it('matches any word of a name of several words, and the joined name', () => {
    expect(childNamesIn('Ada at the museum', names)).toEqual(['Ada Lovelace']);
    expect(childNamesIn('Lovelace tutoring', names)).toEqual(['Ada Lovelace']);
    expect(childNamesIn('AdaLovelace', names)).toEqual(['Ada Lovelace']);
  });

  it('a name of one letter or less counts for nothing; a short name matches only itself', () => {
    expect(childNamesIn('A day out', ['A'])).toEqual([]);
    expect(childNamesIn('Al and Alan', ['Al'])).toEqual(['Al']);
    expect(childNamesIn('Alan', ['Al'])).toEqual([]);
    expect(childNamesIn('Als', ['Al'])).toEqual([]);
    expect(childNamesIn('Sam', [''])).toEqual([]);
  });

  it('finds a name in a script written without spaces anywhere in the text', () => {
    expect(childNamesIn('今日は太郎の水泳', ['太郎'])).toEqual(['太郎']);
  });

  it('takes several parts of text, and lists every name any part names', () => {
    expect(childNamesIn(['Swim lesson', 'at the pool with Ada', 'Sam brings a towel'], names)).toEqual(['Sam', 'Ada Lovelace']);
    expect(childNamesIn(['', ''], names)).toEqual([]);
    expect(childNamesIn('Swim lesson', [])).toEqual([]);
  });

  it('foldForCheck is the fold both sides use', () => {
    expect(foldForCheck('Zoë')).toBe('zoe');
    expect(foldForCheck('ÆSIR')).toBe('aesir');
  });
});
