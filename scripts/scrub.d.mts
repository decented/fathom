export interface ScrubProblem {
  path: string;
  /** 1-based; 0 for a hit on the file's name rather than a line of it. */
  line: number;
  rule: 'home-path' | 'private-ip' | 'nsec' | 'private-key' | 'term';
  excerpt: string;
}
export function scanText(path: string, text: string, extraTerms: string[]): ScrubProblem[];
