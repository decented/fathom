// The guardian invite (spec 01 §6 step 4; M4 task 11c): a link, or the same text as a QR, carrying the family's relays, the family id, the managing guardian's key,
// a one-time code (16 random bytes, valid 7 days), and the family's trust anchor: the anchor's key and the event id of the record's version 1. It binds nothing by
// itself: the family record already names the new guardian. The joining device trusts exactly that version 1 and the versions chained from it (01 §3), so a
// version 1 anyone else wraps to the invitee is never its anchor. The invite rides in the link's fragment (`#…`), so it never reaches a web server's logs. Each
// set-up reads only its own type (02 §3): this one is `fathom-guardian-invite`.

export const GUARDIAN_INVITE_TYPE = 'fathom-guardian-invite';
/** 7 days (spec 01 §6, decided there). */
export const GUARDIAN_INVITE_VALID_SEC = 7 * 86_400;
/** The most record versions a joining guardian's device keeps and anchors on (its sealed `join:chain`); a family with a longer chain cannot add a guardian, and the
 * add-guardian screen says so. */
export const JOIN_CHAIN_MAX = 1024;
/** Why this device cannot issue an invite for the family's chain: it does not hold version 1 (so cannot pin the anchor), or the chain is longer than a joining
 * device keeps. Null when it can. */
export function inviteChainBlocked(records: readonly { version: number }[]): 'no-first-version' | 'chain-too-long' | null {
  if (records[0]?.version !== 1) return 'no-first-version';
  return records.length > JOIN_CHAIN_MAX ? 'chain-too-long' : null;
}
const MAX_RELAYS = 16, MAX_TEXT = 4096;
const HEX64 = /^[0-9a-f]{64}$/, HEX32 = /^[0-9a-f]{32}$/;

/** `anchor`: the family's trust anchor (version 1's author; the managing guardian unless a hand-over came since); `first`: version 1's event id. */
export interface GuardianInvite { relays: string[]; familyId: string; managing: string; code: string; anchor: string; first: string }

const toBase64Url = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64Url = (text: string): string => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));

/** The invite as the fragment text: `fathom-guardian-invite:<base64url of the JSON>`. */
export function encodeGuardianInvite(invite: GuardianInvite): string {
  return `${GUARDIAN_INVITE_TYPE}:${toBase64Url(JSON.stringify({ type: GUARDIAN_INVITE_TYPE, v: 1, relays: invite.relays, family: invite.familyId, managing: invite.managing, code: invite.code,
    anchor: invite.anchor, first: invite.first }))}`;
}

/** The link to open on the new guardian's device: this app's join route with the invite in the fragment. */
export function guardianInviteLink(origin: string, invite: GuardianInvite): string {
  return `${origin.replace(/\/+$/, '')}/setup/invited#${encodeGuardianInvite(invite)}`;
}

/** Reads an invite from a pasted link, a scanned QR or a fragment. Null for anything that is not exactly an invite of this type. */
export function decodeGuardianInvite(text: string): GuardianInvite | null {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return null;
  const at = text.indexOf(`${GUARDIAN_INVITE_TYPE}:`);
  if (at < 0) return null;
  let value: unknown;
  try { value = JSON.parse(fromBase64Url(text.slice(at + GUARDIAN_INVITE_TYPE.length + 1).trim())); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== 8 || v['type'] !== GUARDIAN_INVITE_TYPE || v['v'] !== 1) return null;
  const { relays, family, managing, code, anchor, first } = v;
  if (!Array.isArray(relays) || relays.length < 1 || relays.length > MAX_RELAYS || !relays.every((relay) => typeof relay === 'string' && /^wss?:\/\/\S+$/.test(relay) && relay.length <= 512)) return null;
  if (typeof family !== 'string' || !HEX32.test(family) || typeof managing !== 'string' || !HEX64.test(managing) || typeof code !== 'string' || !HEX32.test(code)) return null;
  if (typeof anchor !== 'string' || !HEX64.test(anchor) || typeof first !== 'string' || !HEX64.test(first)) return null;
  return { relays: [...(relays as string[])], familyId: family, managing, code, anchor, first };
}
