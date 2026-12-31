import { expect, it } from 'vitest';
import type { FactContent } from '../facts/content';
import { writtenOn } from './written-on';

const ON = 'ab'.repeat(32), OLD = 'cd'.repeat(32), ITEM = '20'.repeat(16);
const c = (type: FactContent['type'], op: FactContent['op'], set?: Record<string, unknown>) => ({ type, item: ITEM, op, ...(set ? { set } : {}) });

it('marks each private change to an item that can be shared, and nothing else', () => {
  for (const type of ['entry', 'project', 'todo'] as const) {
    expect(writtenOn(c(type, 'edit', { title: 'x' }), 'private', ON).set).toEqual({ title: 'x', on: ON });
    expect(writtenOn(c(type, 'create', { title: 'x', on: OLD }), 'private', ON).set).toEqual({ title: 'x', on: ON });
    expect(writtenOn(c(type, 'create', { title: 'x' }), 'private', null)).toEqual(c(type, 'create', { title: 'x' }));
    expect(writtenOn(c(type, 'tombstone'), 'private', ON)).toEqual(c(type, 'tombstone'));
  }
  expect(writtenOn(c('todo', 'tick'), 'private', ON)).toEqual(c('todo', 'tick', { on: ON }));
  for (const type of ['habit', 'plan.block', 'settings', 'portfolio', 'cal.share'] as const) expect(writtenOn(c(type, 'edit', { title: 'x' }), 'private', ON).set).toEqual({ title: 'x' });
});

it('takes the mark out in every tier that somebody else reads, whatever the caller gave', () => {
  for (const tier of ['family', 'own', 'audience', 'keepers'] as const) for (const op of ['create', 'edit', 'tick'] as const)
    expect(writtenOn(c('todo', op, { title: 'x', on: OLD }), tier, ON).set).toEqual({ title: 'x' });
});
