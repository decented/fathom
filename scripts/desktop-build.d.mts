export declare function remapFlags(paths: { home: string; cargoHome: string; rustupHome: string; root: string }): string[];
export declare function rustFlags(env: Record<string, string | undefined>, root: string): string;
export declare function tauriBuildArgs(args: string[]): string[];
export declare function assertReleaseEnv(env: Record<string, string | undefined>): void;
