import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { itemId, snapshotOf } from '../../../../test/fixtures/views';
import { fakeClock } from '../../../../test/fake-signer';
import { createDrafts, DRAFT_DEBOUNCE_MS } from '../../app/drafts';
import type { ProfileSession } from '../../app/runtime';
import { memoryKeyStore, memoryStore } from '../../core';
import { insecureSeededRng } from '../../core/ports';
import { nextPrompt, type TreeContext } from '../../core/tree';
import { entryDetail } from '../../views';
import { EntryEditor, initFromDraft, storedEditInit } from './editor.svelte';
import { promptText } from './guidance';
import { editEntryRequests, newEntryRequests } from './requests';

const PERSON = 'aa'.repeat(32);
const context: TreeContext = { band: 'adult', date: '2026-10-18', hasEntriesToday: false, events: [], todos: [], projects: [] };

function setup() {
  const store = memoryStore();
  const clock = fakeClock();
  const drafts = createDrafts({ store, keyStore: memoryKeyStore(), rng: insecureSeededRng('guided-editor'), clock, timers: clock, writable: () => true });
  const session = { drafts } as unknown as ProfileSession;
  const e = new EntryEditor(session, { kind: 'new', id: itemId(1), owner: PERSON, mode: 'guided_tree', guide: { context, answers: [], question: '', input: '', selected: [], suggested: [] } }, PERSON);
  return { e, drafts, clock, session };
}

describe('guided editor', () => {
  it('a prompt about the writer themself takes the word for "you" from the message catalogue, a name otherwise', () => {
    const young: TreeContext = { ...context, band: 'b7' };
    expect(promptText(nextPrompt(young, [])!)).toMatch(/\byou\b/);
    expect(promptText(nextPrompt({ ...young, writingFor: 'Sam' }, [])!)).toMatch(/\bSam\b/);
  });

  it('encrypts and resumes the current prompt, verbatim answers and an unsent answer', async () => {
    const { e, drafts, clock, session } = setup();
    await e.start();
    const firstQuestion = e.guide!.question;
    await e.answerGuide('  I built a bridge.\nIt held!  ');
    const currentNode = e.prompt!.node;
    e.setGuideInput('a half-written answer');
    e.changed();
    await clock.advance(DRAFT_DEBOUNCE_MS);
    const saved = await drafts.read(e.id);
    expect(saved).not.toBeNull();
    const init = initFromDraft(e.id, saved!.body)!;
    const restored = new EntryEditor(session, init, PERSON);
    expect(restored.mode).toBe('guided_tree');
    expect(restored.guide!.input).toBe('a half-written answer');
    expect(restored.prompt!.node).toBe(currentNode);
    expect(restored.turns).toEqual([{ from: 'fathom', text: firstQuestion, node: nextPrompt(context, [])!.node }, { from: 'person', text: '  I built a bridge.\nIt held!  ', node: nextPrompt(context, [])!.node }]);
    e.dispose();
    restored.dispose();
  });

  it('Skip advances one prompt and keeps an empty answer; Finish preserves the input', async () => {
    const { e } = setup();
    const first = e.prompt!.node;
    await e.answerGuide('', 'skip');
    expect(e.step).toBe('write');
    expect(e.prompt!.node).not.toBe(first);
    expect(e.turns[1]!.text).toBe('');
    e.setGuideInput('Not submitted yet');
    await e.finishGuide();
    expect(e.step).toBe('done');
    expect(e.turns.at(-1)!.text).toBe('Not submitted yet');
    expect(e.hasContent).toBe(true);
    e.dispose();
  });

  it('keeps qualified calendar prompts distinct and saves only raw event IDs as display metadata', async () => {
    const { e } = setup();
    const raw = itemId(65); const first = `${'aa'.repeat(32)}:${raw}`; const second = `${'bb'.repeat(32)}:${raw}`;
    e.guide = { ...e.guide!, context: { ...e.guide!.context, events: [
      { id: first, eventId: raw, title: 'First household event' }, { id: second, eventId: raw, title: 'Second household event' },
    ] } };
    while (e.prompt && !e.prompt.node.startsWith('calendar:')) await e.answerGuide('', 'skip');
    expect(e.prompt!.itemId).toBe(first);
    await e.answerGuide('', 'skip');
    expect(e.prompt!.itemId).toBe(second);
    await e.answerGuide('It went well.');
    expect(e.eventIds).toEqual([raw]);
    expect(e.turns.filter((turn) => turn.from === 'fathom' && turn.node?.startsWith('calendar:')).map((turn) => turn.node)).toEqual([`calendar:${first}`, `calendar:${second}`]);
    const resumed = initFromDraft(e.id, e.draftBody()!)!;
    expect(resumed.guide!.context.events).toEqual(e.guide!.context.events);
    expect(resumed.eventIds).toEqual([raw]);
    const s = scenario(); s.standardFamily(); const mum = s.fx.people.mum.pubkey;
    const [request] = newEntryRequests({ snap: snapshotOf(s), owner: mum, id: itemId(50), values: { date: context.date, title: '', text: '', media: [], projectIds: [], mode: 'guided_tree', turns: e.turns, eventIds: e.eventIds }, blobs: [], newProjects: [], sharedProjectLinked: false });
    expect(request!.content.set!.event_ids).toEqual([raw]);
    e.dispose();
  });

  it('Edit after Finish opens transcript editing and preserves all answers and suggestions', async () => {
    const { e } = setup();
    const project = { id: itemId(20), title: 'Garden' };
    e.guide = { ...e.guide!, context: { ...e.guide!.context, projects: [project] } };
    await e.answerGuide('I made a bridge');
    while (e.prompt?.kind !== 'projects') await e.answerGuide('', 'skip');
    e.selectSuggestion(project.id);
    await e.answerGuide('');
    await e.finishGuide();
    const before = [...e.turns];
    e.toWrite();
    expect(e.guide).toBeNull();
    expect(e.turns).toEqual(before);
    expect(e.suggestedProjects).toEqual([itemId(20)]);
    e.dispose();
  });

  it('never splits an emoji into broken surrogate pairs when editing a long answer', async () => {
    const { e } = setup();
    await e.answerGuide('First');
    const long = 'a'.repeat(9999) + '🙂' + 'b'.repeat(50);
    e.editTurn(1, long);
    const parts = e.turns.filter((t) => t.from === 'person');
    expect(parts.map((t) => t.text).join('')).toBe(long);
    expect(parts.every((t) => t.text.length <= 10000 && !/[\uD800-\uDBFF]$/.test(t.text) && !/^[\uDC00-\uDFFF]/.test(t.text))).toBe(true);
    e.dispose();
  });

  it('an answer past 10,000 characters is one answer on screen, and typing at its end keeps the order (R9-06)', async () => {
    const { e } = setup();
    await e.answerGuide('First');
    const a = 'a'.repeat(10000);
    const answerAt = () => e.transcript.filter((x) => x.from === 'person')[0]!;
    e.editTurn(answerAt().index, a + 'x');
    expect(e.turns.filter((x) => x.from === 'person').map((x) => x.text)).toEqual([a, 'x']); // stored as two turns
    expect(e.transcript.filter((x) => x.from === 'person')).toHaveLength(1); // shown as one answer
    // The next keys typed in the box that is shown.
    e.editTurn(answerAt().index, answerAt().text + 'y');
    e.editTurn(answerAt().index, answerAt().text + 'z');
    expect(e.turns.filter((x) => x.from === 'person').map((x) => x.text).join('')).toBe(a + 'xyz');
    expect(e.turns.filter((x) => x.from === 'person').every((x) => x.text.length <= 10000)).toBe(true);
    e.dispose();
  });

  it('refuses a damaged guide draft rather than losing its unsent answer during fallback', async () => {
    const { e } = setup();
    e.setGuideInput('Keep these words');
    const draft = e.draftBody()!;
    const damaged = { ...draft, fields: { ...draft.fields, guide: { ...e.guide, context: null } } };
    expect(initFromDraft(e.id, damaged)).toBeNull();
    e.dispose();
  });

  it('a guide produces no summary, title or automatic project links', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    const turns = [{ from: 'fathom' as const, text: 'What did you make?' }, { from: 'person' as const, text: 'A bridge' }];
    const [r] = newEntryRequests({ snap: snapshotOf(s), owner: mum, id: itemId(50), values: { date: context.date, title: '', text: '', media: [], projectIds: [], mode: 'guided_tree', turns }, blobs: [], newProjects: [], sharedProjectLinked: false });
    expect(r!.content.set).toEqual({ date: context.date, mode: 'guided_tree', turns });
    s.fact('mumPhone', 'mum', r!.tierName, r!.content);
    expect(entryDetail(snapshotOf(s), mum, itemId(50), mum)!.form.turns).toEqual(turns);
  });

  it('editing an existing guided entry changes answers without rewriting its original questions or mode', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    const turns = [{ from: 'fathom' as const, text: 'Exact question, Captain?', node: 'openingOne' }, { from: 'person' as const, text: 'First answer', node: 'openingOne' }];
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: itemId(51), op: 'create', set: { date: context.date, mode: 'guided_tree', turns } });
    const snap = snapshotOf(s);
    const init = storedEditInit(snap, mum, itemId(51), mum)!;
    const { session } = setup();
    const e = new EntryEditor(session, init, mum);
    e.editTurn(1, 'Corrected answer');
    expect(e.draftBody()).not.toBeNull();
    const reqs = editEntryRequests({ snap, owner: mum, id: itemId(51), values: { date: e.date, title: e.title, text: e.text, media: [], projectIds: [], mode: e.mode, turns: e.turns }, blobs: [], newProjects: [], isShared: () => false, rng: insecureSeededRng('edit-guided') });
    expect(reqs[0]!.content.set).toEqual({ turns: [turns[0], { ...turns[1], text: 'Corrected answer' }] });
    e.dispose();
  });
});
