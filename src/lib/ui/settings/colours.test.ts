import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import ColourPicker from './ColourPicker.svelte';
import { otherPeopleUsing } from './colours';

it('names each other person using the selected colour, even when names coincide', () => {
  const people = [
    { pubkey: 'a', name: 'Sam', colour: 'blue' }, { pubkey: 'b', name: 'Sam', colour: 'blue' },
    { pubkey: 'c', name: 'Alex', colour: 'blue' }, { pubkey: 'd', name: 'Jo', colour: 'pink' },
  ];
  expect(otherPeopleUsing(people, 'a', 'blue')).toEqual(people.slice(1, 3));
  expect(otherPeopleUsing(people, 'd', 'pink')).toEqual([]);
});

it('draws eight named radios and the warning for the person whose colour is being edited', () => {
  const member = { pubkey: 'a', name: 'Sam', colour: 'blue' };
  const other = { pubkey: 'b', name: 'Jo', colour: 'pink' };
  const props = { member, people: [member, other], self: false, colour: 'pink' };
  const html = render(ColourPicker, { props }).body;
  expect((html.match(/type="radio"/g) ?? []).length).toBe(8);
  expect(html).toContain("Jo uses pink too.");
  expect(html).toMatch(/Sam(?:'|&#39;|&apos;)s things and theirs will look alike/);
  expect(render(ColourPicker, { props: { ...props, self: true } }).body).toContain('Your things and theirs will look alike.');
  expect(render(ColourPicker, { props: { ...props, colour: 'blue' } }).body).not.toContain('look alike');
});
