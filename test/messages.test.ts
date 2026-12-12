import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { m } from '../src/lib/paraglide/messages.js';
import { activeStyle, createStyleSource, DEFAULT_STYLE, isStyle, STYLES } from '../src/lib/ui/style.js';
import { createT, t } from '../src/lib/ui/t.js';

// Spec 13 §5: these namespaces carry a variant for every style; every other namespace is a plain string.
const STYLE_BEARING = ['log.', 'entry.', 'timeline.', 'prompt.', 'tree.', 'ai.style.', 'session.'];
// The plan's required namespaces (M2 Task 12). `tree.*` and `ai.style.*` arrive with M3.
const SEEDED = [
  'log.', 'entry.', 'timeline.', 'session.', 'prompt.', 'common.', 'nav.', 'setup.', 'plan.', 'settings.',
  'lock.', 'profile.', 'media.', 'errors.', 'sync.', 'backup.',
];
// Messages that may read the same in every style. Empty: a style-bearing message that never differs belongs in a plain namespace.
const SAME_IN_EVERY_STYLE: string[] = [];

// Spec 13 §2, "Style-dependent words": a plain message must not name log items, the log or the timeline, because a Work log person reads "notes"
// where a Journal person reads "entries". The core vocabulary of the three styles (log, entry, timeline), plus the neutral stored words.
const STYLE_WORDS = [
  /\bentr(?:y|ies)\b/i,
  /\blog\b/i, /\blogs\b/i, /\bcaptain\b/i, /\bjournals?\b/i, /\bwork log\b/i,
  /\btimeline\b/i, /\bvoyages?\b/i, /\bstor(?:y|ies)\b/i,
  /\bnotes?\b/i,
  // "record" as a noun only: the verb ("can't record", "records the device") is not a log item.
  /\b(?:a|an|the|this|that|its|their|your|first|every|each|one|no|any|new|own|of|per) records?\b/i,
];
// "note" and "record" also have other meanings in the app. These phrases are not about log items and are removed before the check.
// "no record of sending": a device's own knowledge of what it sent (setup.device.pending.unsent, the owner's wording).
const NOT_LOG_ITEMS = [/family(?:'s)?(?: first)? records?/gi, /\bvoice notes?\b/gi, /\bprivate notes\b/gi, /\bRecord a\b/g, /\brecords? (?:a|your)\b/gi, /\bno record of sending\b/gi];
// The style picker lists all three styles by name, and a project's own notes field is not a log item.
const NAMES_NOT_LOG_ITEMS_KEYS = ['setup.style.captain.name', 'setup.style.captain.sample', 'setup.style.journal.name', 'setup.style.worklog.name', 'plan.notes'];

const settings = JSON.parse(readFileSync('project.inlang/settings.json', 'utf8')) as { locales: string[] };
const isStyleBearing = (key: string) => STYLE_BEARING.some((ns) => key.startsWith(ns));
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();

type Variant = { declarations?: string[]; selectors?: string[]; match?: Record<string, string> };

describe.each(settings.locales)('style coverage (13 §5, 16 §8): %s', (locale) => {
  const catalogue = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')) as Record<string, unknown>;
  const entries = Object.entries(catalogue).filter(([key]) => key !== '$schema');

  it('has messages', () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  it('every style-bearing message selects on style and has exactly one variant per style', () => {
    const bad: string[] = [];
    for (const [key, value] of entries.filter(([k]) => isStyleBearing(k))) {
      const variants = value as Variant[];
      const ok =
        Array.isArray(variants) &&
        variants.length === 1 &&
        JSON.stringify(variants[0]?.selectors) === JSON.stringify(['style']) &&
        variants[0]?.declarations?.includes('input style') === true &&
        JSON.stringify(Object.keys(variants[0]?.match ?? {}).sort()) ===
          JSON.stringify(STYLES.map((s) => `style=${s}`).sort()) &&
        Object.values(variants[0]?.match ?? {}).every((text) => typeof text === 'string' && text.trim() !== '');
      if (!ok) bad.push(key);
    }
    expect(bad).toEqual([]);
  });

  it('every variant of a style-bearing message uses the same placeholders, all declared', () => {
    const bad: string[] = [];
    for (const [key, value] of entries.filter(([k]) => isStyleBearing(k))) {
      const variant = (value as Variant[])[0];
      const sets = Object.values(variant?.match ?? {}).map((text) => placeholders(text).join(','));
      const declared = (variant?.declarations ?? []).map((d) => d.replace(/^input /, ''));
      const used = placeholders(Object.values(variant?.match ?? {}).join(' '));
      if (new Set(sets).size > 1 || used.some((p) => !declared.includes(p!))) bad.push(key);
    }
    expect(bad).toEqual([]);
  });

  it('every other message is a plain string with no variants', () => {
    const bad = entries.filter(([k, v]) => !isStyleBearing(k) && typeof v !== 'string').map(([k]) => k);
    expect(bad).toEqual([]);
  });

  it('no plain message uses a style-dependent word (13 §2: log entry / entry / note, voyage / story / record, Captain\'s Log / Journal / Work log)', () => {
    const bad: string[] = [];
    for (const [key, value] of entries.filter(([k]) => !isStyleBearing(k))) {
      if (typeof value !== 'string' || NAMES_NOT_LOG_ITEMS_KEYS.includes(key)) continue;
      if (key === 'solo.setupRecord') {
        expect(value).toBe('Writing your first record.');
        continue;
      }
      let text = value;
      for (const phrase of NOT_LOG_ITEMS) text = text.replace(phrase, ' ');
      const hit = STYLE_WORDS.find((w) => w.test(text));
      if (hit) bad.push(`${key}: ${hit}`);
    }
    expect(bad).toEqual([]);
  });

  it('seeds every namespace the plan names', () => {
    for (const ns of SEEDED) expect(entries.some(([k]) => k.startsWith(ns)), ns).toBe(true);
  });

  it('every message id is a namespace.name pair of lower camel case words', () => {
    const bad = entries.map(([k]) => k).filter((k) => !/^[a-z]+(\.[a-z][A-Za-z0-9]*)+$/.test(k));
    expect(bad).toEqual([]);
  });
});

describe('compiled messages (catches a silently missing plugin, Task 0 finding)', () => {
  const catalogue = JSON.parse(readFileSync('messages/en-GB.json', 'utf8')) as Record<string, unknown>;
  const styledKeys = Object.keys(catalogue).filter(isStyleBearing);

  it('a three-variant message renders three different strings', () => {
    const rendered = STYLES.map((style) => m['session.begin']({ style }));
    expect(rendered).toEqual(["Begin log", "Start writing", "New note"]);
    expect(new Set(rendered).size).toBe(3);
  });

  it('every style-bearing message renders three different strings, none of them its own key', () => {
    const bad: string[] = [];
    for (const key of styledKeys) {
      const fn = (m as unknown as Record<string, (i: object) => string>)[key]!;
      const inputs = { name: 'Sam' };
      const out = STYLES.map((style) => fn({ ...inputs, style }));
      if (out.includes(key)) bad.push(`${key} (key returned)`);
      else if (new Set(out).size !== 3 && !SAME_IN_EVERY_STYLE.includes(key)) bad.push(key);
    }
    expect(styledKeys.length).toBeGreaterThan(20);
    expect(bad).toEqual([]);
  });

  it('plain messages render one fixed string whatever the style', () => {
    const out = STYLES.map((style) => (m['common.save'] as (i: object) => string)({ style }));
    expect(out).toEqual(['Save', 'Save', 'Save']);
  });

  it('proves the failure mode: an unmatched style returns the message key', () => {
    const fn = m['session.begin'] as unknown as (i: object) => string;
    expect(fn({ style: 'pirate' })).toBe('session.begin');
  });
});

describe('t(): the style wrapper (13 §5)', () => {
  it('defaults to journal until a style is set', () => {
    expect(DEFAULT_STYLE).toBe('journal');
    expect(createT(createStyleSource())("session.begin")).toBe('Start writing');
  });

  it('follows the injected style source', () => {
    const source = createStyleSource('captain');
    const tt = createT(source);
    expect(tt('session.closing')).toBe('Log entry recorded, Captain.');
    source.set('worklog');
    expect(tt('session.closing')).toBe('Saved.');
    source.set('journal');
    expect(tt('session.closing')).toBe('Thanks for sharing that.');
  });

  it('the app-wide source drives the exported t', () => {
    activeStyle.set('captain');
    expect(t('timeline.name')).toBe('Voyage');
    activeStyle.set('worklog');
    expect(t('timeline.name')).toBe('Record');
    activeStyle.set(undefined);
    expect(t('timeline.name')).toBe('Story');
  });

  it('passes params through, in every style', () => {
    const source = createStyleSource('captain');
    const tt = createT(source);
    expect(tt('log.person', { name: 'Sam' })).toBe("Sam's Captain's Log");
    source.set('worklog');
    expect(tt('log.person', { name: 'Sam' })).toBe("Sam's work log");
    expect(tt('plan.due', { date: 'Friday' })).toBe('Due Friday');
  });

  it.each([undefined, null, '', 'pirate', 'Captain', 42, {}, ['captain']])(
    'never passes an unknown style (%j) to Paraglide: it falls back to the default, not the key',
    (bad) => {
      const out = createT({ get: () => bad })('session.begin');
      expect(out).toBe('Start writing');
      expect(out).not.toBe('session.begin');
    },
  );

  it('params cannot override the style', () => {
    const tt = createT(createStyleSource('captain'));
    const sneaky = { name: 'Sam', style: 'worklog' } as unknown as { name: string };
    expect(tt('log.person', sneaky)).toBe("Sam's Captain's Log");
  });

  it('is typed: ids are checked, required params are required and style is not a param', () => {
    const tt = createT(createStyleSource());
    // Never run: these only have to fail to compile.
    const _types = () => {
      // @ts-expect-error unknown message id
      tt('nope.missing');
      // @ts-expect-error log.person needs a name
      tt('log.person');
      // @ts-expect-error components cannot pass style
      tt('log.person', { name: 'Sam', style: 'captain' });
    };
    expect(_types).toBeTypeOf('function');
  });

  it('a style source refuses to hold an unknown value', () => {
    const source = createStyleSource('pirate');
    expect(source.get()).toBe('journal');
    source.set('captain');
    source.set('Worklog');
    expect(source.get()).toBe('journal');
    expect(isStyle('worklog')).toBe(true);
    expect(isStyle('Worklog')).toBe(false);
  });

  it('notifies subscribers on change only, and stops after unsubscribe', () => {
    const source = createStyleSource();
    const seen: string[] = [];
    const stop = source.subscribe((s) => seen.push(s));
    source.set('journal');
    source.set('captain');
    stop();
    source.set('worklog');
    expect(seen).toEqual(['journal', 'captain']);
  });
});
