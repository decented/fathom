import { isPlainObject } from '../core/facts/content';
import { endpointScope, SYSTEM_OCR, validService, type Service } from '../core/facts/connection';
import catalogue from './presets.json';

/** Spec 12 §3 vocabulary. `terms_url` and `terms_checked` are not recorded yet: no one has reviewed the providers' terms (docs/m6-ai.md). */
export type Minors = 'allowed_with_safeguards' | 'conditional' | 'barred';
export type UnderThirteen = 'allowed' | 'needs_zdr' | 'barred' | 'no_clause';
export interface Preset {
  id: string;
  name: string;
  host: string;
  path: string;
  minors: Minors;
  under_13: UnderThirteen;
}
export const presets: readonly Preset[] = catalogue as readonly Preset[];
export const presetFor = (id: string) => presets.find((p) => p.id === id);
export const presetEndpoint = (p: Preset) => 'https://' + p.host + p.path;
export type Capability = 'vision' | 'text' | 'audio';
export const featureInputs = {
  event_read: 'vision',
  log_turn: 'text',
  entry_wrap: 'text',
  transcribe: 'audio',
} as const;
export type ModelFeature = keyof typeof featureInputs;
export interface Model {
  id: string;
  capabilities: Capability[];
  via: string;
  probe?: boolean;
}
export interface Choice {
  connection: string;
  kind: Service['kind'];
  provider: string;
  endpoint: string;
  model: string;
  via: string;
}
export interface Selection {
  primary: Choice;
  fallback?: Choice;
}
export interface Account {
  id: string;
  label: string;
  service: Service;
  revision: string;
}

export function verifiedEndpoint(service: Service): string {
  if (!validService(service)) throw new Error('Invalid connection');
  if (service.provider === SYSTEM_OCR) return service.endpoint;
  const url = new URL(service.endpoint);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[%\\]/.test(service.endpoint)
  )
    throw new Error('Invalid endpoint');
  const host = url.hostname;
  const preset = presetFor(service.provider);
  const base = url.href.replace(/\/$/, '');
  if (
    service.kind === 'cloud' &&
    ((service.provider !== 'custom' && (!preset || base !== presetEndpoint(preset))) ||
      (service.provider === 'custom' && presets.some((p) => host === p.host)))
  )
    throw new Error('Wrong provider');
  return base;
}

/** Why a hosted service is withheld. Each reason has its own plain sentence in the messages (`models.why*`). */
export type Withheld = 'family' | 'familyRoute' | 'conditional' | 'needsZdr' | 'under13' | 'custom' | 'childRoute';
export const CHILD_AGE_CLOUD = 13;
const HUB = 'huggingface';
const HUB_SAFE_ROUTE = 'deepinfra';

/**
 * Hosted services for an adult in a family with children (spec 12 §3): every preset except `minors: barred`. Hugging Face's automatic routing
 * chooses the processor, so only its pinned DeepInfra route is allowed. A custom endpoint is the operator's own.
 */
export function familyWhy(provider: string, via?: string): Withheld | null {
  if (provider === 'custom') return null;
  const preset = presetFor(provider);
  if (!preset || preset.minors === 'barred') return 'family';
  if (provider === HUB && via !== undefined && via !== HUB_SAFE_ROUTE) return 'familyRoute';
  return null;
}

/**
 * Hosted services for a child. `allowed_with_safeguards` is the only `minors` value a child is offered (`conditional` waits for a review of its
 * conditions, stricter than spec 12 §3). Under 13 also needs `under_13` of `allowed` or `no_clause`. The route is checked last: a direct route, or
 * Hugging Face pinned to DeepInfra. Local and network servers are not hosted and are never withheld here.
 */
export function childWhy(provider: string, via: string, age: number): Withheld | null {
  if (provider === 'custom') return 'custom';
  const preset = presetFor(provider);
  if (!preset || preset.minors === 'barred') return 'family';
  if (preset.minors === 'conditional') return 'conditional';
  if (age < CHILD_AGE_CLOUD) {
    if (preset.under_13 === 'needs_zdr') return 'needsZdr';
    if (preset.under_13 === 'barred') return 'under13';
  }
  return via === (provider === HUB ? HUB_SAFE_ROUTE : 'direct') ? null : 'childRoute';
}

export function permitted(service: Service, family: boolean, guardian: boolean, via?: string): boolean {
  if (!guardian) return false;
  try {
    verifiedEndpoint(service);
  } catch {
    return false;
  }
  if (!family || service.kind !== 'cloud') return true;
  return familyWhy(service.provider, via) === null;
}

/** The OS text recogniser accepts pixels only. A number-card probe verifies image input only. */
export function readsCalendarSource(model: Model, input: 'text' | 'vision'): boolean {
  return model.capabilities.includes(input) || (input === 'vision' && model.probe === true && !model.capabilities.includes('text'));
}

export function choice(account: Account, model: Model): Choice {
  const { kind, endpoint, provider } = account.service;
  return { connection: account.id, kind, endpoint, provider, model: model.id, via: model.via };
}

export function isChoice(v: unknown): v is Choice {
  return (
    isPlainObject(v) &&
    Object.keys(v).length === 6 &&
    typeof v.connection === 'string' &&
    /^[\da-f]{32}$/.test(v.connection) &&
    ['device', 'lan', 'cloud'].includes(String(v.kind)) &&
    typeof v.provider === 'string' &&
    /^[a-z0-9-]{1,48}$/.test(v.provider) &&
    typeof v.endpoint === 'string' &&
    v.endpoint.length <= 2048 &&
    !!endpointScope(v.endpoint) &&
    validModelId(v.model) &&
    validRoute(v.via)
  );
}
export function validModelId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_.:/@-]{0,255}$/i.test(id);
}
function validRoute(via: unknown): via is string {
  return typeof via === 'string' && /^[a-z0-9-]{1,80}$/.test(via);
}
export function resolveChoice(ref: Choice, accounts: Account[], family: boolean, guardian: boolean) {
  return accounts.find(
    (a) =>
      a.id === ref.connection &&
      a.service.kind === ref.kind &&
      a.service.endpoint === ref.endpoint &&
      a.service.provider === ref.provider &&
      permitted(a.service, family, guardian, ref.via),
  );
}

/** Services using the multipart transcription endpoint at the stored credential destination. */
export function transcriptionEndpoint(provider: string) {
  return ['openai','groq','mistral','together','custom','llama-cpp'].includes(provider);
}

export function modelList(raw: unknown, provider: string): Model[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.data)) throw new Error('Missing catalogue');
  const models: Model[] = [];
  for (const entry of raw.data.slice(0, 5000)) {
    if (!isPlainObject(entry) || !validModelId(entry.id)) continue;
    const id = entry.id;
    const arch = isPlainObject(entry.architecture) ? entry.architecture : {};
    const inputs = Array.isArray(arch.input_modalities) ? arch.input_modalities : [];
    const caps = isPlainObject(entry.capabilities) ? entry.capabilities : {};
    const knownVision =
      (provider === 'groq' &&
        ['qwen/qwen3.8-27b', 'meta-models/muse-spark-open', 'meta-llama/llama-4-scout-17b-16e-instruct'].includes(
          id,
        )) ||
      (provider === 'openai' &&
        /^(?:gpt-4o(?:-mini)?|gpt-4\.1(?:-mini|-nano)?|gpt-5(?:-mini|-nano)?)(?:-\d{4}-\d\d-\d\d)?$/.test(id)) ||
      (provider === 'anthropic' && /^claude-(?:sonnet|opus|haiku)-4/.test(id)) ||
      (provider === 'google' && /^(?:models\/)?gemini-(?:2\.5|3(?:\.\d+)?)-(?:flash|pro)(?:-preview)?$/.test(id));
    const capabilities: Capability[] = [];
    if (inputs.includes('image') || caps.vision === true || knownVision) capabilities.push('vision');
    if (inputs.includes('text') || caps.completion_chat === true || knownVision) capabilities.push('text');
    if (transcriptionEndpoint(provider) && (caps.audio_transcription === true ||
      (provider === 'openai' && /^(whisper-1|gpt-4o(?:-mini)?-transcribe)$/.test(id)) ||
      (provider === 'groq' && /^whisper-large-v3(?:-turbo)?$/.test(id)) ||
      (provider === 'mistral' && !id.includes('realtime') && (caps.audio_transcription === true || /^voxtral-(?:mini|small)-transcribe(?:-latest|-\d{4})$/.test(id))) ||
      (provider === 'together' && id==='openai/whisper-large-v3')))
      capabilities.push('audio');
    const declared =
      Array.isArray(arch.input_modalities) || typeof caps.vision === 'boolean' || capabilities.includes('audio');
    const probe = !declared && !knownVision;
    if (provider === 'huggingface') {
      if (id.includes(':') || !Array.isArray(entry.providers)) continue;
      const live = entry.providers.filter((p) => isPlainObject(p) && p.status === 'live' && validRoute(p.provider));
      if (!live.length) continue;
      for (const p of live) models.push({ id, capabilities, probe, via: p.provider });
      models.push({ id, capabilities, probe, via: 'auto' });
    } else models.push({ id, capabilities, probe, via: provider === 'openrouter' ? 'auto' : 'direct' });
  }
  return models;
}
