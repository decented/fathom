type Marker = { target?: unknown; testSigner?: unknown; joinTrace?: unknown } | null;
export declare function appBuildChecks(target: 'android' | 'desktop', marker: Marker, env?: Record<string, string | undefined>): string[][];
export declare function androidBuildChecks(marker: Marker, env?: Record<string, string | undefined>): string[][];
export declare function runAppBuildChecks(target: 'android' | 'desktop'): void;
