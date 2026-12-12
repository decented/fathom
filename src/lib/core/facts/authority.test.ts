import { describe, expect, it } from 'vitest';
import type { FactContent } from './content';
import { type AuthorityContext, authorisePurge, authorityFor, RULED_TYPES, type TierName, tombstoneCreatorFree } from './authority';
import { type EffectiveOp, type FoldInput, foldItem, type ItemState } from './fold';
import { FACT_TYPES, type FactType } from './types';

const MUM = 'mum';
const DAD = 'dad';
const SAM = 'sam';
const ADA = 'ada';
const devices: Record<string, string> = { 'dev-mum': MUM, 'dev-dad': DAD, 'dev-sam': SAM, 'dev-ada': ADA };
const family = { managing: MUM, guardians: new Set([MUM, DAD]), children: new Set([SAM, ADA]) };

function ctx(vaultOwner: string, tierName: TierName): AuthorityContext {
  return { family, vaultOwner, tierName, personOfDevice: (d) => devices[d] ?? null };
}

function input(type: FactType, author: string, op: FactContent['op'] = 'create'): FoldInput {
  return { id: 'f', author, content: { v: 1, l: '1', type, item: 'aa'.repeat(16), op, set: {} } };
}

function state(type: FactType, ...createDevices: string[]): ItemState {
  return {
    type, item: 'aa'.repeat(16), fields: {}, creatorFactId: 'c', createDevices, tombstoned: false,
    done: false, doneCites: [], factIds: ['c'], lastL: '1',
  };
}

function decide(c: AuthorityContext, type: FactType, author: string, op: EffectiveOp, s: ItemState | null = null) {
  const rawOp = op === 'replace' ? 'create' : op;
  return authorityFor(c)(input(type, author, rawOp), op, s).ok;
}

describe('authority', () => {
  it('has a rule for every registered type', () => {
    expect([...RULED_TYPES].sort()).toEqual(Object.keys(FACT_TYPES).sort());
  });

  it('entries: only the owner writes; only a guardian deletes a child entry', () => {
    expect(decide(ctx(SAM, 'own'), 'entry', 'dev-sam', 'create')).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'entry', 'dev-mum', 'create')).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'entry', 'dev-ada', 'edit', state('entry', 'dev-sam'))).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'entry', 'dev-sam', 'tombstone', state('entry', 'dev-sam'))).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'entry', 'dev-dad', 'tombstone', state('entry', 'dev-sam'))).toBe(true);
    expect(decide(ctx(MUM, 'private'), 'entry', 'dev-mum', 'tombstone', state('entry', 'dev-mum'))).toBe(true);
  });

  it('refuses a fact in a tier its type may not use', () => {
    expect(decide(ctx(SAM, 'keepers'), 'entry', 'dev-sam', 'create')).toBe(false);
    expect(decide(ctx(MUM, 'own'), 'entry', 'dev-mum', 'create')).toBe(false);
  });

  it('refuses an unknown device', () => {
    expect(decide(ctx(SAM, 'own'), 'entry', 'dev-stranger', 'create')).toBe(false);
  });

  it('concern notes: guardians only, in keepers', () => {
    expect(decide(ctx(SAM, 'keepers'), 'entry.concern', 'dev-dad', 'create')).toBe(true);
    expect(decide(ctx(SAM, 'keepers'), 'entry.concern', 'dev-sam', 'create')).toBe(false);
  });

  it('to-dos: guardian may add to a child list; child ticks; child cannot edit a guardian to-do', () => {
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-mum', 'create')).toBe(true);
    const guardianTodo = state('todo', 'dev-mum');
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'tick', guardianTodo)).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-mum', 'tick', guardianTodo)).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'edit', guardianTodo)).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'edit', state('todo', 'dev-sam'))).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-dad', 'edit', state('todo', 'dev-sam'))).toBe(true);
  });

  it('a forged earlier child create does not hide a guardian create: the child cannot edit or tombstone', () => {
    const both = state('todo', 'dev-sam', 'dev-mum');
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'edit', both)).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'tombstone', both)).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'replace', both)).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-mum', 'edit', both)).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'edit', state('todo', 'dev-sam', 'dev-sam'))).toBe(true);
  });

  it('child cannot replace a guardian\'s to-do with a create', () => {
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'replace', state('todo', 'dev-mum'))).toBe(false);
  });

  it('child policy and connections for a child are guardian-only', () => {
    expect(decide(ctx(SAM, 'own'), 'child.policy', 'dev-mum', 'create')).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'child.policy', 'dev-sam', 'create')).toBe(false);
    expect(decide(ctx(SAM, 'own'), 'connection', 'dev-sam', 'create')).toBe(false);
    expect(decide(ctx(MUM, 'private'), 'connection', 'dev-mum', 'create')).toBe(true);
  });

  it('device facts: guardians for a child, the owner for an adult', () => {
    expect(decide(ctx(SAM, 'own'), 'device', 'dev-dad', 'create')).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'device', 'dev-sam', 'create')).toBe(false);
    expect(decide(ctx(DAD, 'family'), 'device', 'dev-dad', 'create')).toBe(true);
    expect(decide(ctx(DAD, 'family'), 'device', 'dev-mum', 'create')).toBe(false);
  });

  it('family record facts: the managing guardian only', () => {
    expect(decide(ctx(MUM, 'family'), 'family', 'dev-mum', 'create')).toBe(true);
    expect(decide(ctx(DAD, 'family'), 'family', 'dev-dad', 'create')).toBe(false);
  });

  it('settings: the owner; adult nudge only in an adult private tier', () => {
    expect(decide(ctx(SAM, 'own'), 'settings', 'dev-sam', 'create')).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'settings', 'dev-mum', 'create')).toBe(false);
    expect(decide(ctx(MUM, 'private'), 'adult.nudge', 'dev-mum', 'create')).toBe(true);
    expect(decide(ctx(SAM, 'own'), 'adult.nudge', 'dev-sam', 'create')).toBe(false);
  });
});

function verdict(c: AuthorityContext, type: FactType, author: string, op: EffectiveOp, s: ItemState | null = null) {
  const rawOp = op === 'replace' ? 'create' : op;
  return authorityFor(c)(input(type, author, rawOp), op, s);
}

const OK = { ok: true };
const refused = (reason: string) => ({ ok: false, reason });

describe('authority: every row of spec 06 section 4, one allowed and one refused signer', () => {
  it('entry: other adult refused in the owner\'s private tier', () => {
    expect(verdict(ctx(MUM, 'private'), 'entry', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(MUM, 'private'), 'entry', 'dev-dad', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(MUM, 'family'), 'entry', 'dev-mum', 'edit', state('entry', 'dev-mum'))).toEqual(OK);
    expect(verdict(ctx(MUM, 'family'), 'entry', 'dev-dad', 'edit', state('entry', 'dev-mum'))).toEqual(
      refused('not-authorised:edit'),
    );
    expect(verdict(ctx(MUM, 'private'), 'entry', 'dev-dad', 'tombstone', state('entry', 'dev-mum'))).toEqual(
      refused('not-authorised:tombstone'),
    );
  });

  it('entry in the wrong tier gives wrong-tier', () => {
    expect(verdict(ctx(SAM, 'keepers'), 'entry', 'dev-sam', 'create')).toEqual(refused('wrong-tier'));
  });

  it('entry.concern: guardian files and tombstones; the child may not', () => {
    const s = state('entry.concern', 'dev-mum');
    expect(verdict(ctx(SAM, 'keepers'), 'entry.concern', 'dev-mum', 'tombstone', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'keepers'), 'entry.concern', 'dev-sam', 'tombstone', s)).toEqual(
      refused('not-authorised:tombstone'),
    );
    expect(verdict(ctx(SAM, 'keepers'), 'entry.concern', 'dev-sam', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(MUM, 'private'), 'entry.concern', 'dev-mum', 'create')).toEqual(refused('wrong-tier'));
    expect(verdict(ctx(SAM, 'keepers'), 'entry.concern', 'dev-mum', 'edit', s)).toEqual(refused('op-not-allowed:edit'));
  });

  it('project: owner, or a guardian for a child', () => {
    const own = state('project', 'dev-sam');
    expect(verdict(ctx(SAM, 'own'), 'project', 'dev-sam', 'create')).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'project', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'project', 'dev-ada', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(SAM, 'own'), 'project', 'dev-dad', 'edit', own)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'project', 'dev-ada', 'edit', own)).toEqual(refused('not-authorised:edit'));
    expect(verdict(ctx(SAM, 'own'), 'project', 'dev-dad', 'tombstone', own)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'project', 'dev-sam', 'tombstone', own)).toEqual(refused('not-authorised:tombstone'));
    expect(verdict(ctx(MUM, 'private'), 'project', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(MUM, 'private'), 'project', 'dev-dad', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(MUM, 'private'), 'project', 'dev-mum', 'tombstone', state('project', 'dev-mum'))).toEqual(OK);
    expect(verdict(ctx(MUM, 'private'), 'project', 'dev-dad', 'tombstone', state('project', 'dev-mum'))).toEqual(
      refused('not-authorised:tombstone'),
    );
  });

  it('todo: untick is owner only; tombstone follows edit', () => {
    const s = state('todo', 'dev-mum');
    expect(verdict(ctx(SAM, 'own'), 'todo', 'dev-sam', 'untick', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'todo', 'dev-mum', 'untick', s)).toEqual(refused('not-authorised:untick'));
    expect(verdict(ctx(SAM, 'own'), 'todo', 'dev-dad', 'tombstone', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'todo', 'dev-sam', 'tombstone', s)).toEqual(refused('not-authorised:tombstone'));
    expect(verdict(ctx(MUM, 'private'), 'todo', 'dev-mum', 'edit', state('todo', 'dev-mum'))).toEqual(OK);
    expect(verdict(ctx(MUM, 'private'), 'todo', 'dev-dad', 'edit', state('todo', 'dev-mum'))).toEqual(
      refused('not-authorised:edit'),
    );
  });

  it('settings and adult.nudge: the owner only, another adult refused', () => {
    expect(verdict(ctx(SAM, 'own'), 'settings', 'dev-mum', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(MUM, 'private'), 'adult.nudge', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(MUM, 'private'), 'adult.nudge', 'dev-dad', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(SAM, 'own'), 'adult.nudge', 'dev-sam', 'create')).toEqual(refused('wrong-tier'));
  });

  it('child.policy edit: guardian only', () => {
    const s = state('child.policy', 'dev-mum');
    expect(verdict(ctx(SAM, 'own'), 'child.policy', 'dev-dad', 'edit', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'child.policy', 'dev-sam', 'edit', s)).toEqual(refused('not-authorised:edit'));
  });

  it('connection: adult owner; a guardian for a child; tombstone follows', () => {
    const s = state('connection', 'dev-mum');
    expect(verdict(ctx(SAM, 'own'), 'connection', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'connection', 'dev-mum', 'tombstone', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'connection', 'dev-sam', 'tombstone', s)).toEqual(refused('not-authorised:tombstone'));
    expect(verdict(ctx(MUM, 'private'), 'connection', 'dev-dad', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(MUM, 'private'), 'connection', 'dev-mum', 'edit', s)).toEqual(OK);
  });

  it('device: edit follows create', () => {
    const s = state('device', 'dev-dad');
    expect(verdict(ctx(SAM, 'own'), 'device', 'dev-dad', 'edit', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'device', 'dev-sam', 'edit', s)).toEqual(refused('not-authorised:edit'));
    expect(verdict(ctx(DAD, 'family'), 'device', 'dev-dad', 'edit', s)).toEqual(OK);
    expect(verdict(ctx(DAD, 'family'), 'device', 'dev-mum', 'edit', s)).toEqual(refused('not-authorised:edit'));
  });

  it('batch: the owner\'s own device; in a child\'s vault also a guardian\'s device (a closing batch, spec 06 §4 batch row)', () => {
    expect(verdict(ctx(SAM, 'own'), 'batch', 'dev-sam', 'create')).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'batch', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(MUM, 'family'), 'batch', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(MUM, 'family'), 'batch', 'dev-dad', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(MUM, 'private'), 'batch', 'dev-mum', 'create')).toEqual(refused('wrong-tier'));
  });

  it('a replace on a type without an edit rule is refused', () => {
    expect(verdict(ctx(SAM, 'own'), 'batch', 'dev-sam', 'replace', state('batch', 'dev-sam'))).toEqual(
      refused('op-not-allowed:replace'),
    );
  });

  it('timestamp: owner, or a guardian for a child', () => {
    const s = state('timestamp', 'dev-sam');
    expect(verdict(ctx(SAM, 'own'), 'timestamp', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'timestamp', 'dev-ada', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(SAM, 'own'), 'timestamp', 'dev-dad', 'edit', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'timestamp', 'dev-ada', 'edit', s)).toEqual(refused('not-authorised:edit'));
    expect(verdict(ctx(MUM, 'family'), 'timestamp', 'dev-mum', 'edit', state('timestamp', 'dev-mum'))).toEqual(OK);
    expect(verdict(ctx(MUM, 'family'), 'timestamp', 'dev-dad', 'edit', state('timestamp', 'dev-mum'))).toEqual(
      refused('not-authorised:edit'),
    );
  });

  it('family: only the managing guardian, and only in their own family tier', () => {
    expect(verdict(ctx(MUM, 'family'), 'family', 'dev-mum', 'edit', state('family', 'dev-mum'))).toEqual(OK);
    expect(verdict(ctx(MUM, 'family'), 'family', 'dev-dad', 'edit', state('family', 'dev-mum'))).toEqual(
      refused('not-authorised:edit'),
    );
    expect(verdict(ctx(DAD, 'family'), 'family', 'dev-mum', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(SAM, 'own'), 'family', 'dev-mum', 'create')).toEqual(refused('wrong-tier'));
  });

  it('vault.config: guardian for a child, owner for an adult', () => {
    const s = state('vault.config', 'dev-mum');
    expect(verdict(ctx(SAM, 'keepers'), 'vault.config', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(SAM, 'keepers'), 'vault.config', 'dev-sam', 'create')).toEqual(refused('not-authorised:create'));
    expect(verdict(ctx(SAM, 'keepers'), 'vault.config', 'dev-dad', 'edit', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'vault.config', 'dev-mum', 'create')).toEqual(refused('wrong-tier'));
    expect(verdict(ctx(MUM, 'private'), 'vault.config', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(MUM, 'private'), 'vault.config', 'dev-dad', 'create')).toEqual(refused('not-authorised:create'));
  });

  it('portfolio: owner, or a guardian for a child; tombstone follows', () => {
    const s = state('portfolio', 'dev-sam');
    expect(verdict(ctx(SAM, 'own'), 'portfolio', 'dev-sam', 'create')).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'portfolio', 'dev-mum', 'edit', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'portfolio', 'dev-ada', 'edit', s)).toEqual(refused('not-authorised:edit'));
    expect(verdict(ctx(SAM, 'own'), 'portfolio', 'dev-dad', 'tombstone', s)).toEqual(OK);
    expect(verdict(ctx(SAM, 'own'), 'portfolio', 'dev-ada', 'tombstone', s)).toEqual(refused('not-authorised:tombstone'));
    expect(verdict(ctx(MUM, 'private'), 'portfolio', 'dev-mum', 'create')).toEqual(OK);
    expect(verdict(ctx(MUM, 'private'), 'portfolio', 'dev-dad', 'create')).toEqual(refused('not-authorised:create'));
  });

  it('refuses an unregistered type name instead of throwing', () => {
    const f = input('entry', 'dev-mum');
    const bad = { ...f, content: { ...f.content, type: 'toString' as FactType } };
    expect(authorityFor(ctx(MUM, 'private'))(bad, 'create', null)).toEqual(refused('unknown-type'));
  });
});

describe('purge: judged by the tombstone rule of the item being purged (spec 06 §4)', () => {
  const purge = input('purge', 'dev-sam');
  const as = (author: string): FoldInput => ({ ...purge, author, content: { ...purge.content, set: { item: 'aa'.repeat(16) } } });

  it('the generic path refuses a purge', () => {
    expect(verdict(ctx(MUM, 'private'), 'purge', 'dev-mum', 'create')).toEqual(refused('purge-needs-target'));
    expect(verdict(ctx(SAM, 'own'), 'purge', 'dev-mum', 'create')).toEqual(refused('purge-needs-target'));
  });

  it('types with no tombstone rule are never purgeable, not even by a guardian or the owner', () => {
    const policy = state('child.policy', 'dev-mum');
    const device = state('device', 'dev-dad');
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-sam'), policy)).toEqual(refused('op-not-allowed:tombstone'));
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-sam'), device)).toEqual(refused('op-not-allowed:tombstone'));
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-mum'), policy)).toEqual(refused('op-not-allowed:tombstone'));
    expect(authorisePurge(ctx(MUM, 'family'), as('dev-mum'), state('device', 'dev-mum'))).toEqual(refused('op-not-allowed:tombstone'));
    expect(authorisePurge(ctx(MUM, 'family'), as('dev-mum'), state('family', 'dev-mum'))).toEqual(refused('op-not-allowed:tombstone'));
  });

  it('entries: an adult owner may purge; in a child\'s vault only a guardian, never the child', () => {
    const entry = state('entry', 'dev-sam');
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-mum'), entry)).toEqual(OK);
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-sam'), entry)).toEqual(refused('not-authorised:tombstone'));
    const mine = state('entry', 'dev-mum');
    expect(authorisePurge(ctx(MUM, 'private'), as('dev-mum'), mine)).toEqual(OK);
    expect(authorisePurge(ctx(MUM, 'private'), as('dev-dad'), mine)).toEqual(refused('not-authorised:tombstone'));
  });

  it('a guardian may purge a child\'s project', () => {
    const project = state('project', 'dev-sam');
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-mum'), project)).toEqual(OK);
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-ada'), project)).toEqual(refused('not-authorised:tombstone'));
  });

  it('refuses an unknown device, a wrong tier, and a target type without a tombstone rule', () => {
    const project = state('project', 'dev-sam');
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-stranger'), project)).toEqual(refused('unknown-device'));
    expect(authorisePurge(ctx(SAM, 'keepers'), as('dev-mum'), project)).toEqual(refused('wrong-tier'));
    const batch = state('batch', 'dev-sam');
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-sam'), batch)).toEqual(refused('op-not-allowed:tombstone'));
  });

  it('refuses a fact that is not a purge, even one signed by an authorised author', () => {
    const entry = state('entry', 'dev-sam');
    const edit: FoldInput = { ...as('dev-mum'), content: { ...as('dev-mum').content, type: 'entry', op: 'edit' } };
    expect(authorisePurge(ctx(SAM, 'own'), edit, entry)).toEqual(refused('not-a-purge'));
  });

  it('refuses a purge that names a different item (or none)', () => {
    const entry = state('entry', 'dev-sam');
    const other = { ...as('dev-mum'), content: { ...as('dev-mum').content, set: { item: 'bb'.repeat(16) } } };
    const none = { ...as('dev-mum'), content: { ...as('dev-mum').content, set: {} } };
    expect(authorisePurge(ctx(SAM, 'own'), other, entry)).toEqual(refused('purge-target-mismatch'));
    expect(authorisePurge(ctx(SAM, 'own'), none, entry)).toEqual(refused('purge-target-mismatch'));
    expect(authorisePurge(ctx(SAM, 'own'), as('dev-mum'), entry)).toEqual(OK);
  });
});

describe('to-do takeover probe (fold + authority, child vault)', () => {
  const ITEM = 'aa'.repeat(16);
  const f = (id: string, l: string, op: FactContent['op'], author: string, set?: Record<string, unknown>): FoldInput => ({
    id, author, content: { v: 1, l, type: 'todo', item: ITEM, op, ...(set ? { set } : {}) },
  });

  it('a guardian create at l=10 beats a child create at l=9: the child cannot edit or tombstone', () => {
    const r = foldItem(
      [
        f('g1', '10', 'create', 'dev-mum', { title: 'Guardian title' }),
        f('s1', '9', 'create', 'dev-sam', { title: 'Forged' }),
        f('s2', '11', 'edit', 'dev-sam', { title: 'Taken over' }),
        f('s3', '12', 'tombstone', 'dev-sam'),
      ],
      authorityFor(ctx(SAM, 'own')),
    );
    expect(r.refused.map((x) => x.id)).toEqual(['s2', 's3']);
    expect(r.state?.fields).toEqual({ title: 'Guardian title' });
    expect(r.state?.tombstoned).toBe(false);
    expect(r.state?.createDevices).toEqual(['dev-sam', 'dev-mum']);
  });

  it('a child\'s own to-do (only child creates) stays editable and deletable by the child', () => {
    const r = foldItem(
      [f('s1', '1', 'create', 'dev-sam', { title: 'Mine' }), f('s2', '2', 'edit', 'dev-sam', { title: 'Mine, edited' }), f('s3', '3', 'tombstone', 'dev-sam')],
      authorityFor(ctx(SAM, 'own')),
    );
    expect(r.refused).toEqual([]);
    expect(r.state).toMatchObject({ fields: { title: 'Mine, edited' }, tombstoned: true });
  });
});

describe('to-do takeover (spec 06 §3 pre-pass)', () => {
  const ITEM = 'ab'.repeat(16);
  function todo(id: string, l: string, author: string, op: 'create' | 'edit' | 'tombstone', set?: Record<string, unknown>): FoldInput {
    const content: FactContent = { v: 1, l, type: 'todo', item: ITEM, op };
    if (set) content.set = set;
    return { id, author, content };
  }

  it('forged create and tombstone cannot take a guardian\'s to-do', () => {
    const auth = authorityFor(ctx(SAM, 'own'));
    const facts = [
      todo('g1', '10', 'dev-mum', 'create', { title: 'Tidy room' }),
      todo('s1', '8', 'dev-sam', 'create', { title: 'Nothing' }),
      todo('s2', '9', 'dev-sam', 'tombstone'),
    ];
    const r = foldItem(facts, auth);
    expect(r.state?.tombstoned).toBe(false);
    expect(r.state?.fields.title).toBe('Tidy room');
    expect(r.refused).toEqual([{ id: 's2', reason: 'not-authorised:tombstone' }]);
    expect(r.state?.createDevices).toEqual(['dev-sam', 'dev-mum']);
  });

  it('a create after a tombstone still counts as an author', () => {
    const auth = authorityFor(ctx(SAM, 'own'));
    const facts = [
      todo('s1', '1', 'dev-sam', 'create', { title: 'Mine' }),
      todo('s2', '2', 'dev-sam', 'tombstone'),
      todo('g1', '3', 'dev-mum', 'create', { title: 'Guardian' }),
    ];
    // The guardian's create comes after the tombstone, so the child's tombstone at l=2 is judged
    // against an author set that already contains the guardian (pre-pass): refused.
    const r = foldItem(facts, auth);
    expect(r.refused).toEqual([{ id: 's2', reason: 'not-authorised:tombstone' }]);
    expect(r.state?.tombstoned).toBe(false);
  });

  it('a child\'s own to-do stays editable by the child', () => {
    const auth = authorityFor(ctx(SAM, 'own'));
    const facts = [todo('s1', '1', 'dev-sam', 'create', { title: 'Mine' }), todo('s2', '2', 'dev-sam', 'edit', { title: 'Still mine' })];
    expect(foldItem(facts, auth).state?.fields.title).toBe('Still mine');
  });
});

describe('a lone tombstone (spec 06 §3: judged against the pre-pass creators)', () => {
  const ITEM = 'ac'.repeat(16);
  function todo(id: string, l: string, author: string, op: 'create' | 'tombstone', set?: Record<string, unknown>): FoldInput {
    const content: FactContent = { v: 1, l, type: 'todo', item: ITEM, op };
    if (set) content.set = set;
    return { id, author, content };
  }

  it('an owner\'s lone tombstone ends the item: a later create is ignored', () => {
    const r = foldItem([todo('c2', '5', 'dev-mum', 'create', { title: 'Back again' }), todo('t', '3', 'dev-mum', 'tombstone')], authorityFor(ctx(MUM, 'private')));
    expect(r.state).toMatchObject({ tombstoned: true, fields: {}, factIds: ['t'], lastL: '3', createDevices: ['dev-mum'] });
    expect(r.ignored).toEqual(['c2']);
    expect(r.held).toEqual([]);
    expect(r.refused).toEqual([]);
  });

  it('a child\'s lone tombstone cannot end a to-do a guardian created later in l order: refused, the item lives', () => {
    const r = foldItem([todo('s1', '1', 'dev-sam', 'tombstone'), todo('g1', '2', 'dev-mum', 'create', { title: 'Tidy room' })], authorityFor(ctx(SAM, 'own')));
    expect(r.refused).toEqual([{ id: 's1', reason: 'not-authorised:tombstone' }]);
    expect(r.state).toMatchObject({ tombstoned: false, fields: { title: 'Tidy room' }, creatorFactId: 'g1', createDevices: ['dev-mum'] });
    expect(r.held).toEqual([]);
    expect(r.ignored).toEqual([]);
  });

  it('an adult\'s lone tombstone from a device that is not the owner\'s is refused', () => {
    const r = foldItem([todo('t', '1', 'dev-dad', 'tombstone')], authorityFor(ctx(MUM, 'private')));
    expect(r.refused).toEqual([{ id: 't', reason: 'not-authorised:tombstone' }]);
    expect(r.state).toBeNull();
    const withLater = foldItem([todo('t', '1', 'dev-dad', 'tombstone'), todo('c', '2', 'dev-mum', 'create', { title: 'Mine' })], authorityFor(ctx(MUM, 'private')));
    expect(withLater.refused).toEqual([{ id: 't', reason: 'not-authorised:tombstone' }]);
    expect(withLater.state).toMatchObject({ tombstoned: false, fields: { title: 'Mine' } });
  });
});

describe('tombstoneCreatorFree (spec 05 §7 condition 2: no later create can overturn it)', () => {
  it("a child's to-do: only a guardian's device, whatever the creators; the child never", () => {
    expect(tombstoneCreatorFree(ctx(SAM, 'own'), 'todo', 'dev-mum')).toBe(true);
    expect(tombstoneCreatorFree(ctx(SAM, 'own'), 'todo', 'dev-dad')).toBe(true);
    // The child's own tombstone passes while no guardian created the item, but a guardian's create can still overturn it.
    expect(decide(ctx(SAM, 'own'), 'todo', 'dev-sam', 'tombstone', state('todo', 'dev-sam'))).toBe(true);
    expect(tombstoneCreatorFree(ctx(SAM, 'own'), 'todo', 'dev-sam')).toBe(false);
  });

  it("an adult's to-do: the owner only", () => {
    expect(tombstoneCreatorFree(ctx(MUM, 'private'), 'todo', 'dev-mum')).toBe(true);
    expect(tombstoneCreatorFree(ctx(MUM, 'private'), 'todo', 'dev-dad')).toBe(false);
  });

  it('other types use their own tombstone rule', () => {
    expect(tombstoneCreatorFree(ctx(SAM, 'own'), 'entry', 'dev-mum')).toBe(true);
    expect(tombstoneCreatorFree(ctx(SAM, 'own'), 'entry', 'dev-sam')).toBe(false);
    expect(tombstoneCreatorFree(ctx(MUM, 'private'), 'entry', 'dev-mum')).toBe(true);
    expect(tombstoneCreatorFree(ctx(SAM, 'keepers'), 'entry.concern', 'dev-dad')).toBe(true);
    expect(tombstoneCreatorFree(ctx(MUM, 'private'), 'portfolio', 'dev-mum')).toBe(true);
  });

  it('false for a type with no tombstone rule, purge itself, an unknown device or a wrong tier', () => {
    expect(tombstoneCreatorFree(ctx(MUM, 'private'), 'settings', 'dev-mum')).toBe(false);
    expect(tombstoneCreatorFree(ctx(MUM, 'private'), 'purge', 'dev-mum')).toBe(false);
    expect(tombstoneCreatorFree(ctx(MUM, 'private'), 'todo', 'dev-stranger')).toBe(false);
    expect(tombstoneCreatorFree(ctx(MUM, 'own'), 'todo', 'dev-mum')).toBe(false);
  });
});
