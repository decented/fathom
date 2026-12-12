import { describe, expect, it, vi } from 'vitest';
import { REPO_ROOT, mentionedIds, readMessageIds, withRegistration } from '../../../scripts/message-registry.mjs';
import { lookup } from './catalogue';
import { t } from './t';

const ids = readMessageIds(`${REPO_ROOT}messages/en-GB.json`);

describe('message registry', () => {
  it('finds ids written as whole string literals', () => {
    expect(mentionedIds(`t('common.save'); t("common.cancel"); t(\`common.back\`); const x = 'common.savex'; // common.next`, ids)).toEqual(['common.back', 'common.cancel', 'common.save']);
  });

  it('finds every id under a literal prefix that continues with an interpolation or a plus', () => {
    const tree = mentionedIds('`tree.${band}.${id}.question`', ids);
    expect(tree.length).toBeGreaterThan(50);
    expect(tree.every((id) => id.startsWith('tree.'))).toBe(true);
    expect(mentionedIds("t(`calendar.view.${mode}`)", ids)).toEqual(ids.filter((id) => id.startsWith('calendar.view.')).sort());
    expect(mentionedIds("t('guidance.choice.' + id)", ids)).toEqual(ids.filter((id) => id.startsWith('guidance.choice.')).sort());
  });

  it('ignores strings that are not message ids', () => {
    expect(mentionedIds("const a = 'common'; const b = 'hello.world'; const c = `x.${y}`", ids)).toEqual([]);
  });

  it('adds the registering imports on the first line, so line numbers stay put', () => {
    const out = withRegistration('const a = 1;\nconst b = 2;', false, ['common.save', 'nav.today']);
    expect(out).toBe('import "virtual:fathom-message/common.save";import "virtual:fathom-message/nav.today";const a = 1;\nconst b = 2;');
    expect(withRegistration('const a = 1;', false, [])).toBeNull();
  });

  it('adds them inside the first script of a Svelte component', () => {
    const out = withRegistration('<script lang="ts">\n  let a = 1;\n</script>\n<p>x</p>', true, ['common.save']);
    expect(out).toBe('<script lang="ts">import "virtual:fathom-message/common.save";\n  let a = 1;\n</script>\n<p>x</p>');
  });

  it('registers what a module names, and refuses an id nothing registered', () => {
    expect(t('common.save')).toBe('Save');
    expect(() => lookup('no.such.message')).toThrow(/not registered/);
  });

  it('in production renders the id for an unregistered message and reports it once per id', () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(lookup('no.such.production.message', true)({ style: 'journal' })).toBe('no.such.production.message');
      expect(lookup('no.such.production.message', true)({})).toBe('no.such.production.message');
      expect(report).toHaveBeenCalledTimes(1);
      expect(String(report.mock.calls[0]?.[0])).toMatch(/no\.such\.production\.message.*not registered/);
      lookup('another.missing.message', true);
      expect(report).toHaveBeenCalledTimes(2);
      expect(lookup('common.save', true)({ style: 'journal' })).toBe('Save');
    } finally {
      report.mockRestore();
    }
  });

  it('t() does not throw in a production build for an unregistered id, and throws in tests and dev', () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => (t as (id: string) => string)('no.such.t.message')).toThrow(/not registered/);
      vi.stubEnv('PROD', true);
      expect((t as (id: string) => string)('no.such.t.message')).toBe('no.such.t.message');
      expect(report).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      report.mockRestore();
    }
  });
});
