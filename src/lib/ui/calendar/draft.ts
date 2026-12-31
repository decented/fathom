import { sha256 } from '@noble/hashes/sha2.js';
import type { DraftBody } from '../../app/drafts';
import { HEX32, HEX64, toHex, utf8 } from '../../core';
import type { SaveManyOptions } from '../../core/session';
import { readCalendarForm, type CalendarForm } from './form';
export type CalendarEditScope = 'series'|'occurrence'|'following';
export interface CalendarDraftData {
  item:string; form:CalendarForm; scope:CalendarEditScope; recurrenceId?:string; nextId:string;
  base:NonNullable<SaveManyOptions['expectedItems']>;
  related:NonNullable<SaveManyOptions['expectedRelatedItems']>;
  /** Who could read the event when the form was opened, or who it said would (spec 08 §4). Nobody in a draft from before this was kept, so its save asks. */
  readers:readonly string[];
}
export const calendarDraftId = (owner:string,item:string):string => toHex(sha256(utf8(`calendar:${owner}:${item}`))).slice(0,32);
const object = (value:unknown):value is Record<string,unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const ids = (value:unknown):value is string[] => Array.isArray(value) && value.every((id) => typeof id === 'string' && HEX64.test(id));
/** A saved draft cannot silently select a different occurrence, vault or concurrency base. */
export function readCalendarDraft(body:DraftBody, expected:{owner:string;item?:string;scope:CalendarEditScope;recurrenceId?:string;currentChildren?:readonly {pubkey:string}[]}):CalendarDraftData|null {
  const f = body.fields, form = readCalendarForm(f.form);
  if (body.owner !== expected.owner || body.kind !== (expected.item ? 'calendar-edit' : 'calendar-new') || !form || typeof f.item !== 'string' || !HEX32.test(f.item) || (expected.item && f.item !== expected.item) || f.scope !== expected.scope || (expected.scope !== 'series' && f.recurrenceId !== expected.recurrenceId) || typeof f.nextId !== 'string' || !HEX32.test(f.nextId) || f.nextId === f.item) return null;
  if (!Array.isArray(f.base) || !f.base.every((guard) => object(guard) && guard.vaultOwner === expected.owner && typeof guard.item === 'string' && HEX32.test(guard.item) && (guard.type === 'cal.event' || guard.type === 'cal.override') && (guard.factIds === null || ids(guard.factIds))) || !f.base.some((guard) => guard.item === f.item && guard.type === 'cal.event')) return null;
  if (!Array.isArray(f.related) || f.related.length !== 1) return null;
  const relation = f.related[0];
  if (!object(relation) || relation.vaultOwner !== expected.owner || relation.type !== 'cal.override' || relation.field !== 'event_id' || relation.value !== f.item || !Array.isArray(relation.items) || !relation.items.every((item) => object(item) && typeof item.item === 'string' && HEX32.test(item.item) && ids(item.factIds))) return null;
  if (body.kind === 'calendar-new' && expected.currentChildren) {
    const current = new Set(expected.currentChildren.map((child) => child.pubkey));
    form.children = form.children.filter((child) => current.has(child));
  }
  return {item:f.item,form,scope:expected.scope,...(expected.recurrenceId ? {recurrenceId:expected.recurrenceId} : {}),nextId:f.nextId,base:structuredClone(f.base),related:structuredClone(f.related),readers:ids(f.readers) ? [...f.readers] : []} as CalendarDraftData;
}
