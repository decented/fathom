// Children's names in shared text (spec 09 B.7). One function, used everywhere a shared calendar's words are checked: at Share (the calendar's name and every live entry),
// on rename of a shared calendar, and on every save or move into a shared calendar from any guardian's device. It runs on the device and sends nothing.
//
// The matching is C3's (the community post check) at its whole-word tier, written here so this branch needs nothing from that one: the text and the names are read with the same fold
// (NFKC, format characters out, case folded, combining marks out, and ł ø ı đ æ œ ß þ ð written plainly), the text is split into runs of letters (a digit, "#", punctuation or a
// space ends a run: "Sam's", "Sam7", "#Sam"), and each run is split again at a capital inside it ("SamsParty" is "Sams" and "Party"). A name matches when a token equals one of
// its words (two letters or more), the whole name joined, or a word of three letters or more followed by "s" ("Sams party"). A name in a script written without spaces matches
// anywhere in the text. C3's looser tier (a word that merely starts or ends with a name, or initials) is not here: this check is "whole word" and warns rather than blocks.
// It can only know this family's children.

const FORMAT = /[\p{Cf}ᅟᅠㅤﾠ]/gu;
const MARKS = /\p{M}/gu;
const LETTERS = /[\p{L}\p{M}]+/gu;
// Between two letters of one run: a lower-case letter then an upper-case one, or the last capital of a run of capitals before a capitalised word ("SAMSwim").
const CAMEL = /(?<=[\p{Ll}\p{M}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const PLAIN: Record<string, string> = { 'ł': 'l', 'ø': 'o', 'ı': 'i', 'đ': 'd', 'æ': 'ae', 'œ': 'oe', 'ß': 'ss', 'þ': 'th', 'ð': 'd', 'ς': 'σ' };
const PLAIN_LETTERS = /[łøıđæœßþðς]/g;

const withoutFormat = (value: string): string => value.replace(FORMAT, '');
/** The form a word is compared in: NFKD, format characters and combining marks out, case folded, the letters that do not decompose written plainly. */
export const foldForCheck = (value: string): string =>
  withoutFormat(value.normalize('NFKD')).toLowerCase().normalize('NFKD').replace(MARKS, '').replace(PLAIN_LETTERS, (letter) => PLAIN[letter]!);

interface Reading { whole: string; tokens: string[] }
function read(value: string): Reading {
  const text = withoutFormat(value.normalize('NFKC'));
  const tokens: string[] = [];
  for (const run of text.matchAll(LETTERS)) {
    const parts = run[0].split(CAMEL).filter((part) => part !== '');
    tokens.push(foldForCheck(run[0]));
    if (parts.length > 1) for (const part of parts) tokens.push(foldForCheck(part));
  }
  return { whole: foldForCheck(text), tokens };
}

/** The words of a name that count: each word of two letters or more (a part with a capital inside it needs three), and the joined form of a name of several words. */
function keysOf(name: string): string[] {
  const keys = new Set<string>();
  const counts = (key: string, minimum: number): boolean => key.length >= minimum || (key.length > 0 && UNSPACED.test(key));
  const leaves: string[] = [];
  let runs = 0;
  for (const run of withoutFormat(name.normalize('NFKC')).matchAll(LETTERS)) {
    runs++;
    const parts = run[0].split(CAMEL).filter((part) => part !== '');
    const whole = foldForCheck(run[0]);
    if (counts(whole, 2)) keys.add(whole);
    if (parts.length > 1) for (const part of parts) { const key = foldForCheck(part); if (counts(key, 3)) keys.add(key); }
    for (const part of parts) leaves.push(foldForCheck(part));
  }
  const joined = leaves.join('');
  if (runs > 1 && counts(joined, 2)) keys.add(joined);
  return [...keys];
}

/** Whether `text` (one string, or several) names the child. */
function names(reading: Reading, keys: readonly string[]): boolean {
  return keys.some((key) => (UNSPACED.test(key)
    ? reading.whole.includes(key)
    : reading.tokens.some((token) => token === key || (key.length >= 3 && token === `${key}s`))));
}

/**
 * The children's names (as the family record holds them) that `text` names, each once, in the record's order. `text` is every part of the event that is shared (summary, location,
 * description, override text) or the calendar's name. An empty or blank name matches nothing.
 */
export function childNamesIn(text: string | readonly string[], childNames: readonly string[]): string[] {
  const readings = (typeof text === 'string' ? [text] : text).filter((part) => part !== '').map(read);
  if (readings.length === 0) return [];
  const found: string[] = [];
  for (const name of childNames) {
    if (found.includes(name)) continue;
    const keys = keysOf(name);
    if (keys.length > 0 && readings.some((reading) => names(reading, keys))) found.push(name);
  }
  return found;
}
