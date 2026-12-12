export const REPO_ROOT: string;
export const BUILD_DIR: string;
export const BUDGET_BYTES: number;
export function initialScripts(html: string): string[];
export function staticImports(file: string, code: string): string[];
export function measure(dir: string): { files: { file: string; bytes: number; gzip: number }[]; gzip: number };
export function checkSize(dir: string, budget?: number): { ok: boolean; message: string };
