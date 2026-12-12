export declare function sourceCommit(env?: Record<string, string | undefined>): string;
export declare function buildId(marker: unknown, commit: string, now?: () => number): string;
export declare function currentIdentity(marker: unknown, env?: Record<string, string | undefined>): { commit: string; id: string };
