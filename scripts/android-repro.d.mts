export declare const CLEAN_PATHS: string[];
export declare const REMOVED_ENV: string[];
export declare const UNSIGNED_APK: string;
export declare function digestTree(dir: string): Map<string, string>;
export declare function diffDigests(a: Map<string, string>, b: Map<string, string>): { onlyA: string[]; onlyB: string[]; changed: string[] };
export declare function diffListings(a: string, b: string): string[];
export declare function parseArgs(argv: string[]): { secondTree: string | null; versionCode: number; out: string | null; online: boolean; allowDirty: boolean };
export declare function buildOnce(root: string, env: Record<string, string | undefined>, options: { versionCode: number; online: boolean }): string;
export declare function main(argv?: string[], env?: Record<string, string | undefined>): number;
