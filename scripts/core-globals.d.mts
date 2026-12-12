export interface GlobalsProblem {
  path: string;
  line: number;
  rule: 'window' | 'document' | 'storage' | 'navigator' | 'process' | 'Buffer' | 'globalThis' | 'self' | 'fetch' | 'structuredClone' | 'timer';
  excerpt: string;
}
export function scanCore(path: string, text: string): GlobalsProblem[];
export const PURE_DIRS: string[];
