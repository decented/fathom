import { describe, expect, it } from 'vitest';
import type { DraftBody } from '../../app/drafts';
import { calendarDraftId, readCalendarDraft } from './draft';
import { blankCalendarForm } from './form';
const owner = 'aa'.repeat(32), item = 'ab'.repeat(16), nextId = 'ac'.repeat(16), fact = 'ad'.repeat(32);
const body = ():DraftBody => ({kind:'calendar-edit',owner,fields:{item,nextId,form:blankCalendarForm('2026-10-19','Europe/London'),scope:'following',recurrenceId:'2026-10-21',base:[{vaultOwner:owner,item,type:'cal.event',factIds:[fact]}],related:[{vaultOwner:owner,type:'cal.override',field:'event_id',value:item,items:[]}]},media:[]});
const expected = {owner,item,scope:'following' as const,recurrenceId:'2026-10-21'};
describe('calendar draft identity and guards', () => {
  it('restores raw fields and accepted bases only for the exact vault/item/scope/occurrence', () => {
    expect(readCalendarDraft(body(),expected)?.item).toBe(item);
    expect(readCalendarDraft(body(),{...expected,recurrenceId:'2026-10-22'})).toBeNull();
    expect(readCalendarDraft(body(),{...expected,scope:'occurrence'})).toBeNull();
    expect(readCalendarDraft(body(),{...expected,owner:'bb'.repeat(32)})).toBeNull();
    expect(readCalendarDraft(body(),{...expected,item:nextId})).toBeNull();
    expect(calendarDraftId(owner,item)).toHaveLength(32);
    expect(calendarDraftId(owner,item)).not.toBe(item);
  });
  it('drops departed readers from a resumed new event without selecting newcomers', () => {
    const draft = body();
    const form = blankCalendarForm('2026-10-19','Europe/London');
    form.children = ['departed'];
    const saved: DraftBody = { ...draft, kind: 'calendar-new', fields: { ...draft.fields, form, scope: 'series' } };
    for (const currentChildren of [[], [{ pubkey: 'newcomer' }]]) {
      expect(readCalendarDraft(saved, {owner, scope:'series', currentChildren})?.form.children).toEqual([]);
    }
  });
  it('refuses corrupt guards and missing relation bases, and copies the valid stored base', () => {
    const valid = body(), restored = readCalendarDraft(valid,expected)!;
    (valid.fields.base as {factIds:string[]}[])[0]!.factIds.push('ff'.repeat(32));
    expect(restored.base[0]?.factIds).toEqual([fact]);
    const broken = body(); broken.fields.base = [{vaultOwner:owner,item,type:'cal.event',factIds:'not-an-array'}];
    expect(readCalendarDraft(broken,expected)).toBeNull();
    const missing = body(); delete missing.fields.related;
    expect(readCalendarDraft(missing,expected)).toBeNull();
    const same = body(); same.fields.nextId = item; expect(readCalendarDraft(same,expected)).toBeNull();
    const foreign = body(); (foreign.fields.related as {value:string}[])[0]!.value = nextId;
    expect(readCalendarDraft(foreign,expected)).toBeNull();
  });
});
