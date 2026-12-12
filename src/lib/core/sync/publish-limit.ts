/**
 * The largest event (its canonical wire, in UTF-8 bytes) Fathom publishes to a relay (spec 05 §5, M4 task 5): one limit for every producer of a published event
 * (a record envelope at staging), the page host and the sync Worker. A producer that would exceed it fails at staging instead of being refused on the wire.
 * Many public relays cap a message lower than this; the relay check of M4 task 12 measures that.
 */
export const EVENT_PUBLISH_MAX_BYTES = 1_048_576;
