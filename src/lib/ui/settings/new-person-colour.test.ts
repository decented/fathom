import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The forms that add a person (spec 01 §5, §6), as the server renderer first draws them: the colour they start with.
const state = vi.hoisted(() => ({ people: [] as { pubkey: string; name: string; colour: string }[] }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return { session: null, people: state.people, profile: { id: 'p', person: 'mum' }, profiles: [], sessionState: null }; }, device: null, finishingRestore: false } }));
vi.mock('../log/live.svelte', () => ({ liveSnapshot: () => ({ value: null }) }));
vi.mock('./family-host.svelte', () => ({ ADD_GUARDIAN_FLOW: 'add-guardian', familyHost: { guardianAdding: null, guardianInvites: async () => [], waitingFor: () => undefined } }));
const { default: AddChildForm } = await import('./AddChildForm.svelte');
const { default: AddGuardian } = await import('./AddGuardian.svelte');
const { firstUnusedColour } = await import('./colours');

const person = (name: string, colour: string) => ({ pubkey: name, name, colour });
const chosen = (html: string): string | undefined => [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map((x) => x[0]).find((tag) => /\schecked/.test(tag))?.match(/value="(\w+)"/)?.[1];
beforeEach(() => { state.people = []; });

describe('the colour a new person starts with', () => {
  it('is the first one nobody in the family uses', () => {
    expect(firstUnusedColour([])).toBe('blue');
    expect(firstUnusedColour([person('Mum', 'blue')])).toBe('green');
    expect(firstUnusedColour([person('Mum', 'green'), person('Sam', 'blue')])).toBe('purple');
    const all = ['blue', 'green', 'purple', 'orange', 'pink', 'red', 'teal', 'yellow'].map((c) => person(c, c));
    expect(firstUnusedColour(all)).toBe('blue');
  });
  it('in both forms', () => {
    state.people = [person('Mum', 'blue'), person('Sam', 'green')];
    expect(chosen(render(AddChildForm).body)).toBe('purple');
    expect(chosen(render(AddGuardian, { props: { blocked: null } }).body)).toBe('purple');
  });
});
