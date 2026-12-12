// The signer relays this build connects to (spec 01 §2, 14 §10): the one place the code reads them. vite.config.ts pins them to a constant from scripts/signer-relays.mjs, the same
// resolver that writes the content security policy, so the code and the policy always name the same relays. Unset (a tool that builds without the Vite config), it is the shipped list.
import shipped from './signer-relays.json' with { type: 'json' };

// Node has no `import.meta.env` (the e2e fixtures load this module through key-names.ts), and there it is the shipped list too.
const pinned: unknown = import.meta.env ? import.meta.env.FATHOM_SIGNER_RELAYS_PINNED : undefined;

export const SIGNER_RELAYS: readonly string[] = typeof pinned === 'string' && pinned !== '' ? (JSON.parse(pinned) as string[]) : shipped;
