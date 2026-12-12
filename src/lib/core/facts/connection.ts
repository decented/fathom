import { isPlainObject } from './content';

export type Execution = 'device' | 'lan' | 'cloud';
export const SYSTEM_OCR = 'system-ocr';
export const SYSTEM_OCR_ENDPOINT = 'device:system-ocr';

export interface Service {
  kind: Execution;
  provider: string;
  endpoint: string;
  token?: string;
}

function text(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function only(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every((key) => keys.includes(key));
}

export function endpointScope(endpoint: string): Execution | null {
  try {
    if (endpoint === SYSTEM_OCR_ENDPOINT) return 'device';
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || /[\\%\s]/.test(endpoint))
      return null;
    const host = url.hostname;
    if (['localhost', '127.0.0.1', '[::1]'].includes(host)) return 'device';
    const octets = host.split('.').map(Number);
    if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      if (
        octets[0] === 10 ||
        (octets[0] === 192 && octets[1] === 168) ||
        (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31)
      )
        return 'lan';
    }
    if (/^\[f[cd][a-f0-9]{2}:/.test(host)) return 'lan';
    return 'cloud';
  } catch {
    return null;
  }
}

/** Credentials and their destination form one atomic field, including on concurrent edits. */
export function validService(value: unknown): value is Service {
  if (!isPlainObject(value) || !only(value, ['kind', 'provider', 'endpoint', 'token'])) return false;
  if (!text(value.provider, 48) || !/^[a-z0-9-]+$/.test(value.provider)) return false;
  if (value.provider === SYSTEM_OCR)
    return value.kind === 'device' && value.endpoint === SYSTEM_OCR_ENDPOINT && value.token === undefined;
  if (!text(value.endpoint, 2048) || !/^https:\/\/[^\s@?#\\]+$/.test(value.endpoint)) return false;
  const scope = endpointScope(value.endpoint);
  if (!scope || (value.kind !== 'cloud' && scope !== value.kind)) return false;
  if (value.token !== undefined && (!text(value.token, 8192) || /\s/.test(value.token))) return false;
  if (value.kind === 'device') return value.provider === 'llama-cpp' && value.token === undefined;
  if (value.kind === 'lan') return value.provider === 'custom';
  return value.kind === 'cloud' && (value.provider === 'custom' || value.token !== undefined);
}

/** Spec 12 accounts from older clients remain readable. Legacy extra headers are never replayed as network instructions. */
export function validConnection(set: Record<string, unknown>, create: boolean): boolean {
  if ((create || 'label' in set) && !text(set.label, 80)) return false;
  if ('service' in set) return only(set, ['label', 'service']) && validService(set.service);
  if (!only(set, ['id', 'label', 'preset', 'base_url', 'api_key', 'chat_model', 'stt_model', 'extra_headers', 'local']))
    return false;
  if (create && !['preset', 'base_url', 'chat_model'].every((key) => key in set)) return false;
  if ('id' in set && !(typeof set.id === 'string' && /^[a-f0-9]{32}$/.test(set.id))) return false;
  for (const [key, limit] of [
    ['preset', 64],
    ['base_url', 2048],
    ['chat_model', 256],
  ] as const)
    if (key in set && !text(set[key], limit)) return false;
  if ('local' in set && typeof set.local !== 'boolean') return false;
  if (
    'api_key' in set &&
    !(typeof set.api_key === 'string' && set.api_key.length <= 8192) &&
    (create || set.api_key !== null)
  )
    return false;
  if ('stt_model' in set && !text(set.stt_model, 256) && (create || set.stt_model !== null)) return false;
  if (
    'extra_headers' in set &&
    !(
      isPlainObject(set.extra_headers) &&
      Object.entries(set.extra_headers).every(([k, v]) => text(k, 128) && text(v, 2048))
    )
  )
    return false;
  return true;
}
