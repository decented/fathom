import type { EndpointCodec, EndpointProblem, EndpointTarget, NormalizedEndpoints } from '../../core/sync/outbox';

/** WHATWG URL canonicalization belongs at the platform boundary, never in core's planner. */
export const browserEndpointCodec: EndpointCodec = {
  mediaAuthHost(canonicalOrigin): string | null {
    if (typeof canonicalOrigin !== 'string') return null;
    try {
      const url = new URL(canonicalOrigin);
      if (url.protocol !== 'https:' || canonicalOrigin !== url.origin || url.username || url.password
        || url.pathname !== '/' || url.search || url.hash) return null;
      const hostname = url.hostname;
      // WHATWG has already converted numeric IPv4 spellings and IDNA. Auth only supports DNS names.
      if (hostname.length > 253 || /^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return null;
      if (!hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
      return hostname;
    } catch { return null; }
  },
  normalize(storage): NormalizedEndpoints {
    const invalid: EndpointProblem[] = [];
    const normalize = (raws: readonly string[], role: 'relay' | 'media'): EndpointTarget[] => {
      const targets = new Map<string, { id: string; url: string; aliases: string[] }>();
      for (const raw of raws) {
        try {
          if (raw.trim() !== raw || /[\u0000-\u0020\u007f]/.test(raw)) throw new Error('whitespace');
          const url = new URL(raw);
          if (url.protocol !== (role === 'relay' ? 'wss:' : 'https:')) throw new Error('protocol');
          if (!url.hostname || url.username || url.password || url.hash || raw.includes('#')) throw new Error('authority-or-fragment');
          if (role === 'media' && (url.pathname !== '/' || url.search || raw.includes('?'))) throw new Error('media-root-required');
          // Root spelling is an alias. Non-root paths and meaningful query bytes keep their semantics.
          const query = url.search || (url.href.endsWith('?') ? '?' : '');
          const id = url.origin + (url.pathname === '/' ? '' : url.pathname) + query;
          const held = targets.get(id);
          if (held) { if (!held.aliases.includes(raw)) held.aliases.push(raw); }
          else targets.set(id, { id, url: id, aliases: [raw] });
        } catch (error) { invalid.push({ role, raw, reason: error instanceof Error ? error.message : 'invalid-url' }); }
      }
      return [...targets.values()].map((target) => ({ ...target, aliases: target.aliases.sort() })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    };
    if (storage.mode !== 2) return { mode: storage.mode, relays: [], media: [], invalid };
    const relays = normalize(storage.relays, 'relay'), media = normalize(storage.media, 'media');
    return { mode: storage.mode, relays, media, invalid };
  },
};
