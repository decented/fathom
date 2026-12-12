export const REPO_ROOT: string;
export const BUILD_DIR: string;
export const SIGNER_RELAYS: string[];
export const CSP_DIRECTIVES: Record<string, string[]>;
export const PROOF_ORIGINS: string[];
export function cspDirectivesFor(relays: readonly string[]): Record<string, string[]>;
export function policyOf(html: string): Record<string, string[]> | null;
export function policyProblems(html: string, relays?: readonly string[]): string[];
export function checkCsp(dir: string): { ok: boolean; message: string };
