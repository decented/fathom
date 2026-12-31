import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../../core';
import type { ProofSummary } from '../../core/proof/format';
import { t } from '../t';
import { makeEvidence, ProofForms, type ProofMaking, problemWords } from './form.svelte';

const SAM = 'aa'.repeat(32), ALEX = 'bb'.repeat(32);
const rows = [{ key: 'entry:1', item: '1', type: 'entry' as const }];
const summary = { items: 1, disclosed: 1, withheld: 0, media: 0, mediaMissing: 0, leftOut: 0, skipped: 0, unconfirmed: 0, devices: 1, guardians: 0 } as unknown as ProofSummary;

describe('when there is nothing confirmed to put in the file', () => {
  const child = { role: 'child' as const }, guardian = { role: 'guardian' as const };
  it('a child on their own phone, where there is nothing to sign with, is not told to wait', () => {
    expect(t(problemWords('proof.problem.noBatches', child, [child]))).toBe('What you write on your own phone can’t go into an evidence file yet.');
  });
  it('everybody else is told to try again once the changes are confirmed, a child on the family\'s device too, and every other problem keeps its words', () => {
    for (const [profile, profiles] of [[guardian, [guardian]], [guardian, [guardian, child]], [child, [guardian, child]]] as const) {
      expect(t(problemWords('proof.problem.noBatches', profile, profiles))).toContain('Try again once Fathom has confirmed your changes.');
    }
    expect(problemWords('proof.problem.noItems', child, [child])).toBe('proof.problem.noItems');
  });
});

describe('the evidence form belongs to one person and portfolio (spec 10 §4)', () => {
  it('starts afresh when the person or the portfolio changes: name, choices and the last result', () => {
    const forms = new ProofForms();
    const sam = forms.for(SAM, '');
    sam.offerName('Sam');
    sam.seed([{ item: '1', type: 'entry', includeMedia: true }]);
    sam.hidden['entry:1'] = true;
    sam.view = { kind: 'warn', n: 1, leftOut: 0 };
    expect(forms.for(SAM, '')).toBe(sam);
    for (const [person, portfolio] of [[ALEX, ''], [SAM, ''], [SAM, 'folio']] as const) {
      const form = forms.for(person, portfolio);
      form.offerName(person === SAM ? 'Sam' : 'Alex');
      expect(form.name).toBe(person === SAM ? 'Sam' : 'Alex');
      expect([form.picked, form.hidden, form.media, form.view]).toEqual([{}, {}, {}, { kind: 'idle' }]);
      form.name = 'edited';
      form.picked['entry:1'] = true;
    }
  });

  it('makes the file for the person, name and items as they were when it was pressed', async () => {
    const forms = new ProofForms();
    const form = forms.for(SAM, '');
    form.offerName('Sam');
    form.picked['entry:1'] = true;
    let release!: () => void;
    const loaded = new Promise<void>((done) => { release = done; });
    const built: { person: string; name: string }[] = [], checked: string[] = [];
    const making: ProofMaking = {
      async load() {
        await loaded;
        return {
          check: (_snap, person) => { checked.push(person); return { unconfirmed: 0, leftOut: 0 }; },
          build: async (selection) => { built.push(selection); return { ok: true, bytes: new Uint8Array(), summary }; },
          save: async () => ({ name: 'file' }),
          why: () => 'proof.problem.failed',
        };
      },
    };
    let viewed = SAM;
    const run = makeEvidence(form, { snap: {} as Snapshot, person: () => viewed, rows, anyway: false }, making);
    viewed = ALEX;
    form.name = 'Alex';
    release();
    await run;
    expect(checked).toEqual([SAM]);
    expect(built).toMatchObject([{ person: SAM, name: 'Sam', items: [{ item: '1' }] }]);
    expect(forms.for(ALEX, '').view).toEqual({ kind: 'idle' });
  });

  it('says how a file went that was still being made when another person was looked at, once back at the form', async () => {
    const forms = new ProofForms();
    const sam = forms.for(SAM, '');
    sam.picked['entry:1'] = true;
    let release!: () => void;
    const saving = new Promise<void>((done) => { release = done; });
    const run = makeEvidence(sam, { snap: {} as Snapshot, person: () => SAM, rows, anyway: false }, {
      load: async () => ({ check: () => ({ unconfirmed: 0, leftOut: 0 }), build: async () => ({ ok: true, bytes: new Uint8Array(), summary }), save: async () => { await saving; return { name: 'file' }; }, why: () => 'proof.problem.failed' }),
    });
    expect(forms.for(ALEX, '').view).toEqual({ kind: 'idle' });
    // Back while it is still being made: a second press can't make it twice.
    expect(forms.for(SAM, '').view).toEqual({ kind: 'busy' });
    forms.for(ALEX, '');
    release();
    await run;
    expect(forms.for(SAM, '').view).toEqual({ kind: 'saved', name: 'file', summary });
    // Once seen it is left behind like any other.
    forms.for(ALEX, '');
    expect(forms.for(SAM, '').view).toEqual({ kind: 'idle' });
  });
});
