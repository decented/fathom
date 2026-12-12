import type { Adapter } from '@sveltejs/kit';

export function mirrorFallbackAsIndex(dir: string, fallback: string): void;
export function withIndexHtml(inner: Adapter, output: { pages: string; fallback: string }, steps?: { notices?: (dir: string) => void }): Adapter;
