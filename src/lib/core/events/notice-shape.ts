import type { VerifiedEvent } from './event';

// The outside of a notice of a removal (spec 02 §4 "Notices", 06 §1): what can be told without opening it. Its own small module, for the outbox, the export and the sync worker, none of which opens one.

export const KIND_REMOVAL_NOTICE = 4470;
/** The bytes of every notice's content: version, salt, the padded removal and the cipher's tag. */
export const NOTICE_ROOM = 1024;
export const NOTICE_BYTES = 1 + 32 + NOTICE_ROOM + 16;
const NOTICE_CHARS = (NOTICE_BYTES + 2 - (NOTICE_BYTES + 2) % 3) / 3 * 4; // As base64, with its padding.

/** Whether an event has the one shape a notice has: no tags, and content of the one length. */
export const noticeShape = (event: Pick<VerifiedEvent, 'kind' | 'tags' | 'content'>): boolean =>
  event.kind === KIND_REMOVAL_NOTICE && event.tags.length === 0 && event.content.length === NOTICE_CHARS && /^[A-Za-z0-9+/]+={0,2}$/.test(event.content);
