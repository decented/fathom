export declare const MARKER_FILE: string;
export declare function testSignerOn(env?: Record<string, string | undefined>): boolean;
export declare function joinTraceOn(env?: Record<string, string | undefined>): boolean;
export declare function buildMarker(env?: Record<string, string | undefined>): { target: 'web' | 'android' | 'desktop'; testSigner: boolean; joinTrace: boolean; signerRelays: string[] };
export declare function releaseBlockers(marker: { testSigner?: unknown; joinTrace?: unknown } | null | undefined): string[];
export declare function assertReleasable(marker: { testSigner?: unknown; joinTrace?: unknown } | null | undefined, env?: Record<string, string | undefined>): void;
export declare function writeBuildMarker(dir: string, env?: Record<string, string | undefined>): void;
