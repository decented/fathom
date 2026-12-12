export interface PurityProblem {
  path: string;
  line: number;
  why: string;
  excerpt: string;
}
export function scanPurity(path: string, text: string): PurityProblem[];
export const PURE_ROOT: string;
export const PURE_NEW: Set<string>;
export const PURE_CALLS: Set<string>;
export const PURE_HELPERS: Map<string, Set<string>>;
