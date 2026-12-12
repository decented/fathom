import { getLocale } from '../paraglide/runtime.js';

export function personNames(people: readonly { name: string }[]): string {
  return new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' }).format(people.map(person => person.name));
}
