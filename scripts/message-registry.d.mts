import type { Plugin } from 'vite';

export const REPO_ROOT: string;
export const VIRTUAL_PREFIX: string;
export function readMessageIds(file: string): string[];
export function mentionedIds(code: string, ids: readonly string[], idSet?: ReadonlySet<string>): string[];
export function withRegistration(code: string, svelte: boolean, found: readonly string[]): string | null;
export function fathomMessageRegistry(options?: { messages?: string }): Plugin;
