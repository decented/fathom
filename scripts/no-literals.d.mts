export interface LiteralProblem {
  path: string;
  line: number;
  rule: 'text' | 'expression' | 'attribute';
  excerpt: string;
}
export function scanSvelte(path: string, source: string): LiteralProblem[];
export const ROOTS: string[];
export const LITERAL_ATTRIBUTES: string[];
export const ALLOWED_SYMBOLS: string;
export const REPO_ROOT: string;
export const COMPONENT_TEXT_PROPS: string[];
export const ELEMENT_TEXT_ATTRIBUTES: Record<string, string[]>;
export const VALUE_SHOWN_INPUT_TYPES: string[];
