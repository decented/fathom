import { HEX64 } from '../../core/bytes';
import { canonicalCommunityRelays, COMMUNITY_RELAYS_MAX } from '../../core/calendar/community-link';
import { communityCalendar } from '../../core/calendar/community';
import { verifySignedEvent } from '../../core/events/event';

// The community read (C2, spec 09 §13, 14 §10): one single-use worker, started by the Calendar screen only while a followed community's layer is on.
// It receives exactly `{ relays, publisher, identifier }`: nothing about the profile or the family. For each relay (three at most) it opens one
// raw WebSocket, never answers AUTH, and sends only these requests, the second at most once:
//   ["REQ", "c1", { kinds: [31924], authors: [publisher], "#d": [identifier], limit: 4 }]
//   ["REQ", "c2", { kinds: [31922, 31923], authors: [publisher], "#d": [the list's member identifiers, 256 at most], limit: 512 }]
// followed by ["CLOSE", sub] after each EOSE or CLOSED, and then the socket is closed. What comes back is raw and unverified; the page checks every
// signature again (core/calendar/community.ts).

export const COMMUNITY_DEADLINE_MS = 15_000;
export const COMMUNITY_FRAME_MAX_BYTES = 512 * 1024;
export const COMMUNITY_RELAY_MAX_BYTES = 4 * 1024 * 1024;
export const COMMUNITY_RELAY_MAX_EVENTS = 1024;
export const COMMUNITY_MEMBERS_MAX = 256;
const LIST = 'c1';
const MEMBERS = 'c2';
const LIST_KIND = 31924;

export type CommunityOutcome = 'eose' | 'auth-required' | 'refused' | 'timeout' | 'failed' | 'limit';
export interface CommunityRelayResult { url: string; outcome: CommunityOutcome }
export interface CommunityReply { events: unknown[]; relays: CommunityRelayResult[] }
export interface CommunityRequest { relays: string[]; publisher: string; identifier: string }

/** The part of a WebSocket this read uses; the browser's and `ws`'s both fit. */
export interface CommunitySocket {
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
}
export interface CommunityDeps {
  socket(url: string): CommunitySocket;
  /** Runs `fn` after `ms`; the result cancels it. */
  after(ms: number, fn: () => void): () => void;
}
const browserDeps: CommunityDeps = {
  socket: (url) => new WebSocket(url) as unknown as CommunitySocket,
  after(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
};

/** The only accepted message: exactly these three keys, canonical relays (one to three), a 64-hex publisher and a bounded identifier. */
export function parseCommunityRequest(input: unknown): CommunityRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid request');
  const keys = Object.keys(input);
  if (keys.length !== 3 || !keys.includes('relays') || !keys.includes('publisher') || !keys.includes('identifier')) throw new Error('Invalid request');
  const { relays, publisher, identifier } = input as Record<string, unknown>;
  if (!Array.isArray(relays) || relays.length < 1 || relays.length > COMMUNITY_RELAYS_MAX) throw new Error('Invalid request');
  const canonical = canonicalCommunityRelays(relays);
  if (canonical.length !== relays.length || canonical.some((relay, i) => relay !== relays[i])) throw new Error('Invalid request');
  if (typeof publisher !== 'string' || !HEX64.test(publisher)) throw new Error('Invalid request');
  if (typeof identifier !== 'string' || identifier.length === 0 || identifier.length > 512) throw new Error('Invalid request');
  return { relays: canonical, publisher, identifier };
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

type Phase = 'connecting' | 'list' | 'listed' | 'members' | 'done';
interface RelayState {
  url: string;
  socket?: CommunitySocket;
  phase: Phase;
  /** The subscription the relay has not yet ended with EOSE or CLOSED. */
  open?: string;
  outcome?: CommunityOutcome;
  /** The relay sent an AUTH challenge, which is never answered. */
  challenged: boolean;
  events: number;
  bytes: number;
}

/** Read the named calendar and its members from the relays in `input`. Resolves with whatever was collected by the deadline; throws only for a bad request. */
export async function fetchCommunityEvents(input: unknown, deps: CommunityDeps = browserDeps): Promise<CommunityReply> {
  const { relays, publisher, identifier } = parseCommunityRequest(input);
  return new Promise((resolve) => {
    // Events that verified, by `id:signature`: an event is only counted once it is verified, so a forged copy that carries a real event's id cannot keep the real one out.
    const collected = new Map<string, unknown>();
    const seen = new Set<string>();
    const lists: unknown[] = [];
    const states: RelayState[] = relays.map((url) => ({ url, phase: 'connecting', challenged: false, events: 0, bytes: 0 }));
    let finished = false;
    let ending = false;
    let cancelDeadline: () => void = () => {};
    let cachedFor = -1;
    let cachedIdentifiers: string[] | undefined;

    const send = (state: RelayState, frame: unknown[]): void => {
      try { state.socket?.send(JSON.stringify(frame)); } catch { /* the socket is closing; the relay's own outcome records it */ }
    };
    const memberIdentifiers = (): string[] | undefined => {
      if (cachedFor !== lists.length) {
        cachedFor = lists.length;
        const calendar = communityCalendar({ publisher, identifier }, new Set(), lists);
        cachedIdentifiers = calendar && [...new Set(calendar.members.filter((m) => m.publisher === publisher).map((m) => m.identifier))].slice(0, COMMUNITY_MEMBERS_MAX);
      }
      return cachedIdentifiers;
    };
    const complete = (): void => {
      if (finished) return;
      finished = true;
      cancelDeadline();
      resolve({ events: [...collected.values()], relays: states.map((s) => ({ url: s.url, outcome: s.outcome ?? 'failed' })) });
    };
    const finish = (state: RelayState, outcome: CommunityOutcome): void => {
      if (state.phase === 'done') return;
      if (state.open) send(state, ['CLOSE', state.open]);
      state.open = undefined;
      state.phase = 'done';
      state.outcome = outcome;
      try { state.socket?.close(); } catch { /* already closed */ }
      advance();
    };
    // A relay that has its list waits for the newest valid list from any relay; the member request goes out once per relay.
    const advance = (): void => {
      if (finished || ending) return;
      for (const state of states) {
        if (state.phase !== 'listed') continue;
        const identifiers = memberIdentifiers();
        if (identifiers?.length) {
          state.phase = 'members';
          state.open = MEMBERS;
          send(state, ['REQ', MEMBERS, { kinds: [31922, 31923], authors: [publisher], '#d': identifiers, limit: COMMUNITY_MEMBERS_MAX * 2 }]);
        } else if (identifiers || !states.some((s) => s.phase === 'connecting' || s.phase === 'list')) {
          finish(state, 'eose');
        }
      }
      if (states.every((s) => s.phase === 'done')) complete();
    };
    const keep = (state: RelayState, event: unknown, kinds: readonly number[]): void => {
      const e = event as { id?: unknown; kind?: unknown; pubkey?: unknown; sig?: unknown };
      if (typeof e.id !== 'string' || typeof e.sig !== 'string' || typeof e.pubkey !== 'string' || e.pubkey !== publisher || typeof e.kind !== 'number' || !kinds.includes(e.kind)) return;
      const key = `${e.id}:${e.sig}`;
      const verified = seen.has(key) ? undefined : verifySignedEvent(event);
      if (seen.has(key) || !verified) return;
      seen.add(key);
      collected.set(key, verified);
      if (e.kind === LIST_KIND && state.phase === 'list') lists.push(verified);
    };
    const receive = (state: RelayState, data: unknown): void => {
      if (state.phase === 'done' || finished) return;
      if (typeof data !== 'string') return finish(state, 'failed');
      const size = utf8Length(data);
      state.bytes += size;
      if (size > COMMUNITY_FRAME_MAX_BYTES || state.bytes > COMMUNITY_RELAY_MAX_BYTES) return finish(state, 'limit');
      let frame: unknown;
      try { frame = JSON.parse(data); } catch { return finish(state, 'failed'); }
      if (!Array.isArray(frame) || typeof frame[0] !== 'string') return finish(state, 'failed');
      const sub = state.phase === 'list' ? LIST : state.phase === 'members' ? MEMBERS : undefined;
      switch (frame[0]) {
        case 'AUTH': state.challenged = true; return; // never answered
        case 'EVENT': {
          if (frame.length !== 3 || typeof frame[1] !== 'string' || !frame[2] || typeof frame[2] !== 'object') return finish(state, 'failed');
          if (frame[1] !== sub) return;
          if (++state.events > COMMUNITY_RELAY_MAX_EVENTS) return finish(state, 'limit');
          keep(state, frame[2], sub === LIST ? [LIST_KIND] : [31922, 31923]);
          return;
        }
        case 'EOSE': {
          if (frame[1] !== sub) return;
          send(state, ['CLOSE', sub]);
          state.open = undefined;
          if (state.phase === 'list') { state.phase = 'listed'; advance(); }
          else finish(state, 'eose');
          return;
        }
        case 'CLOSED': {
          if (frame[1] !== sub) return;
          send(state, ['CLOSE', sub]);
          state.open = undefined;
          finish(state, typeof frame[2] === 'string' && frame[2].startsWith('auth-required') ? 'auth-required' : 'refused');
          return;
        }
        default: return; // NOTICE, OK and anything else a relay may say
      }
    };

    cancelDeadline = deps.after(COMMUNITY_DEADLINE_MS, () => {
      ending = true;
      // A relay that had answered its list request and was waiting for a list to ask about did answer: its outcome is `eose`.
      for (const state of states) finish(state, state.phase === 'listed' ? 'eose' : state.challenged && (state.phase === 'connecting' || state.phase === 'list') ? 'auth-required' : 'timeout');
      complete();
    });
    for (const state of states) {
      try {
        const socket = deps.socket(state.url);
        state.socket = socket;
        socket.onopen = () => {
          if (state.phase !== 'connecting') return;
          state.phase = 'list';
          state.open = LIST;
          send(state, ['REQ', LIST, { kinds: [LIST_KIND], authors: [publisher], '#d': [identifier], limit: 4 }]);
        };
        socket.onmessage = (event) => receive(state, event.data);
        socket.onerror = () => finish(state, 'failed');
        socket.onclose = () => finish(state, 'failed');
      } catch {
        finish(state, 'failed');
      }
    }
    advance();
  });
}

// ---- private calendars (spec 09 B.8) ----
// The same worker, rules and bounds, started under its own name for one followed private calendar. It receives exactly `{ relays, pub }`: never a key, a title or anything
// about the profile or the family. For each relay (three at most) it opens one raw WebSocket, never answers AUTH, and sends only:
//   ["REQ", "p1", { kinds: [30872], authors: [pub], limit: 4 }]
//   ["REQ", "p2", { kinds: [30871], authors: [pub], "#d": [<live>], limit: 512 }]   (at most once, only when the page names a live list)
// with ["CLOSE", sub] after each EOSE or CLOSED. The `live` list is sealed in the meta, and the key stays in the page: once every relay has answered (or failed) the first request,
// or three seconds after the first relay answered it, the worker hands the page the signed metas it verified (`chooseLive`) and the page answers with the live list, or with none (no second request). One 15-second deadline covers it all.

const PRIVATE_META = 'p1';
const PRIVATE_ENTRIES = 'p2';
const PRIVATE_META_KIND = 30872;
const PRIVATE_ENTRY_KIND = 30871;
export const PRIVATE_LIVE_MAX = 256;
const PRIVATE_ENTRIES_LIMIT = 512;
/** Once one relay has answered the meta request, the others get this long to answer theirs before the page is asked, so one silent relay cannot hold the rest. */
export const PRIVATE_GRACE_MS = 3_000;

export interface PrivateCalendarRequest { relays: string[]; pub: string }

/** The only accepted message: exactly `relays` (one to three, canonical) and a 64-hex `pub`. */
export function parsePrivateCalendarRequest(input: unknown): PrivateCalendarRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid request');
  const keys = Object.keys(input);
  if (keys.length !== 2 || !keys.includes('relays') || !keys.includes('pub')) throw new Error('Invalid request');
  const { relays, pub } = input as Record<string, unknown>;
  if (!Array.isArray(relays) || relays.length < 1 || relays.length > COMMUNITY_RELAYS_MAX) throw new Error('Invalid request');
  const canonical = canonicalCommunityRelays(relays);
  if (canonical.length !== relays.length || canonical.some((relay, i) => relay !== relays[i])) throw new Error('Invalid request');
  if (typeof pub !== 'string' || !HEX64.test(pub)) throw new Error('Invalid request');
  return { relays: canonical, pub };
}

/** What the page answered: a list of distinct 32-hex `d`s, at most 256, or null for no second request. Anything else counts as null. */
export function readLiveAnswer(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > PRIVATE_LIVE_MAX) return null;
  const seen = new Set<string>();
  for (const d of value) {
    if (typeof d !== 'string' || !/^[0-9a-f]{32}$/.test(d) || seen.has(d)) return null;
    seen.add(d);
  }
  return [...seen];
}

type PrivatePhase = 'connecting' | 'meta' | 'listed' | 'entries' | 'done';
interface PrivateRelayState {
  url: string;
  socket?: CommunitySocket;
  phase: PrivatePhase;
  open?: string;
  outcome?: CommunityOutcome;
  challenged: boolean;
  events: number;
  bytes: number;
}

/** Read one private calendar's meta and live entries from the relays in `input`. Resolves with whatever was collected by the deadline; throws only for a bad request. */
export async function fetchPrivateCalendar(input: unknown, chooseLive: (metas: unknown[]) => Promise<unknown>, deps: CommunityDeps = browserDeps): Promise<CommunityReply> {
  const { relays, pub } = parsePrivateCalendarRequest(input);
  return new Promise((resolve) => {
    const collected = new Map<string, unknown>();
    const metas: unknown[] = [];
    const states: PrivateRelayState[] = relays.map((url) => ({ url, phase: 'connecting', challenged: false, events: 0, bytes: 0 }));
    let finished = false;
    let ending = false;
    let asked = false;
    let live: string[] | null | undefined;
    let graceOver = false;
    let cancelGrace: (() => void) | undefined;
    let cancelDeadline: () => void = () => {};

    const send = (state: PrivateRelayState, frame: unknown[]): void => {
      try { state.socket?.send(JSON.stringify(frame)); } catch { /* the socket is closing */ }
    };
    const complete = (): void => {
      if (finished) return;
      finished = true;
      cancelDeadline();
      cancelGrace?.();
      resolve({ events: [...collected.values()], relays: states.map((s) => ({ url: s.url, outcome: s.outcome ?? 'failed' })) });
    };
    const finish = (state: PrivateRelayState, outcome: CommunityOutcome): void => {
      if (state.phase === 'done') return;
      if (state.open) send(state, ['CLOSE', state.open]);
      state.open = undefined;
      state.phase = 'done';
      state.outcome = outcome;
      try { state.socket?.close(); } catch { /* already closed */ }
      advance();
    };
    // Once no relay is still on the meta request, the page is asked for the live list, once; each relay that answered the meta request then asks for the entries, once.
    const advance = (): void => {
      if (finished || ending) return;
      if (!asked && !cancelGrace && states.some((s) => s.phase === 'listed')) cancelGrace = deps.after(PRIVATE_GRACE_MS, () => { graceOver = true; advance(); });
      if (!asked && (graceOver || !states.some((s) => s.phase === 'connecting' || s.phase === 'meta'))) {
        asked = true;
        if (states.some((s) => s.phase === 'listed')) {
          void chooseLive([...metas]).then((answer) => { live = readLiveAnswer(answer); advance(); }, () => { live = null; advance(); });
        } else live = null;
      }
      if (live !== undefined) {
        for (const state of states) {
          if (state.phase !== 'listed') continue;
          if (live) {
            state.phase = 'entries';
            state.open = PRIVATE_ENTRIES;
            send(state, ['REQ', PRIVATE_ENTRIES, { kinds: [PRIVATE_ENTRY_KIND], authors: [pub], '#d': live, limit: PRIVATE_ENTRIES_LIMIT }]);
          } else finish(state, 'eose');
        }
      }
      if (states.every((s) => s.phase === 'done')) complete();
    };
    const keep = (state: PrivateRelayState, event: unknown, kind: number): void => {
      const e = event as { id?: unknown; kind?: unknown; pubkey?: unknown; sig?: unknown };
      if (typeof e.id !== 'string' || typeof e.sig !== 'string' || e.pubkey !== pub || e.kind !== kind) return;
      const key = `${e.id}:${e.sig}`;
      if (collected.has(key)) return;
      const verified = verifySignedEvent(event);
      if (!verified) return;
      collected.set(key, verified);
      if (kind === PRIVATE_META_KIND && state.phase === 'meta') metas.push(verified);
    };
    const receive = (state: PrivateRelayState, data: unknown): void => {
      if (state.phase === 'done' || finished) return;
      if (typeof data !== 'string') return finish(state, 'failed');
      const size = utf8Length(data);
      state.bytes += size;
      if (size > COMMUNITY_FRAME_MAX_BYTES || state.bytes > COMMUNITY_RELAY_MAX_BYTES) return finish(state, 'limit');
      let frame: unknown;
      try { frame = JSON.parse(data); } catch { return finish(state, 'failed'); }
      if (!Array.isArray(frame) || typeof frame[0] !== 'string') return finish(state, 'failed');
      const sub = state.phase === 'meta' ? PRIVATE_META : state.phase === 'entries' ? PRIVATE_ENTRIES : undefined;
      switch (frame[0]) {
        case 'AUTH': state.challenged = true; return; // never answered
        case 'EVENT': {
          if (frame.length !== 3 || typeof frame[1] !== 'string' || !frame[2] || typeof frame[2] !== 'object') return finish(state, 'failed');
          if (frame[1] !== sub) return;
          if (++state.events > COMMUNITY_RELAY_MAX_EVENTS) return finish(state, 'limit');
          keep(state, frame[2], sub === PRIVATE_META ? PRIVATE_META_KIND : PRIVATE_ENTRY_KIND);
          return;
        }
        case 'EOSE': {
          if (frame[1] !== sub) return;
          send(state, ['CLOSE', sub]);
          state.open = undefined;
          if (state.phase === 'meta') { state.phase = 'listed'; advance(); }
          else finish(state, 'eose');
          return;
        }
        case 'CLOSED': {
          if (frame[1] !== sub) return;
          send(state, ['CLOSE', sub]);
          state.open = undefined;
          finish(state, typeof frame[2] === 'string' && frame[2].startsWith('auth-required') ? 'auth-required' : 'refused');
          return;
        }
        default: return;
      }
    };

    cancelDeadline = deps.after(COMMUNITY_DEADLINE_MS, () => {
      ending = true;
      // A relay still waiting for the page's live list fetched no entries: that is not a complete read (review B1-m1; part C copies only after a complete read). It counts as one only when the page named no list.
      for (const state of states) finish(state, state.phase === 'listed' && live === null ? 'eose' : state.challenged && (state.phase === 'connecting' || state.phase === 'meta') ? 'auth-required' : 'timeout');
      complete();
    });
    for (const state of states) {
      try {
        const socket = deps.socket(state.url);
        state.socket = socket;
        socket.onopen = () => {
          if (state.phase !== 'connecting') return;
          state.phase = 'meta';
          state.open = PRIVATE_META;
          send(state, ['REQ', PRIVATE_META, { kinds: [PRIVATE_META_KIND], authors: [pub], limit: 4 }]);
        };
        socket.onmessage = (event) => receive(state, event.data);
        socket.onerror = () => finish(state, 'failed');
        socket.onclose = () => finish(state, 'failed');
      } catch {
        finish(state, 'failed');
      }
    }
    advance();
  });
}
