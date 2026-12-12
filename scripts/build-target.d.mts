export declare const BUILD_TARGETS: readonly ['web', 'android', 'desktop'];
export declare function resolveBuildTarget(env?: Record<string, string | undefined>): 'web' | 'android' | 'desktop';
export declare function resolveBuildDir(env?: Record<string, string | undefined>): string;
