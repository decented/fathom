import { describe, expect, it } from 'vitest';
import type { Service } from '../core/facts/connection';
import { childRoute, withheldSentences } from '../ui/settings/model-access';
import {
  childWhy,
  familyWhy,
  permitted,
  presetEndpoint,
  presets,
  verifiedEndpoint,
  type Choice,
} from './models';
import { ageYears } from './child-policy';

// The rules before they became data (spec 12 §3): a boolean per preset for an adult in a family with children, and a hard-coded child route.
// Frozen here as the reference outcome, so the data-driven code is proved to change nothing about who may use which provider.
const LEGACY_FAMILY: Record<string, boolean> = {
  openai: true, anthropic: true, mistral: true, huggingface: true, deepinfra: true,
  google: false, groq: false, openrouter: false, xai: false, deepseek: false, together: false, fireworks: false, cerebras: false, cohere: false,
};
function legacyPermitted(service: Service, family: boolean, via?: string): boolean {
  try {
    verifiedEndpoint(service);
  } catch {
    return false;
  }
  if (!family || service.kind !== 'cloud') return true;
  if (service.provider === 'huggingface' && via !== undefined) return via === 'deepinfra';
  return service.provider === 'custom' || LEGACY_FAMILY[service.provider] === true;
}
function legacyChildRoute(ref: Pick<Choice, 'kind' | 'provider' | 'via'>, age: number): boolean {
  if (ref.kind !== 'cloud') return true;
  if (ref.provider === 'huggingface') return age >= 13 && ref.via === 'deepinfra';
  if (ref.via !== 'direct') return false;
  if (ref.provider === 'anthropic' || ref.provider === 'deepinfra') return true;
  return age >= 13 && ref.provider === 'openai';
}

const today = '2026-12-01';
const birthAt = (age: number) => `${2026 - age}-12`;
const vias = [undefined, 'direct', 'auto', 'deepinfra', 'groq'] as const;
const cloud = (provider: string): Service => ({
  kind: 'cloud',
  provider,
  endpoint: provider === 'custom' ? 'https://reader.example/v1' : presetEndpoint(presets.find((p) => p.id === provider)!),
  token: 'fixture-only',
});
const providers = [...presets.map((p) => p.id), 'custom'];
const choiceOf = (provider: string, kind: Choice['kind'], via: string) =>
  ({ connection: '0'.repeat(32), kind, provider, endpoint: 'https://x.example/v1', model: 'm', via }) as Choice;

describe('preset data (spec 12 §3)', () => {
  it('uses the spec vocabulary for every preset and records no terms dates until the terms are reviewed', () => {
    for (const p of presets) {
      expect(['allowed_with_safeguards', 'conditional', 'barred']).toContain(p.minors);
      expect(['allowed', 'needs_zdr', 'barred', 'no_clause']).toContain(p.under_13);
      expect(Object.keys(p).sort()).toEqual(['host', 'id', 'minors', 'name', 'path', 'under_13']);
    }
    expect(new Set(presets.map((p) => p.id)).size).toBe(presets.length);
  });
  it('records an under-13 value no looser than the minors value', () => {
    for (const p of presets.filter((p) => p.minors !== 'allowed_with_safeguards'))
      expect(p.under_13, p.id).toBe('barred');
  });
});

describe('data-driven rules give exactly the outcomes of the rules they replaced', () => {
  it('has a reference outcome for every preset', () => {
    expect(Object.keys(LEGACY_FAMILY).sort()).toEqual(presets.map((p) => p.id).sort());
  });
  it.each(providers)('%s: an adult alone, and an adult in a family with children, on every route', (provider) => {
    for (const via of vias) {
      for (const family of [false, true])
        expect(permitted(cloud(provider), family, true, via), `${provider} family=${family} via=${via}`).toBe(
          legacyPermitted(cloud(provider), family, via),
        );
      expect(permitted(cloud(provider), true, false, via)).toBe(false);
    }
  });
  it('a network-server service is never withheld from an adult, alone or in a family with children, and a non-guardian never gets one', () => {
    const service: Service = { kind: 'lan', provider: 'custom', endpoint: 'https://' + [10, 1, 2, 3].join('.') + '/v1' };
    for (const family of [false, true]) {
      expect(permitted(service, family, true), `family=${family}`).toBe(true);
      expect(permitted(service, family, false), `family=${family} non-guardian`).toBe(false);
    }
  });
  it.each(providers)('%s: a child aged 0, 12, 13 and 17, and one of unknown age', (provider) => {
    for (const via of ['direct', 'auto', 'deepinfra', 'groq', 'pinned-other'])
      for (const kind of ['cloud', 'lan', 'device'] as const) {
        const ref = choiceOf(provider, kind, via);
        for (const age of [0, 12, 13, 17])
          expect(childRoute(ref, birthAt(age), today), `${provider} ${kind} ${via} age ${age}`).toBe(
            legacyChildRoute(ref, age),
          );
        expect(childRoute(ref, 'unreadable', today), `${provider} ${kind} ${via} unknown age`).toBe(
          legacyChildRoute(ref, 0),
        );
      }
  });
  it('the child ages used are the ages they say', () => {
    for (const age of [0, 12, 13, 17]) expect(ageYears(birthAt(age), today)).toBe(age);
  });
});

describe('preset filtering (spec 16 §8, spec 12 §3)', () => {
  const offeredToFamily = presets.filter((p) => familyWhy(p.id) === null).map((p) => p.id);
  it('offers no preset with minors barred to a family with children, and not Google', () => {
    expect(presets.filter((p) => p.minors === 'barred').map((p) => p.id)).toContain('google');
    for (const p of presets.filter((p) => p.minors === 'barred')) {
      expect(familyWhy(p.id)).toBe('family');
      expect(permitted(cloud(p.id), true, true)).toBe(false);
    }
    expect(offeredToFamily).not.toContain('google');
    expect(permitted(cloud('google'), true, true)).toBe(false);
    expect(permitted(cloud('google'), false, true)).toBe(true);
    expect(permitted(cloud('custom'), true, true)).toBe(true);
  });
  it('gives an under-13 only Anthropic, DeepInfra and a local model', () => {
    const under13 = presets.filter((p) => childWhy(p.id, p.id === 'huggingface' ? 'deepinfra' : 'direct', 12) === null);
    expect(under13.map((p) => p.id).sort()).toEqual(['anthropic', 'deepinfra']);
    for (const p of under13) expect(['allowed', 'no_clause']).toContain(p.under_13);
    expect(childRoute(choiceOf('custom', 'cloud', 'direct'), birthAt(12), today)).toBe(false);
    for (const kind of ['lan', 'device'] as const)
      expect(childRoute(choiceOf('custom', kind, 'direct'), birthAt(12), today)).toBe(true);
  });
  it('gives a 13 to 17-year-old those and OpenAI, and Hugging Face only through DeepInfra', () => {
    const teen = presets.filter((p) => childWhy(p.id, p.id === 'huggingface' ? 'deepinfra' : 'direct', 13) === null);
    expect(teen.map((p) => p.id).sort()).toEqual(['anthropic', 'deepinfra', 'huggingface', 'openai']);
    expect(childWhy('huggingface', 'auto', 17)).toBe('childRoute');
  });
  it('gives every withheld service a reason, by reason', () => {
    expect(childWhy('google', 'direct', 17)).toBe('family');
    expect(childWhy('mistral', 'direct', 17)).toBe('conditional');
    expect(childWhy('openai', 'direct', 12)).toBe('needsZdr');
    expect(childWhy('huggingface', 'deepinfra', 12)).toBe('under13');
    expect(childWhy('custom', 'direct', 17)).toBe('custom');
    expect(childWhy('anthropic', 'auto', 17)).toBe('childRoute');
    expect(familyWhy('huggingface', 'auto')).toBe('familyRoute');
    expect(familyWhy('huggingface', 'deepinfra')).toBeNull();
    expect(familyWhy('unknown-provider')).toBe('family');
  });
});

describe('each withheld case gets the sentence that describes it, and none claims anything about terms', () => {
  const name = (id: string) => presets.find((p) => p.id === id)!.name;
  const sentence = (reason: ReturnType<typeof childWhy>, id = 'x') => withheldSentences(reason ? [{ reason, name: name(id) }] : []);
  const cases: [string, ReturnType<typeof childWhy>, string, RegExp][] = [
    ['Google in a family', familyWhy('google'), 'google', /^Fathom doesn't offer Google Gemini in a family with children, because it hasn't confirmed they are suitable for children\.$/],
    ['Groq for a teenager', childWhy('groq', 'direct', 17), 'groq', /^Fathom doesn't offer GroqCloud in a family with children,/],
    ['Mistral for a teenager', childWhy('mistral', 'direct', 17), 'mistral', /^Fathom doesn't offer Mistral to children yet, because it hasn't checked their conditions for young people\.$/],
    ['OpenAI under 13', childWhy('openai', 'direct', 12), 'openai', /^Fathom doesn't offer OpenAI to children under 13\.$/],
    ['Hugging Face under 13', childWhy('huggingface', 'deepinfra', 12), 'huggingface', /^Fathom doesn't offer Hugging Face to children under 13\.$/],
    ['custom hosted for a child', childWhy('custom', 'direct', 17), 'openai', /^Fathom doesn't offer a custom hosted service to children\. Children can use a model on their own device or your network\.$/],
    ['Hugging Face automatic route for a teenager', childWhy('huggingface', 'auto', 17), 'huggingface', /^Fathom offers this to children only through the provider's own route, or Hugging Face through DeepInfra,/],
    ['Hugging Face pinned to another route for a teenager', childWhy('huggingface', 'together', 17), 'huggingface', /^Fathom offers this to children only through the provider's own route, or Hugging Face through DeepInfra,/],
    ['Hugging Face automatic route in a family', familyWhy('huggingface', 'auto'), 'huggingface', /^In a family with children, Fathom offers Hugging Face only through its DeepInfra route, which names who processes the data\.$/],
    ['Hugging Face pinned to another route in a family', familyWhy('huggingface', 'together'), 'huggingface', /^In a family with children, Fathom offers Hugging Face only through its DeepInfra route,/],
  ];
  it.each(cases)('%s', (_name, reason, id, expected) => {
    const found = sentence(reason, id);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(expected);
    expect(found[0]).not.toMatch(/\bterms?\b/i);
  });
  it('shows nothing for an allowed case and one sentence for two providers withheld for the same reason', () => {
    expect(sentence(childWhy('anthropic', 'direct', 12), 'anthropic')).toEqual([]);
    const both = withheldSentences([
      { reason: 'needsZdr', name: 'OpenAI' },
      { reason: 'under13', name: 'Hugging Face' },
    ]);
    expect(both).toEqual(["Fathom doesn't offer OpenAI, Hugging Face to children under 13."]);
  });
});
